import type {H3Event} from "h3"
import {createHmac, timingSafeEqual} from "node:crypto"
import type {AppSettings, ChatMessage, ChatSession, Project} from "#shared/types"
import {DEFAULT_SUPPORT_DISPLAY_NAME, DEFAULT_THEME, projectRateLimit} from "../../shared/types"
import {CHAT_DISABLED_CODE} from "../../shared/utils/chat-availability"
import {allowedUploadExtensions} from "../../shared/utils/uploads"

// Helpers shared by the public chat API (/api/chat/**), the chat page middleware and embed.js.

const PROJECT_TTL_MS = 30_000
const projectCache = new Map<string, {at: number; project: Project | null}>()
const ID_RE = /^[\w-]{1,64}$/

export const CHAT_MAX_MESSAGE_CHARS = 2000

/** Project lookup with a short in-memory cache (also caches misses). Returns disabled projects too. */
export async function getChatProject(projectId: string): Promise<Project | null> {
    if (!ID_RE.test(projectId)) return null
    const cached = projectCache.get(projectId)
    if (cached && Date.now() - cached.at < PROJECT_TTL_MS) return cached.project
    const {projects} = await useCollections()
    const project = await projects.findOne({_id: projectId})
    if (projectCache.size > 5000) projectCache.clear()
    projectCache.set(projectId, {at: Date.now(), project})
    return project
}

/** Drops a project from the public cache (call after updating a project to apply changes immediately). */
export function invalidateChatProject(projectId: string) {
    projectCache.delete(projectId)
}

/** The chat instance's own origins (request host and configured public chat URL). */
export function selfOrigins(event: H3Event): string[] {
    const origins = [getRequestURL(event, {xForwardedHost: true, xForwardedProto: true}).origin]
    const chatOrigin = urlOrigin(useRuntimeConfig(event).public.chatUrl)
    if (chatOrigin) origins.push(chatOrigin)
    return origins
}

export function isSelfOrigin(event: H3Event, origin: string): boolean {
    if (selfOrigins(event).includes(origin)) return true
    try {
        return new URL(origin).host === getRequestHost(event, {xForwardedHost: true})
    } catch {
        return false
    }
}

/**
 * Loads the project for `/api/chat/:projectId/**` (enabled by default) and rejects cross-origin requests
 * coming from origins that are neither this app nor an allowed embedding host.
 */
export async function requireChatProject(event: H3Event, opts: {checkOrigin?: boolean; allowDisabled?: boolean} = {}): Promise<Project> {
    const projectId = getRouterParam(event, "projectId") || ""
    const project = await getChatProject(projectId)
    if (!project) throw createError({statusCode: 404, statusMessage: "Chat not found"})
    if (opts.checkOrigin !== false) {
        const origin = getRequestHeader(event, "origin")
        if (origin && !isSelfOrigin(event, origin) && !isOriginAllowed(project, origin)) {
            throw createError({statusCode: 403, statusMessage: "Origin not allowed"})
        }
    }
    if (!project.enabled && !opts.allowDisabled) {
        throw createError({statusCode: 403, statusMessage: "Chat disabled", data: {code: CHAT_DISABLED_CODE}})
    }
    return project
}

function safeEqualHex(a: string, b: string): boolean {
    const ba = Buffer.from(a, "hex")
    const bb = Buffer.from(b, "hex")
    return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb)
}

/**
 * A separate bearer token for an emailed link, bound to the session's current email address. Keyed with the
 * server secret (`RAG_appSecret`, the same on the admin and chat apps) so database contents alone can't mint one;
 * null (no resume links) when the secret is not set.
 */
function chatResumeProof(session: Pick<ChatSession, "_id" | "tokenHash" | "visitorEmail">): string | null {
    const secret = process.env.NUXT_APP_SECRET
    if (!secret || !session.tokenHash || !session.visitorEmail) return null
    return createHmac("sha256", secret).update(`ragpulse-chat-resume:${session._id}:${session.tokenHash}:${session.visitorEmail.toLowerCase()}`).digest("hex")
}

/** Grants the browser a session credential that remains valid when the visitor changes their email. */
export function resumedChatToken(session: Pick<ChatSession, "_id" | "tokenHash">): string | undefined {
    const secret = process.env.NUXT_APP_SECRET
    if (!secret) return undefined
    return `resumed_${createHmac("sha256", secret).update(`ragpulse-chat-browser:${session._id}:${session.tokenHash}`).digest("hex")}`
}

