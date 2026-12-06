import type {ChatSession} from "#shared/types"
import {projectRateLimit} from "#shared/types"
import {allowedUploadExtensions, isUploadNameAllowed} from "#shared/utils/uploads"
import logger from "../../../../../utils/logger"

/** Sessions with a file being checked (one at a time per session). */
const activeUploads = new Set<string>()

/** File name from the `x-file-name` header (URI encoded), as sent by the visitor. */
function rawFileName(value: string): string {
    try {
        return decodeURIComponent(value)
    } catch {
        throw createError({statusCode: 400, statusMessage: "Invalid file name"})
    }
}

/**
 * Uploads one file (raw body, name in `x-file-name`), checked before it is stored. Responds with JSON padded by leading
 * whitespace while the checks run: `{status: "ok", upload}` · `{status: "escalated", messages, session}` (limit of the session)
 * · `{status: "rejected", message}` · `{status: "blocked", message}` (malicious, the session can't upload anymore).
 */
export default defineEventHandler(async (event) => {
    const project = await requireChatProject(event)
    enforceRateLimit(event, "chat-upload", 15, 600_000)
    const session = await requireChatSession(event, project)
    const settings = await getAppSettings()
    const extensions = allowedUploadExtensions(settings)
    if (extensions && !extensions.length) throw createError({statusCode: 403, statusMessage: "File uploads are disabled"})
    if (session.flagged) throw createError({statusCode: 403, statusMessage: "File uploads are blocked in this conversation"})

    const human = !!session.humanHandledAt
    const rateLimit = projectRateLimit(project, settings)
    if (!human && (session.limitReached || (rateLimit > 0 && session.userMessageCount >= rateLimit))) {
        throw createError({statusCode: 403, statusMessage: "You've reached the message limit for this conversation"})
    }
    const rawName = rawFileName(getRequestHeader(event, "x-file-name") || "").slice(0, 2000)
    const name = safeUploadName(rawName)
    if (!name || !isUploadNameAllowed(name, extensions)) throw createError({statusCode: 415, statusMessage: "This file type is not allowed"})

    const maxBytes = Math.floor(settings.uploadMaxMb * 1024 * 1024)
    const tooLarge = () => createError({statusCode: 413, statusMessage: `Files are limited to ${settings.uploadMaxMb} MB`})
    // Without a declared length the raw body would be buffered whole before the size check: refuse it outright
    const lengthHeader = getRequestHeader(event, "content-length") || ""
    const declared = Number(lengthHeader)
    if (!lengthHeader || !Number.isInteger(declared)) throw createError({statusCode: 411, statusMessage: "The file size is missing"})
    if (declared <= 0) throw createError({statusCode: 400, statusMessage: "The file is empty"})
    if (declared > maxBytes) throw tooLarge()
    const body = await readRawBody(event, false)
    if (!body?.length) throw createError({statusCode: 400, statusMessage: "The file is empty"})
    if (body.length > maxBytes) throw tooLarge()
    const bytes = new Uint8Array(body)

    if (activeUploads.has(session._id)) throw createError({statusCode: 409, statusMessage: "Please wait for the current upload to finish"})
    activeUploads.add(session._id)
    let reserved = false
    try {
        const {sessions, uploads} = await useCollections()
        if ((await uploads.countDocuments({sessionId: session._id, discardedAt: {$exists: false}}, {limit: UPLOAD_MAX_STORED_PER_SESSION})) >= UPLOAD_MAX_STORED_PER_SESSION) {
            throw createError({statusCode: 403, statusMessage: "This conversation can't receive more files"})
        }
        if (!human) {
            if (!(await hasAiProvider())) throw createError({statusCode: 503, statusMessage: "The assistant is not configured yet"})
            // Reserved atomically before the AI processes the file. While a human handles the chat the limit does not apply.
            const res = await sessions.updateOne({_id: session._id, $or: [{uploadCount: {$exists: false}}, {uploadCount: {$lt: settings.uploadMaxFiles}}]}, {$inc: {uploadCount: 1}})
            reserved = !!res.modifiedCount
        }
    } catch (err) {
        activeUploads.delete(session._id)
        throw err
    }

    async function run(): Promise<unknown> {
        let processed = false
        try {
            const result = isDeceptiveName(rawName) ? ({malicious: "disguised_name"} as const) : await acceptUpload({project, session, name, bytes, forAi: reserved})
            if ("malicious" in result) {
                processed = true
                await flagMaliciousUpload({project, session, threat: result.malicious, name, size: bytes.byteLength})
                return {status: "blocked", message: "This file was blocked for security reasons. You can't upload more files in this conversation."}
            }
            if ("rejected" in result) return {status: "rejected", message: result.rejected}
            processed = true
            if (human || reserved) return {status: "ok", upload: {uploadId: result.upload._id, name: result.upload.name, size: result.upload.size}}
            const [{messages}, {enabled: autoTranslateEnabled}] = await Promise.all([escalateUploadLimit(project, session, result.upload, settings.uploadMaxFiles), resolveAutoTranslate(project)])
            return {status: "escalated", messages: messages.map((m) => publicChatMessage(m, project, undefined, session.visitorLanguage, autoTranslateEnabled)), session: publicChatSession(session, project)}
        } catch (err: any) {
            logger.error("Chat.upload", `Upload failed for session ${session._id}`, err)
            return {status: "rejected", message: err?.statusCode === 409 ? "This conversation has ended" : "The file could not be checked right now, please try again later"}
        } finally {
            try {
                // Only files the AI really processed count
                if (reserved && !processed) await releaseReservation(session).catch((err) => logger.warn("Chat.upload", `Upload count of session ${session._id} not released`, err))
            } finally {
                activeUploads.delete(session._id)
            }
        }
    }

    const encoder = new TextEncoder()
    let closed = false
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            const write = (chunk: string) => {
                if (closed) return
                try {
                    controller.enqueue(encoder.encode(chunk))
                } catch {
                    closed = true
                }
            }
            write(" ".repeat(2048))
            // Bun.serve closes connections idle for 10s by default
            const heartbeat = setInterval(() => write(" "), 5000)
            run().then((result) => {
                clearInterval(heartbeat)
                write(JSON.stringify(result))
                if (closed) return
                closed = true
                controller.close()
            })
        },
        cancel() {
            closed = true
        }
    })
    setResponseHeaders(event, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no"
    })
    return stream
})

async function releaseReservation(session: ChatSession): Promise<void> {
    const {sessions} = await useCollections()
    await sessions.updateOne({_id: session._id}, {$inc: {uploadCount: -1}})
}
