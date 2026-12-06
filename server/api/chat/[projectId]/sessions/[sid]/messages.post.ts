import {z} from "zod"
import type {ChatMessage, Upload} from "#shared/types"
import {projectRateLimit} from "#shared/types"
import {attachmentsText, UPLOAD_MAX_PER_MESSAGE} from "#shared/utils/uploads"
import logger from "../../../../../utils/logger"

const schema = z.object({
    content: z.string().trim().max(CHAT_MAX_MESSAGE_CHARS, `Messages are limited to ${CHAT_MAX_MESSAGE_CHARS} characters`),
    /** Files uploaded before with `uploads.post.ts` */
    uploadIds: z.array(z.string().max(64)).max(UPLOAD_MAX_PER_MESSAGE).default([])
})

/** Sessions with a reply currently being generated (one stream per session at a time). */
const activeSessions = new Set<string>()

/**
 * Sends a visitor message and streams the answer as Server-Sent Events:
 * `meta` {userMessageId, humanHandling, humanHandlerName} · `delta` {text} · `done` {message} · `escalated` {questionId, message}
 * · `limit` {message, hasSupport} · `human` (a team member handles the conversation, no assistant reply) · `error` {message}
 */
export default defineEventHandler(async (event) => {
    const project = await requireChatProject(event)
    enforceRateLimit(event, "chat-message", 30, 600_000)
    const session = await requireChatSession(event, project)

    const parsed = schema.safeParse(await readLimitedJson(event, 12_288))
    if (!parsed.success) throw createError({statusCode: 400, statusMessage: parsed.error.issues[0]?.message || "Invalid message"})
    const uploadIds = [...new Set(parsed.data.uploadIds)]
    if (!parsed.data.content && !uploadIds.length) throw createError({statusCode: 400, statusMessage: "Message is empty"})

    if (activeSessions.has(session._id)) {
        throw createError({statusCode: 409, statusMessage: "Please wait for the current reply to finish"})
    }

    // Only files of this conversation that were not sent yet
    const pendingUploads = {_id: {$in: uploadIds}, sessionId: session._id, ready: true, messageId: {$exists: false}, discardedAt: {$exists: false}, orphanedAt: {$exists: false}}
    let files: Upload[] = []
    if (uploadIds.length) {
        const {uploads} = await useCollections()
        files = await uploads.find(pendingUploads).sort({createdAt: 1}).toArray()
        if (files.length !== uploadIds.length) throw createError({statusCode: 400, statusMessage: "An attached file is no longer available, please upload it again"})
        // Another message may have started meanwhile
        if (activeSessions.has(session._id)) throw createError({statusCode: 409, statusMessage: "Please wait for the current reply to finish"})
    }
    const attachments = files.map(uploadAttachment)
    const content = parsed.data.content || attachmentsText(attachments)

    const startedAt = Date.now()
    const encoder = new TextEncoder()
    let closed = false
    let controller!: ReadableStreamDefaultController<Uint8Array>

    const write = (chunk: string) => {
        if (closed) return
        try {
            controller.enqueue(encoder.encode(chunk))
        } catch {
            closed = true
        }
    }
    const send = (name: string, data: unknown) => write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
    const finish = () => {
        if (closed) return
        closed = true
        try {
            controller.close()
        } catch {}
    }

    async function run() {
        const {messages, sessions, uploads} = await useCollections()
        // While a human handles the conversation the message limit (assistant budget) does not apply.
        // Re-read the flag: a team reply may have claimed the session after it was loaded above.
        const current = await sessions.findOne({_id: session._id}, {projection: {humanHandledAt: 1, humanHandledBy: 1, visitorLanguage: 1, adminLanguage: 1, languageDetectAttempts: 1}})
        const handler = publicChatHandler(current, project)
        const human = handler.humanHandling
        session.visitorLanguage = current?.visitorLanguage
        session.adminLanguage = current?.adminLanguage
        session.languageDetectAttempts = current?.languageDetectAttempts
        const {enabled: autoTranslateEnabled} = await resolveAutoTranslate(project)

        const rateLimit = projectRateLimit(project, await getAppSettings())
        if (!human && (session.limitReached || (rateLimit > 0 && session.userMessageCount >= rateLimit))) {
            if (!session.limitReached) {
                await sessions.updateOne({_id: session._id}, {$set: {limitReached: true}})
                logger.info("Chat.limit", `Session ${session._id}`, `Project ${project._id}`, `Message limit reached (${rateLimit})`)
            }
            send("limit", {
                message: "You've reached the message limit for this conversation. Send your question to our team and we'll get back to you.",
                hasSupport: !!project.supportEmail
            })
            return
        }

        if (!human && !(await hasAiProvider())) {
            send("error", {message: "The assistant is not configured yet (no AI provider). Please try again later."})
            return
        }

        const now = new Date()
        const userMessage: ChatMessage = {_id: newId(), projectId: project._id, sessionId: session._id, role: "user", content, createdAt: now}
        if (attachments.length) {
            userMessage.attachments = attachments
            // Claims are rolled back whenever the message is not committed: a partial claim, a failed claim update or a failed insert
            const releaseClaims = () => uploads.updateMany({_id: {$in: uploadIds}, sessionId: session._id, messageId: userMessage._id}, {$unset: {messageId: ""}})
            let inserted = false
            try {
                const claimed = await uploads.updateMany(pendingUploads, {$set: {messageId: userMessage._id}})
                if (claimed.modifiedCount !== attachments.length) {
                    send("error", {message: "An attached file is no longer available, please upload it again."})
                    return
                }
                await messages.insertOne(userMessage)
                inserted = true
            } finally {
                if (!inserted) await releaseClaims().catch((err) => logger.warn("Chat.messages", `Attachment claims of message ${userMessage._id} not released`, err))
            }
        } else {
            await messages.insertOne(userMessage)
        }
        // Automatically detect visitor language (1st/2nd message) and translate incoming visitor message for admins
        const translationSetup = autoTranslateEnabled
            ? detectAndActivateSessionLanguage({project, session, userMessage}).catch((err) => {
                  logger.warn("Chat.translate", `Auto-translation setup failed for session ${session._id}`, err)
                  return {visitorLanguage: session.visitorLanguage, adminLanguage: session.adminLanguage}
              })
            : Promise.resolve({visitorLanguage: session.visitorLanguage, adminLanguage: session.adminLanguage})
        // Visitor messages while a human handles the chat don't consume the assistant budget
        const inc: Record<string, number> = {messageCount: 1}
        if (!human) inc.userMessageCount = 1
        await sessions.updateOne({_id: session._id}, {$inc: inc, $set: {lastMessageAt: now, visitorSeenAt: now}, $unset: {finishedAt: "", finishedBy: "", visitorAway: ""}})
        if (!human) session.userMessageCount++
        logger.info("Chat.messages", `Session ${session._id}`, `Project ${project._id}`, `Visitor message ${human ? "(human handling)" : `#${session.userMessageCount}`}`)
        // The first visitor message starts the conversation (sessions are created when the chat opens)
        if (!session.messageCount) {
            void notifyProject(project._id, "conversations", {
                title: `New conversation · ${project.title}`,
                body: `${session.visitorName || "Visitor"}: ${content}`,
                url: `/admin/projects/${project._id}/conversations/${session._id}`,
                tag: `session-${session._id}`
            })
        } else if (human) {
            // The assistant stays silent and no inbox item is created, so tell the team the visitor wrote back
            void notifyProject(project._id, "conversations", {
                title: `Visitor replied · ${project.title}`,
                body: `${session.visitorName || "Visitor"}: ${content}`,
                url: `/admin/projects/${project._id}/conversations/${session._id}`,
                tag: `session-${session._id}`
            })
        }
        send("meta", {userMessageId: userMessage._id, ...handler})
        if (human) {
            send("human", {})
            return
        }

        try {
            for await (const ev of generateAnswer({project, session, userMessage, startedAt, languageReady: translationSetup})) {
                if (ev.type === "delta") send("delta", {text: ev.text})
                else if (ev.type === "done") {
                    send("done", {message: publicChatMessage(ev.message, project, undefined, session.visitorLanguage, autoTranslateEnabled)})
                    if (autoTranslateEnabled) {
                        void translationSetup.then(({adminLanguage}) => {
                            if (adminLanguage && !ev.message.translations?.[adminLanguage]) {
                                translateMessageInBackground({project, sessionId: session._id, messageId: ev.message._id, targetLanguage: adminLanguage, content: ev.message.content})
                            }
                        })
                    }
                } else {
                    send("escalated", {questionId: ev.question._id, message: publicChatMessage(ev.message, project, undefined, session.visitorLanguage, autoTranslateEnabled)})
                    if (autoTranslateEnabled) {
                        void translationSetup.then(({adminLanguage}) => {
                            if (adminLanguage && !ev.message.translations?.[adminLanguage]) {
                                translateMessageInBackground({project, sessionId: session._id, messageId: ev.message._id, targetLanguage: adminLanguage, content: ev.message.content})
                            }
                        })
                    }
                }
            }
        } catch (err: any) {
            logger.error("Chat.messages", `Answer failed for session ${session._id}`, err)
            send("error", {message: "Sorry, something went wrong while generating the answer. Please try again."})
        }
    }

    activeSessions.add(session._id)
    const stream = new ReadableStream<Uint8Array>({
        start(c) {
            controller = c
            // Padding comment so proxies flush the response headers right away
            write(`: ${" ".repeat(2048)}\n\n`)
            // Keep-alive comments: Bun.serve closes connections idle for 10s by default
            const heartbeat = setInterval(() => write(": ping\n\n"), 5000)
            run()
                .catch((err: any) => {
                    logger.error("Chat.messages", `Stream failed for session ${session._id}`, err)
                    send("error", {message: "Sorry, something went wrong. Please try again."})
                })
                .finally(() => {
                    clearInterval(heartbeat)
                    activeSessions.delete(session._id)
                    finish()
                })
        },
        // Client went away: keep generating so the answer is stored and shown on reload
        cancel() {
            closed = true
        }
    })

    setResponseStatus(event, 200)
    setResponseHeaders(event, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store, no-transform",
        "X-Accel-Buffering": "no"
    })
    return stream
})