/** Links to a hosted widget or to the standalone chat; the credential stays out of HTTP URLs. */
export function chatEmailUrl(project: Pick<Project, "_id" | "chatUrl">, session: Pick<ChatSession, "_id" | "tokenHash" | "visitorEmail"> | null, recipient: string): string {
    const base = project.chatUrl || publicUrl("chat", `/chat/${project._id}`)
    const proof = session && session.visitorEmail?.toLowerCase() === recipient.toLowerCase() ? chatResumeProof(session) : null
    if (!proof) return base
    return `${base}${base.includes("#") ? (base.endsWith("#") ? "" : "&") : "#"}ragpulse=${project._id}.${session!._id}.${proof}`
}

/** Loads the chat session from the `sid` router param and verifies the `x-session-token` header. Ended sessions are rejected unless `allowEnded`. */
export async function requireChatSession(event: H3Event, project: Project, opts: {allowEnded?: boolean; allowResume?: boolean} = {}): Promise<ChatSession> {
    const sid = getRouterParam(event, "sid") || ""
    const token = getRequestHeader(event, "x-session-token") || ""
    if (!ID_RE.test(sid) || !token || token.length > 200) throw createError({statusCode: 401, statusMessage: "Invalid session"})
    const {sessions} = await useCollections()
    const session = await sessions.findOne({_id: sid, projectId: project._id})
    const resume = /^resume_([a-f0-9]{64})$/.exec(token)
    const resumed = /^resumed_([a-f0-9]{64})$/.exec(token)
    const proof = session && resume && opts.allowResume ? chatResumeProof(session) : null
    const browser = session && resumed ? resumedChatToken(session) : undefined
    const valid = session && (resume ? !!proof && safeEqualHex(resume[1]!, proof) : resumed ? !!browser && safeEqualHex(resumed[1]!, browser.slice("resumed_".length)) : safeEqualHex(sha256(token), session.tokenHash))
    if (!valid || !session) {
        throw createError({statusCode: 401, statusMessage: "Invalid session"})
    }
    if ((await sessionEnded(session)) && !opts.allowEnded) throw createError({statusCode: 401, statusMessage: "This conversation has ended"})
    return session
}

/**
 * Whether the session ended: by the visitor, or after `chatAutoCloseDays` without messages.
 * Flags inactive sessions right away (the scheduler only closes them hourly) and updates `session`.
 */
export async function sessionEnded(session: Pick<ChatSession, "_id" | "endedAt" | "endReason" | "lastMessageAt">): Promise<boolean> {
    if (session.endedAt) return true
    const days = (await getAppSettings()).chatAutoCloseDays
    if (!days || new Date(session.lastMessageAt).getTime() >= Date.now() - days * 24 * 3600 * 1000) return false
    const {sessions} = await useCollections()
    session.endedAt = new Date()
    session.endReason = "inactive"
    await sessions.updateOne({_id: session._id, endedAt: {$exists: false}}, {$set: {endedAt: session.endedAt, endReason: session.endReason}})
    return true
}

/** Rejects team messages (admin panel or MCP) into an ended conversation. */
export async function assertSessionNotEnded(session: Pick<ChatSession, "_id" | "endedAt" | "endReason" | "lastMessageAt">): Promise<void> {
    if (!(await sessionEnded(session))) return
    const why = session.endReason === "inactive" ? "was closed after a period without messages" : "was ended by the visitor"
    throw createError({statusCode: 409, statusMessage: `This conversation ${why}, it can't receive new messages`})
}

/** Where a team reply looks for the same reply already in the chat: the team replies from `since` (and before `until`) that it `owns`. */
export interface ReplyScope {
    since?: Date
    until?: Date
    owns?: (reply: Pick<ChatMessage, "createdAt" | "questionId">) => boolean
}

const REPLY_LOCK_TTL_SECONDS = 30
const REPLY_LOCK_WAIT_MS = 10_000

/** Serializes team replies per session (across servers), so the duplicate check and the commit of a reply are atomic. */
async function withSessionReplyLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const name = `session-reply:${sessionId}`
    const owner = newId()
    const deadline = Date.now() + REPLY_LOCK_WAIT_MS
    while (!(await acquireLock(name, owner, REPLY_LOCK_TTL_SECONDS))) {
        if (Date.now() >= deadline) throw createError({statusCode: 503, statusMessage: "Another reply to this conversation is being posted, try again"})
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 100))
    }
    try {
        return await fn()
    } finally {
        // An unreleased lock expires after its TTL
        await releaseLock(name, owner).catch(() => {})
    }
}

/**
 * The latest team reply in the scope (by default the current visitor turn) when it has the same content as `message`.
 * Only its basic fields are returned: callers that may reply aren't necessarily allowed to read the stored message.
 */
async function repeatedReply(message: ChatMessage, scope?: ReplyScope): Promise<ChatMessage | null> {
    const {messages} = await useCollections()
    const since = scope ? scope.since : (await messages.findOne({sessionId: message.sessionId, role: "user"}, {sort: {createdAt: -1}, projection: {createdAt: 1}}))?.createdAt
    const createdAt = {...(since ? {$gte: since} : {}), ...(scope?.until ? {$lt: scope.until} : {})}
    const replies = await messages
        .find(
            {sessionId: message.sessionId, role: {$in: ["agent", "assistant"]}, escalated: {$ne: true}, emailFallback: {$ne: true}, ...(Object.keys(createdAt).length ? {createdAt} : {})},
            {sort: {createdAt: -1}, limit: scope?.owns ? 200 : 1, projection: {_id: 1, projectId: 1, sessionId: 1, role: 1, content: 1, questionId: 1, createdAt: 1}}
        )
        .toArray()
    const latest = scope?.owns ? replies.find(scope.owns) : replies[0]
    if (!latest || latest.content !== message.content) return null
    return {_id: latest._id, projectId: latest.projectId, sessionId: latest.sessionId, role: latest.role, content: latest.content, createdAt: latest.createdAt}
}

/**
 * Commits a team message only while the conversation is open: the conditional session update is the atomic
 * commit point, so a message can never stay posted after the session's `endedAt` was set. The inserted
 * message is rolled back when the visitor ended the conversation in the meantime, or when `afterCommit` fails.
 * An `agent` message repeating the latest team reply in `scope` (default: the current visitor turn) is not posted:
 * the existing reply's basic fields are returned instead. Agent replies are serialized per session, so concurrent
 * identical replies post once and no other reply can rely on a message that is still being committed.
 */
export async function commitSessionMessage(message: ChatMessage, options: {scope?: ReplyScope; afterCommit?: () => Promise<void>} = {}): Promise<{posted: boolean; message: ChatMessage}> {
    const commit = async (): Promise<{posted: boolean; message: ChatMessage}> => {
        const {messages, sessions} = await useCollections()
        if (message.role === "agent") {
            const existing = await repeatedReply(message, options.scope)
            if (existing) return {posted: false, message: existing}
        }
        await messages.insertOne(message)
        const adminReply = message.role === "agent" && message.author?.via === "admin" && !message.questionId
        let counted = false
        try {
            const res = await sessions.updateOne(
                {_id: message.sessionId, endedAt: {$exists: false}},
                {
                    $inc: {messageCount: 1},
                    $max: {lastMessageAt: message.createdAt, ...(adminReply ? {adminReplyEmailPendingAt: new Date()} : {})},
                    ...(adminReply ? {$set: {adminReplyEmailPendingId: message._id}} : {}),
                    $unset: {finishedAt: "", finishedBy: ""}
                }
            )
            if (!res.matchedCount) throw createError({statusCode: 409, statusMessage: "This conversation was ended by the visitor, it can't receive new messages"})
            counted = true
            await options.afterCommit?.()
            return {posted: true, message}
        } catch (err) {
            await messages.deleteOne({_id: message._id})
            if (counted) await sessions.updateOne({_id: message.sessionId}, {$inc: {messageCount: -1}})
            throw err
        }
    }
    return message.role === "agent" ? withSessionReplyLock(message.sessionId, commit) : commit()
}

/** Reads and parses a JSON body, rejecting bodies larger than `maxBytes`. */
export async function readLimitedJson(event: H3Event, maxBytes = 16_384): Promise<unknown> {
    const declared = Number(getRequestHeader(event, "content-length") || 0)
    if (declared > maxBytes) throw createError({statusCode: 413, statusMessage: "Request body too large"})
    const raw = await readRawBody(event, "utf8")
    if (!raw) return {}
    if (Buffer.byteLength(raw) > maxBytes) throw createError({statusCode: 413, statusMessage: "Request body too large"})
    try {
        return JSON.parse(raw)
    } catch {
        throw createError({statusCode: 400, statusMessage: "Invalid JSON body"})
    }
}

let warnedMissingSecret = false

/** Privacy friendly IP hash: rotates daily. */
export function hashIp(ip: string): string {
    const secret = process.env.NUXT_APP_SECRET || "ragpulse"
    if (!process.env.NUXT_APP_SECRET && !warnedMissingSecret) {
        warnedMissingSecret = true
        console.warn("RAG_appSecret is not set: visitor IPs are hashed with a public value. Set RAG_appSecret (NUXT_SESSION_PASSWORD is no longer used).")
    }
    return sha256(`${ip}|${new Date().toISOString().slice(0, 10)}|${secret}`).slice(0, 32)
}

export function publicChatConfig(project: Project, settings: Pick<AppSettings, "defaultRateLimit">) {
    return {
        projectId: project._id,
        enabled: project.enabled,
        title: project.title,
        website: project.website,
        theme: {...DEFAULT_THEME, ...project.theme, botName: project.theme?.botName || project.title},
        /** Agent icon URL (custom agent icon, else the project icon; versioned so caches refresh when the project changes) */
        icon: project.agentIcon || project.icon ? `/api/chat/${project._id}/icon?v=${new Date(project.updatedAt).getTime()}` : undefined,
        rateLimit: projectRateLimit(project, settings),
        hasSupport: !!project.supportEmail,
        supportEmail: project.enabled ? undefined : project.supportEmail || undefined,
        allowedHosts: allowedHostPatterns(project)
    }
}

/** What the chat needs to offer uploads, undefined when visitors can't upload. */
export function publicUploadConfig(s: AppSettings) {
    const extensions = allowedUploadExtensions(s)
    if (extensions && !extensions.length) return undefined
    return {
        /** Unset = any type that isn't blocked */
        extensions: extensions ?? undefined,
        maxBytes: Math.floor(s.uploadMaxMb * 1024 * 1024)
    }
}

export type PublicChatConfig = ReturnType<typeof publicChatConfig>

/** The active handler's name is only public for admin takeovers when the project opts in. */
export function publicChatHandler(session: Pick<ChatSession, "humanHandledAt" | "humanHandledBy"> | null, project: Pick<Project, "supportDisplayName">) {
    const humanHandling = !!session?.humanHandledAt
    const handler = session?.humanHandledBy
    const humanHandlerName = humanHandling && project.supportDisplayName?.useAdminName && handler?.via === "admin" ? handler.name.trim() || undefined : undefined
    return {humanHandling, humanHandlerName}
}

export function publicChatSession(session: ChatSession, project: Pick<Project, "supportDisplayName">) {
    return {
        _id: session._id,
        visitorName: session.visitorName,
        visitorEmail: session.visitorEmail,
        userMessageCount: session.userMessageCount,
        limitReached: session.limitReached,
        /** A human from the team is replying: the assistant does not answer (header shows "human" instead of "agent") */
        ...publicChatHandler(session, project),
        /** A malicious file was uploaded: no more uploads */
        uploadsBlocked: !!session.flagged || undefined,
        /** The conversation ended (by the visitor, or `inactive` after a period without messages): it is read-only */
        endedAt: session.endedAt,
        endReason: session.endReason,
        visitorLanguage: session.visitorLanguage,
        createdAt: session.createdAt
    }
}

/** Name shown to the visitor for a support reply. */
export function supportReplyName(project: Pick<Project, "supportDisplayName">, author?: ChatMessage["author"]): string {
    const support = project.supportDisplayName
    const adminName = support?.useAdminName && author?.via === "admin" ? author.name.trim() : ""
    return adminName || support?.customName || DEFAULT_SUPPORT_DISPLAY_NAME
}

/** Message as shown to the visitor. Source code references are dropped when the project hides them. */
export function publicChatMessage(message: ChatMessage, project: Pick<Project, "showCodeSources" | "supportDisplayName" | "autoTranslate">, discardedUploads?: Set<string>, visitorLanguage?: string, autoTranslateEnabled?: boolean) {
    // Sources stored before the `kind` field existed count as documents
    const all = message.sources?.map((s) => ({...s, kind: s.kind === "code" ? ("code" as const) : ("docs" as const)}))
    const sources = project.showCodeSources === false ? all?.filter((s) => s.kind !== "code") : all
    const enabled = autoTranslateEnabled ?? !!project.autoTranslate
    const translation = enabled && visitorLanguage && message.role !== "user" ? message.translations?.[visitorLanguage] : undefined
    return {
        _id: message._id,
        role: message.role,
        content: message.content,
        ...(translation ? {translation} : {}),
        supportName: message.role === "agent" ? supportReplyName(project, message.author) : undefined,
        sources: sources?.length ? sources : undefined,
        attachments: message.attachments?.map((a) => ({uploadId: a.uploadId, name: a.name, size: a.size, ...(discardedUploads?.has(a.uploadId) ? {discarded: true} : {})})),
        escalated: message.escalated || undefined,
        emailFallback: message.emailFallback || undefined,
        createdAt: message.createdAt
    }
}
