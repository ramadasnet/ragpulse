<script setup lang="ts">
import {MessageSquarePlus, RotateCcw, X} from "@lucide/vue"
import type {ChatTheme} from "#shared/types"
import {DEFAULT_THEME} from "#shared/types"
import {chatAvailabilityError} from "#shared/utils/chat-availability"
import {isUploadNameAllowed, UPLOAD_MAX_PER_MESSAGE} from "#shared/utils/uploads"

definePageMeta({layout: "blank"})

interface ChatConfig {
    projectId: string
    enabled: boolean
    title: string
    website: string
    theme: ChatTheme
    icon?: string
    rateLimit: number
    hasSupport: boolean
    supportEmail?: string
    /** Present when visitors may upload files (unset extensions = any type that isn't blocked) */
    uploads?: {extensions?: string[]; maxBytes: number}
}
interface PublicSession {
    _id: string
    visitorName: string
    visitorEmail?: string
    userMessageCount: number
    limitReached: boolean
    humanHandling?: boolean
    humanHandlerName?: string
    /** A malicious file was uploaded: no more uploads in this conversation */
    uploadsBlocked?: boolean
    /** The conversation ended: by the visitor, or `inactive` after a period without messages */
    endedAt?: string
    endReason?: "visitor" | "inactive"
    visitorLanguage?: string
}
interface Stored {
    sessionId: string
    token: string
    name?: string
    email?: string
}

const MAX_CHARS = 2000
const POLL_MS = 15_000

const route = useRoute()
const {$chatResume} = useNuxtApp()
const projectId = String(route.params.projectId || "")
const preview = route.query.preview === "1"
const embed = route.query.embed === "1"
const parentParam = typeof route.query.parent === "string" ? route.query.parent : ""
const api = `/api/chat/${encodeURIComponent(projectId)}`
// Origin of the admin app, which embeds this page for the appearance preview
const adminOrigin = urlOrigin(publicBaseUrl("admin"))

const {data: config} = await useFetch<ChatConfig>(`${api}/config`, {key: `chat-config-${projectId}`})
if (!config.value && !preview) throw createError({statusCode: 404, statusMessage: "Chat not found", fatal: true})

// ---------- Theme ----------
const themeOverride = ref<Partial<ChatTheme> | null>(null)
const titleOverride = ref("")
// User agent of the visitor (request header during SSR), resolves the "auto" style without a flash on hydration
const userAgent = import.meta.server ? useRequestHeaders(["user-agent"])["user-agent"] || "" : navigator.userAgent
const theme = computed(() => {
    const t = resolveChatTheme({...config.value?.theme, ...themeOverride.value})
    return t.style === "auto" ? {...t, style: platformChatStyle(userAgent)} : t
})
const vars = computed(() => chatThemeVars(theme.value))
const title = computed(() => titleOverride.value || config.value?.title || "Chat")
const botName = computed(() => theme.value.botName || title.value)
const botInitial = computed(() => (botName.value.trim()[0] || "A").toUpperCase())
const iconOverride = ref<string | null>(null)
const botIcon = computed(() => (iconOverride.value === null ? config.value?.icon : iconOverride.value || undefined))

useHead({
    title: computed(() => `${botName.value} · ${title.value}`),
    htmlAttrs: {style: computed(() => `color-scheme:${theme.value.mode};background:${vars.value["--c-bg"]}`)},
    bodyAttrs: {style: computed(() => `background:${vars.value["--c-bg"]}`)},
    meta: [
        {name: "robots", content: "noindex"},
        {name: "theme-color", content: computed(() => vars.value["--c-bg"])}
    ]
})

// ---------- State ----------
const phase = ref<"loading" | "chat" | "offline">(!preview && config.value?.enabled === false ? "offline" : "loading")
const session = ref<PublicSession | null>(null)
const stored = ref<Stored | null>(null)
const messages = ref<ChatUiMessage[]>([])
const draft = ref("")
const streaming = ref(false)
const creatingSession = ref(false)
const banner = ref("")
const limit = ref<{message: string; hasSupport: boolean; question?: string; sent?: boolean} | null>(null)
const limitPending = ref(false)
const limitError = ref("")
const escalation = ref<{messageId: string; doneEmail?: string} | null>(null)
const emailPending = ref(false)
const emailError = ref("")
const composer = ref<{focus: () => void} | null>(null)
const confirmDialog = ref<HTMLDialogElement | null>(null)
const scroller = ref<HTMLElement | null>(null)
const viewportStyle = ref<{"--viewport-top": string; "--viewport-height": string}>()
let viewport: VisualViewport | null = null
let viewportFrame: number | undefined
let localId = 0
let bannerTimer: ReturnType<typeof setTimeout> | undefined

const welcome = computed<ChatUiMessage>(() => ({
    _id: "welcome",
    role: "assistant",
    content: phase.value === "offline" ? "Support is offline." : theme.value.welcomeMessage || DEFAULT_THEME.welcomeMessage
}))
const offlineSupportEmail = computed(() => (phase.value === "offline" ? config.value?.supportEmail : undefined))
const remaining = computed(() => {
    const max = config.value?.rateLimit || 0
    if (!max || !session.value) return null
    return Math.max(0, max - session.value.userMessageCount)
})
// A team member is replying: the assistant (and its message limit) is paused
const humanHandling = computed(() => !!session.value?.humanHandling)
const headerName = computed(() => (humanHandling.value && session.value?.humanHandlerName) || botName.value)
const showLimit = computed(() => !!limit.value && !humanHandling.value)
// Ended or closed for inactivity on the server: read-only, the visitor can only start a new conversation
const ended = computed(() => !!session.value?.endedAt)
const endedText = computed(() => (session.value?.endReason === "inactive" ? "This conversation was closed after a period without messages." : "This conversation has ended."))
const composerHint = computed(() => {
    if (humanHandling.value) return "A team member is replying to you here"
    return remaining.value !== null && remaining.value <= 3 && !limit.value ? `${remaining.value} message${remaining.value === 1 ? "" : "s"} left in this conversation` : ""
})

// ---------- Uploads ----------
interface PendingUpload {
    id: string
    name: string
    size: number
    status: "uploading" | "ready"
    uploadId?: string
}
const chips = ref<PendingUpload[]>([])
const uploadError = ref("")
/** The sent file shown in the preview dialog */
const previewFile = ref<NonNullable<ChatUiMessage["attachments"]>[number] | null>(null)
/** Announced to screen readers (uploads have no visible progress beyond the chips) */
const uploadNote = ref("")

const canAttach = computed(() => {
    if (!config.value?.uploads || preview || ended.value || session.value?.uploadsBlocked) return false
    if (!humanHandling.value && (session.value?.limitReached || (remaining.value !== null && remaining.value <= 0))) return false
    return true
})
const acceptTypes = computed(() => config.value?.uploads?.extensions?.map((e) => `.${e}`).join(",") || undefined)

function removeChip(id: string) {
    chips.value = chips.value.filter((c) => c.id !== id)
}

// Only file drags are intercepted across the chat page: dragged text still drops into the textarea as usual
function onFileDragover(e: DragEvent) {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault()
}

function onFileDrop(e: DragEvent) {
    if (!e.dataTransfer?.types.includes("Files")) return
    // A file drop anywhere on the chat must never open the file in the browser
    e.preventDefault()
    if (!canAttach.value || phase.value !== "chat" || showLimit.value || ended.value) return
    const files = [...(e.dataTransfer?.files ?? [])]
    if (files.length) addFiles(files)
}

/** Checks files client-side, creates the session when needed and uploads them one after another. */
async function addFiles(list: File[]) {
    const cfg = config.value?.uploads
    if (!cfg || !canAttach.value || !list.length) return
    uploadError.value = ""
    const maxMb = Math.round((cfg.maxBytes / (1024 * 1024)) * 10) / 10
    const accepted: Array<{file: File; chip: PendingUpload}> = []
    for (const file of list) {
        if (chips.value.length + accepted.length >= UPLOAD_MAX_PER_MESSAGE) {
            uploadError.value = `At most ${UPLOAD_MAX_PER_MESSAGE} files can be attached to a message`
            break
        }
        if (!isUploadNameAllowed(file.name, cfg.extensions ?? null)) {
            uploadError.value = `“${file.name}” is not an allowed file type`
            continue
        }
        if (file.size > cfg.maxBytes) {
            uploadError.value = `Files are limited to ${maxMb} MB`
            continue
        }
        const chip: PendingUpload = reactive({id: `f${++localId}`, name: file.name, size: file.size, status: "uploading"})
        accepted.push({file, chip})
    }
    if (!accepted.length) return
    // Chips count towards the limit before the session is awaited, so overlapping batches can't pass it together
    chips.value.push(...accepted.map((a) => a.chip))
    const st = await ensureSession()
    if (!st?.token) {
        const pending = new Set(accepted.map((a) => a.chip))
        chips.value = chips.value.filter((c) => !pending.has(c))
        return
    }
    for (const {chip, file} of accepted) {
        // The server accepts one upload at a time per session: chips appear at once, network requests run in order
        uploadQueue = uploadQueue.then(() => uploadOne(chip, file, st))
    }
}

// One network upload at a time, even when batches overlap (see addFiles)
let uploadQueue: Promise<void> = Promise.resolve()

async function uploadOne(chip: PendingUpload, file: File, st: Stored) {
    // The conversation was reset (or the chip removed) while this upload waited in the queue: no-op
    const stale = () => stored.value?.token !== st.token || !chips.value.includes(chip)
    if (stale()) return
    uploadNote.value = `Uploading ${file.name}`
    try {
        const res = await fetch(`${api}/sessions/${st.sessionId}/uploads`, {
            method: "POST",
            headers: {"x-session-token": st.token, "x-file-name": encodeURIComponent(file.name)},
            body: file
        })
        if (!res.ok) {
            const data: any = await res.json().catch(() => null)
            if (stale()) return
            chips.value = chips.value.filter((c) => c !== chip)
            if (await recoverChatAvailability(res.status, data)) return
            uploadError.value = data?.statusMessage || data?.message || `Upload failed (${res.status})`
            if (res.status === 403 && session.value && /blocked/i.test(uploadError.value)) session.value.uploadsBlocked = true
            return
        }
        const result = JSON.parse((await res.text()).trim())
        if (stale()) return
        if (result.status === "ok") {
            chip.status = "ready"
            chip.uploadId = result.upload.uploadId
            chip.name = result.upload.name
            uploadNote.value = `${chip.name} is ready`
        } else if (result.status === "escalated") {
            // The file was posted for the team right away: no chip, the messages show in the conversation
            chips.value = chips.value.filter((c) => c !== chip)
            if (result.session) session.value = result.session
            for (const m of result.messages ?? []) {
                if (!messages.value.some((x) => x._id === m._id)) messages.value.push(m)
            }
            attachDetailsForm()
            uploadNote.value = `${chip.name} was sent to the team`
            scrollToBottom(true)
        } else if (result.status === "rejected") {
            chips.value = chips.value.filter((c) => c !== chip)
            uploadError.value = result.message || "This file was rejected"
            uploadNote.value = `${chip.name} was rejected`
        } else if (result.status === "blocked") {
            chips.value = []
            uploadError.value = result.message || "Uploads are blocked in this conversation"
            uploadNote.value = uploadError.value
            if (session.value) session.value.uploadsBlocked = true
        }
    } catch {
        if (stale()) return
        chips.value = chips.value.filter((c) => c !== chip)
        uploadError.value = "The upload failed. Check your connection and try again."
    }
}

function showBanner(text: string) {
    banner.value = text
    clearTimeout(bannerTimer)
    bannerTimer = setTimeout(() => (banner.value = ""), 7000)
}

function errorText(err: any, fallback = "Something went wrong, please try again."): string {
    return err?.data?.statusMessage || err?.data?.message || err?.statusMessage || fallback
}

// ---------- Storage (may be unavailable in third-party iframes) ----------
const storageKey = `ragpulse:${projectId}`
let memoryStore: string | null = null
function readStored(): Stored | null {
    let raw: string | null = memoryStore
    try {
        raw = localStorage.getItem(storageKey)
    } catch {}
    try {
        const value = raw ? JSON.parse(raw) : null
        return value?.sessionId && value?.token ? value : null
    } catch {
        return null
    }
}
let transientResume = false

function writeStored(value: Stored | null) {
    if (transientResume) return
    memoryStore = value ? JSON.stringify(value) : null
    try {
        if (value) localStorage.setItem(storageKey, memoryStore!)
        else localStorage.removeItem(storageKey)
    } catch {}
}

// ---------- Scrolling ----------
const stick = ref(true)
function onScroll() {
    const el = scroller.value
    if (el) stick.value = el.scrollHeight - el.scrollTop - el.clientHeight < 90
}
function scrollToBottom(force = false) {
    nextTick(() => {
        const el = scroller.value
        if (el && (force || stick.value)) el.scrollTop = el.scrollHeight
    })
}
watch(
    () => [messages.value.length, messages.value[messages.value.length - 1]?.content, limit.value, escalation.value, phase.value, ended.value],
    () => scrollToBottom()
)

// ---------- Session ----------
function applyServer(list: ChatUiMessage[], s: PublicSession) {
    session.value = s
    if (stored.value && (s.visitorEmail || s.visitorName) && (stored.value.email !== s.visitorEmail || stored.value.name !== s.visitorName)) {
        stored.value = {...stored.value, name: s.visitorName || stored.value.name, email: s.visitorEmail || stored.value.email}
        writeStored(stored.value)
    }
    if (
        !streaming.value &&
        (list.length !== messages.value.length ||
            list.some(
                (m, i) =>
                    m._id !== messages.value[i]?._id ||
                    m.supportName !== messages.value[i]?.supportName ||
                    m.translation !== messages.value[i]?.translation ||
                    m.attachments?.some((a, j) => a.discarded !== messages.value[i]?.attachments?.[j]?.discarded)
            ))
    ) {
        messages.value = list
    }
    if (s.limitReached && !limit.value) {
        limit.value = {message: "You've reached the message limit for this conversation. Send your question to our team and we'll get back to you.", hasSupport: !!config.value?.hasSupport}
    }
    attachDetailsForm()
}

/** Shows the details form under the latest escalation (or the later email notice) while the name or email is missing. */
function attachDetailsForm() {
    const messageId = detailsFormMessageId(messages.value, session.value ?? {})
    if (messageId && escalation.value?.messageId !== messageId) escalation.value = {messageId}
}

// The embed widget keeps its iframe loaded while closed and reports open / closed (ragpulse:visibility)
const panelOpen = ref(true)
/** Whether the visitor can see the chat: decides if team answers are also emailed to them. */
function chatVisible() {
    return document.visibilityState === "visible" && panelOpen.value
}

let lastPoll = 0
async function loadSession(silent = false, resume?: Stored): Promise<void> {
    const st = resume ?? stored.value
    const presenceOnly = streaming.value
    const visible = chatVisible()
    // An ended conversation can't change anymore: no need to poll it
    if (!st?.token || (!resume && ended.value) || (presenceOnly && (resume || !visible))) return
    const version = resume ? ++conversationVersion : conversationVersion
    lastPoll = Date.now()
    try {
        const res = await $fetch<{session: PublicSession; messages: ChatUiMessage[]; token?: string}>(`${api}/sessions/${st.sessionId}`, {
            headers: {"x-session-token": st.token},
            query: visible ? {visible: 1, ...(presenceOnly ? {presenceOnly: 1} : {})} : undefined
        })
        // Ignore a response for a conversation that was reset while the request was pending
        if (presenceOnly || version !== conversationVersion || phase.value === "offline") return
        if (resume) {
            if (!res.token) throw new Error("Missing browser credential")
            const saved = readStored()
            transientResume = !!saved && saved.sessionId !== resume.sessionId
            if (stored.value?.sessionId !== resume.sessionId) resetConversation({preserveSaved: true})
            stored.value = saved?.sessionId === resume.sessionId && !saved.token.startsWith("resume_") ? saved : {...resume, token: res.token}
            writeStored(stored.value)
        } else if (stored.value?.token !== st.token) return
        else if (res.token) {
            stored.value = {...st, token: res.token}
            writeStored(stored.value)
        }
        applyServer(res.messages, res.session)
        phase.value = "chat"
    } catch (err: any) {
        if (version !== conversationVersion) return
        const status = err?.statusCode || err?.response?.status
        if ((await recoverChatAvailability(status, err?.data)) || version !== conversationVersion || phase.value === "offline") return
        if (presenceOnly) return
        if (resume) {
            showBanner("Could not reopen the conversation from this link.")
            if (stored.value) return loadSession()
            phase.value = "chat"
            return
        }
        if (stored.value?.token !== st.token) return
        if (status === 401 || status === 404) {
            resetConversation()
            return
        }
        if (!silent) {
            phase.value = "chat"
            showBanner("Could not load the conversation. Check your connection.")
        }
    }
}

function parentOrigin(): string {
    if (parentParam) return parentParam
    try {
        if (window.self !== window.top && document.referrer) return new URL(document.referrer).origin
    } catch {}
    return ""
}

// The session is created lazily on the visitor's first message, keeping details already shared on escalation
let conversationVersion = 0
let pendingSession: {version: number; promise: Promise<Stored | null>} | null = null

async function ensureSession(): Promise<Stored | null> {
    if (stored.value?.token) return stored.value
    if (pendingSession?.version === conversationVersion) return pendingSession.promise
    const version = conversationVersion
    // The language is part of the creation request: the selector is locked until the session exists
    creatingSession.value = true
    const promise = (async () => {
        try {
            const res = await $fetch<{sessionId: string; token: string; session: PublicSession}>(`${api}/sessions`, {
                method: "POST",
                body: {name: stored.value?.name || "", email: stored.value?.email || "", parentOrigin: parentOrigin() || undefined}
            })
            // A reset while this request was pending invalidates it: it must not write credentials of the old conversation
            if (version !== conversationVersion) return null
            stored.value = {sessionId: res.sessionId, token: res.token, name: stored.value?.name, email: stored.value?.email}
            writeStored(stored.value)
            session.value = res.session
            return stored.value
        } catch (err) {
            if (version !== conversationVersion || (await recoverFetchError(err))) return null
            if (version === conversationVersion) showBanner(errorText(err))
            return null
        }
    })()
    pendingSession = {version, promise}
    try {
        return await promise
    } finally {
        if (pendingSession?.promise === promise) pendingSession = null
        if (version === conversationVersion) creatingSession.value = false
    }
}

/** Reloads the session after a 401 and shows it when it has ended; false when the credentials are no longer valid. */
async function showEndedSession(st: Stored): Promise<boolean> {
    try {
        const res = await $fetch<{session: PublicSession; messages: ChatUiMessage[]}>(`${api}/sessions/${st.sessionId}`, {headers: {"x-session-token": st.token}})
        if (stored.value?.token !== st.token) return true
        if (!res.session.endedAt) return false
        applyServer(res.messages, res.session)
        messages.value = res.messages
        return true
    } catch {
        return false
    }
}

function resetConversation(opts: {preserveSaved?: boolean} = {}) {
    conversationVersion++
    const prev = stored.value
    if (!opts.preserveSaved) writeStored(null)
    stored.value = prev ? {...prev, sessionId: "", token: ""} : null
    session.value = null
    messages.value = []
    limit.value = null
    escalation.value = null
    chips.value = []
    uploadError.value = ""
    draft.value = ""
    creatingSession.value = false
    phase.value = "chat"
}

function newConversation() {
    if (streaming.value) return
    // Ends the current conversation on the server so the team can't post into it anymore
    const st = stored.value
    if (st?.sessionId && st.token && !ended.value) $fetch(`${api}/sessions/${st.sessionId}/end`, {method: "POST", headers: {"x-session-token": st.token}}).catch(() => {})
    resetConversation()
}

/** The header's refresh button: asks for confirmation before clearing a conversation (also a saved one that failed to load). */
function askNewConversation() {
    if (streaming.value) return
    if (messages.value.length || stored.value?.token) confirmDialog.value?.showModal()
    else newConversation()
}

function confirmNewConversation() {
    confirmDialog.value?.close()
    newConversation()
}

// ---------- Sending (SSE) ----------
async function readSse(body: ReadableStream<Uint8Array>, onEvent: (name: string, data: any) => void) {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    while (true) {
        const {done, value} = await reader.read()
        if (done) break
        buffer += decoder.decode(value, {stream: true})
        let idx: number
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const raw = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 2)
            let name = "message"
            let data = ""
            for (const line of raw.split("\n")) {
                if (line.startsWith("event:")) name = line.slice(6).trim()
                else if (line.startsWith("data:")) data += line.slice(5).trim()
            }
            if (!data) continue
            try {
                onEvent(name, JSON.parse(data))
            } catch {}
        }
    }
}

function removeMessage(id: string) {
    messages.value = messages.value.filter((m) => m._id !== id)
}

async function send(content: string) {
    if (preview) return previewSend(content)
    if (phase.value !== "chat" || streaming.value || showLimit.value) return
    // Busy while the session is created, so a second submit can't start another one
    streaming.value = true
    const st = await ensureSession()
    if (!st?.token) {
        streaming.value = false
        return
    }
    const ready = chips.value.filter((c) => c.status === "ready" && c.uploadId)
    const attachments = ready.map((c) => ({uploadId: c.uploadId!, name: c.name, size: c.size}))
    draft.value = ""
    banner.value = ""
    uploadError.value = ""
    const userId = `local-u${++localId}`
    const botId = `local-a${localId}`
    messages.value.push({_id: userId, role: "user", content, ...(attachments.length ? {attachments} : {})})
    const user = messages.value[messages.value.length - 1]!
    const bot = reactive<ChatUiMessage>({_id: botId, role: "assistant", content: "", streaming: true})
    const showBot = () => {
        if (!messages.value.some((m) => m._id === botId)) messages.value.push(bot)
    }
    let handedOff = false
    // No typing indicator while a human handles the conversation
    if (!humanHandling.value) showBot()
    scrollToBottom(true)
    stick.value = true

    try {
        const res = await fetch(`${api}/sessions/${st.sessionId}/messages`, {
            method: "POST",
            headers: {"content-type": "application/json", "x-session-token": st.token},
            body: JSON.stringify({content, ...(attachments.length ? {uploadIds: attachments.map((a) => a.uploadId)} : {})})
        })
        if (!res.ok || !res.body) {
            const data: any = await res.json().catch(() => null)
            removeMessage(userId)
            removeMessage(botId)
            draft.value = content
            if (await recoverChatAvailability(res.status, data)) return
            if (res.status === 401) {
                // A 401 also means the conversation ended: keep it visible (read-only) instead of clearing it
                if (await showEndedSession(st)) {
                    showBanner("This conversation has ended, so your message was not sent.")
                    return
                }
                resetConversation()
                draft.value = content
                showBanner("Your conversation expired. Please try again.")
                return
            }
            showBanner(data?.statusMessage || data?.message || `Request failed (${res.status})`)
            return
        }
        // The message is committed even when the stream drops now: clear the sent chips at once (chips added after Send stay)
        const sent = new Set(ready.map((c) => c.id))
        chips.value = chips.value.filter((c) => !sent.has(c.id))
        await readSse(res.body, (name, data) => {
            if (name === "meta") {
                user._id = data.userMessageId
                if (session.value) {
                    session.value.userMessageCount++
                    session.value.humanHandling = data.humanHandling
                    session.value.humanHandlerName = data.humanHandlerName
                }
            } else if (name === "delta") {
                showBot()
                bot.content += data.text
            } else if (name === "done") {
                showBot()
                Object.assign(bot, data.message, {streaming: false})
            } else if (name === "escalated") {
                showBot()
                Object.assign(bot, data.message, {streaming: false})
                attachDetailsForm()
            } else if (name === "human") {
                handedOff = true
                removeMessage(botId)
            } else if (name === "limit") {
                removeMessage(userId)
                removeMessage(botId)
                if (session.value) session.value.limitReached = true
                limit.value = {message: data.message, hasSupport: !!data.hasSupport, question: content}
                if (session.value) {
                    session.value.humanHandling = false
                    session.value.humanHandlerName = undefined
                }
            } else if (name === "error") {
                showBot()
                bot.streaming = false
                bot.content = ""
                bot.error = data.message || "Something went wrong."
            }
        })
    } catch {
        if (!bot.content && !handedOff) {
            showBot()
            bot.error = "Connection lost. Please try again."
        }
    } finally {
        bot.streaming = false
        streaming.value = false
        if (!bot.content && !bot.error && messages.value.includes(bot)) bot.error = "No answer received. Please try again."
    }
}

async function sendDetails(payload: {name: string; email: string}) {
    const st = stored.value
    if (!st?.token || !escalation.value) return
    emailPending.value = true
    emailError.value = ""
    try {
        const res = await $fetch<{session: PublicSession}>(`${api}/sessions/${st.sessionId}/escalate`, {
            method: "POST",
            headers: {"x-session-token": st.token},
            body: payload
        })
        session.value = res.session
        stored.value = {...st, name: payload.name, email: payload.email}
        writeStored(stored.value)
        escalation.value = {...escalation.value, doneEmail: payload.email}
    } catch (err) {
        if (!(await recoverFetchError(err))) emailError.value = errorText(err)
    } finally {
        emailPending.value = false
    }
}

async function sendToTeam(payload: {name: string; email: string; question: string}) {
    const st = stored.value
    if (!st?.token || !limit.value) return
    limitPending.value = true
    limitError.value = ""
    try {
        const res = await $fetch<{session: PublicSession; message?: ChatUiMessage}>(`${api}/sessions/${st.sessionId}/escalate`, {
            method: "POST",
            headers: {"x-session-token": st.token},
            body: payload
        })
        session.value = res.session
        if (res.message) messages.value.push(res.message)
        stored.value = {...st, name: payload.name, email: payload.email}
        writeStored(stored.value)
        limit.value = {...limit.value, sent: true}
    } catch (err) {
        if (!(await recoverFetchError(err))) limitError.value = errorText(err)
    } finally {
        limitPending.value = false
    }
}

// ---------- Embed / preview ----------
function closeEmbed() {
    let target = "*"
    try {
        if (parentParam) target = new URL(parentParam).origin
    } catch {}
    window.parent?.postMessage({type: "ragpulse:close"}, target)
}

function previewSend(content: string) {
    draft.value = ""
    messages.value.push({_id: `p-u${++localId}`, role: "user", content})
    messages.value.push({_id: `p-a${localId}`, role: "assistant", content: "This is a **preview**. Real answers will appear here once the chat is live."})
}

function onMessage(e: MessageEvent) {
    if (e.origin !== adminOrigin || e.data?.type !== "ragpulse:theme") return
    if (e.data.theme && typeof e.data.theme === "object") themeOverride.value = e.data.theme
    if (typeof e.data.title === "string") titleOverride.value = e.data.title
    if (typeof e.data.icon === "string") iconOverride.value = e.data.icon
}

// The widget was closed: clears the server-side presence flag so pending team answers get emailed
function reportClosed() {
    const st = stored.value
    if (!st?.token) return
    $fetch(`${api}/sessions/${st.sessionId}`, {headers: {"x-session-token": st.token}, query: {visible: 0}}).catch(() => {})
}

function onEmbedMessage(e: MessageEvent) {
    if (e.source !== window.parent || e.data?.type !== "ragpulse:visibility") return
    if (parentParam && e.origin !== urlOrigin(parentParam)) return
    const wasOpen = panelOpen.value
    panelOpen.value = !!e.data.open
    if (panelOpen.value && phase.value === "offline") refreshChatAvailability()
    else if (panelOpen.value && phase.value === "chat") loadSession(true)
    else if (wasOpen && !panelOpen.value && phase.value === "chat") reportClosed()
}

function onKeydown(e: KeyboardEvent) {
    // Escape closes the confirmation or preview dialog first, not the whole widget
    if (e.key === "Escape" && embed && !confirmDialog.value?.open && !previewFile.value) closeEmbed()
}

function onResize() {
    scrollToBottom()
}

// Same rule as the embed script: follow the visual viewport only at scale 1. While pinch-zoomed,
// fixed elements stay on the layout viewport and the browser pans over them.
function fitViewport() {
    if (!viewport) return
    viewportStyle.value = viewport.scale === 1 ? {"--viewport-top": `${viewport.offsetTop}px`, "--viewport-height": `${viewport.height}px`} : undefined
    scrollToBottom()
}

// WebKit can update visualViewport after dispatching the event.
function scheduleViewportFit() {
    if (viewportFrame !== undefined) return
    viewportFrame = window.requestAnimationFrame(() => {
        viewportFrame = window.requestAnimationFrame(() => {
            viewportFrame = undefined
            fitViewport()
        })
    })
}

function onVisible() {
    if (document.visibilityState !== "visible") return
    if (phase.value === "offline" && panelOpen.value) refreshChatAvailability()
    else if (phase.value === "chat" && Date.now() - lastPoll > 3000) loadSession(true)
}

function reopenFromLink() {
    const resume = $chatResume.value
    if (!resume || resume.projectId !== projectId || streaming.value || phase.value === "offline") return false
    $chatResume.value = undefined
    const current = stored.value
    if (current && current.sessionId === resume.sessionId && !current.token.startsWith("resume_")) loadSession()
    else loadSession(false, {sessionId: resume.sessionId, token: resume.token})
    return true
}

function startChat() {
    phase.value = "loading"
    stored.value ??= readStored()
    if (reopenFromLink()) return
    if (stored.value?.token && !ended.value) loadSession()
    else {
        phase.value = "chat"
        // Avoid popping the keyboard on mobile
        if (window.matchMedia("(min-width: 640px)").matches) nextTick(() => composer.value?.focus())
    }
}

function enterOffline() {
    phase.value = "offline"
    banner.value = ""
    uploadError.value = ""
    confirmDialog.value?.close()
    previewFile.value = null
}

let availabilityCheck: Promise<void> | undefined
let availabilityAbort: AbortController | undefined
/** Checks both directions without discarding the saved conversation or any unsent draft. */
function refreshChatAvailability(resumeChat = true) {
    if (availabilityCheck) return availabilityCheck
    const controller = (availabilityAbort = new AbortController())
    availabilityCheck = $fetch<ChatConfig>(`${api}/config`, {cache: "no-store", signal: controller.signal})
        .then((latest) => {
            if (controller.signal.aborted) return
            config.value = latest
            if (!latest.enabled) enterOffline()
            else if (resumeChat && phase.value === "offline" && !streaming.value) startChat()
        })
        .catch((err) => {
            if (controller.signal.aborted || err?.statusCode !== 404) return
            if (config.value?.supportEmail) config.value = {...config.value, supportEmail: undefined}
            enterOffline()
        })
        .finally(() => {
            availabilityCheck = undefined
            availabilityAbort = undefined
        })
    return availabilityCheck
}

async function recoverChatAvailability(status?: number, body?: Parameters<typeof chatAvailabilityError>[1]) {
    const availability = chatAvailabilityError(status, body)
    if (!availability) return false
    if (availability === "disabled") enterOffline()
    await refreshChatAvailability(false)
    return availability === "disabled" || phase.value === "offline"
}

function recoverFetchError(err: any) {
    return recoverChatAvailability(err?.statusCode || err?.response?.status, err?.data)
}

let pollTimer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
    window.addEventListener("keydown", onKeydown)
    window.addEventListener("resize", onResize, {passive: true})
    // In an iframe the embed script sizes the panel from the host page's viewport.
    if (window.parent === window) {
        viewport = window.visualViewport
        if (viewport) {
            fitViewport()
            viewport.addEventListener("resize", scheduleViewportFit)
            viewport.addEventListener("scroll", scheduleViewportFit)
            window.addEventListener("scroll", scheduleViewportFit, {passive: true})
        }
    }
    if (preview) {
        window.addEventListener("message", onMessage)
        stored.value = {sessionId: "preview", token: "", name: "Alex"}
        messages.value = [
            {_id: "p1", role: "user", content: "Hi! Do you offer a free trial?"},
            {
                _id: "p2",
                role: "assistant",
                content: "Yes! Every plan starts with a **14-day free trial**, no credit card required.\n\n- Full access to all features\n- Cancel anytime from your [account settings](#)",
                sources: [
                    {title: "Pricing", url: "https://example.com/pricing", kind: "docs"},
                    {title: "Getting started", url: "https://example.com/docs", kind: "docs"},
                    {title: "src/billing/trial.ts", url: "https://example.com/code", kind: "code"}
                ]
            },
            {_id: "p3", role: "agent", content: "Hi Alex, Sam from the team here. Happy to help you set things up!"}
        ]
        phase.value = "chat"
        if (window.parent !== window) window.parent.postMessage({type: "ragpulse:ready"}, adminOrigin)
        return
    }
    if (embed) window.addEventListener("message", onEmbedMessage)
    watch([$chatResume, streaming], reopenFromLink)
    if (phase.value !== "offline") startChat()
    pollTimer = setInterval(() => {
        if (document.visibilityState !== "visible") return
        if (phase.value === "offline" && panelOpen.value) refreshChatAvailability()
        else if (phase.value === "chat") loadSession(true)
    }, POLL_MS)
    window.addEventListener("focus", onVisible)
    document.addEventListener("visibilitychange", onVisible)
})

onBeforeUnmount(() => {
    availabilityAbort?.abort()
    clearInterval(pollTimer)
    clearTimeout(bannerTimer)
    window.removeEventListener("keydown", onKeydown)
    window.removeEventListener("resize", onResize)
    viewport?.removeEventListener("resize", scheduleViewportFit)
    viewport?.removeEventListener("scroll", scheduleViewportFit)
    window.removeEventListener("scroll", scheduleViewportFit)
    if (viewportFrame !== undefined) window.cancelAnimationFrame(viewportFrame)
    window.removeEventListener("message", onMessage)
    window.removeEventListener("message", onEmbedMessage)
    window.removeEventListener("focus", onVisible)
    document.removeEventListener("visibilitychange", onVisible)
})
</script>

<template>
    <div class="rp" :class="[`rp-${theme.mode}`, {'rp-embed': embed}]" :style="[vars, viewportStyle]" @dragover="onFileDragover" @drop="onFileDrop">
        <header class="rp-head">
            <div class="rp-avatar" :class="{'rp-avatar-icon': botIcon}" aria-hidden="true">
                <img v-if="botIcon" :src="botIcon" alt="" />
                <template v-else>{{ botInitial }}</template>
            </div>
            <div class="rp-id">
                <p class="rp-name">{{ headerName }}</p>
                <p class="rp-sub"><span v-if="phase !== 'offline'" class="rp-pulse" aria-hidden="true" />{{ phase === "offline" ? "offline" : humanHandling ? "human" : "agent" }}</p>
            </div>
            <button v-if="phase === 'chat' && !preview" class="rp-icon" type="button" title="New conversation" aria-label="New conversation" :disabled="streaming" @click="askNewConversation">
                <RotateCcw :size="17" />
            </button>
            <button v-if="embed" class="rp-icon" type="button" title="Close" aria-label="Close chat" @click="closeEmbed">
                <X :size="19" />
            </button>
        </header>

        <main ref="scroller" class="rp-scroll" aria-live="polite" @scroll.passive="onScroll">
            <div class="rp-col">
                <ChatBubble :message="welcome" :bot-initial="botInitial" :bot-icon="botIcon">
                    <template v-if="offlineSupportEmail" #content>
                        <p class="rp-offline-notice">
                            {{ welcome.content }} You can email us at <a :href="`mailto:${encodeURIComponent(offlineSupportEmail).replace('%40', '@')}`">{{ offlineSupportEmail }}</a>.
                        </p>
                    </template>
                </ChatBubble>
                <template v-for="(m, i) in phase === 'offline' ? [] : messages" :key="m._id">
                    <ChatBubble :message="m" :bot-initial="botInitial" :bot-icon="botIcon" :grouped="i > 0 ? messages[i - 1]!.role === m.role && m.role !== 'user' : m.role === 'assistant'" @preview="previewFile = $event">
                        <ChatEmailCard
                            v-if="escalation && escalation.messageId === m._id && !preview && !ended && (escalation.doneEmail || !session?.visitorEmail || !session?.visitorName)"
                            :pending="emailPending"
                            :error="emailError"
                            :done-email="escalation.doneEmail"
                            :has-support="config?.hasSupport"
                            :initial-name="session?.visitorName || stored?.name"
                            :initial-email="session?.visitorEmail || stored?.email"
                            @submit="sendDetails"
                        />
                    </ChatBubble>
                </template>

                <div v-if="phase === 'loading'" class="rp-loading" aria-label="Loading conversation"><span /><span /></div>
                <ChatLimitCard
                    v-if="limit && showLimit && phase === 'chat' && !ended"
                    class="rp-in"
                    :message="limit.message"
                    :sent="limit.sent"
                    :pending="limitPending"
                    :error="limitError"
                    :initial-name="session?.visitorName || stored?.name"
                    :initial-email="session?.visitorEmail || stored?.email"
                    :initial-question="limit.question"
                    @submit="sendToTeam"
                />
                <div v-if="ended && phase === 'chat'" class="rp-ended rp-in">
                    <p>{{ endedText }}</p>
                    <button class="c-btn" type="button" @click="newConversation"><MessageSquarePlus :size="16" /> Start new conversation</button>
                </div>
            </div>
        </main>

        <footer class="rp-foot">
            <div class="rp-col">
                <p v-if="banner" class="rp-banner" role="alert">{{ banner }}</p>
                <p v-if="uploadError" class="rp-banner" role="alert">{{ uploadError }}</p>
                <p class="sr-only" aria-live="polite">{{ uploadNote }}</p>
                <ChatComposer
                    v-if="phase === 'chat' && !showLimit && !ended"
                    ref="composer"
                    v-model="draft"
                    :placeholder="theme.placeholder"
                    :busy="streaming"
                    :max="MAX_CHARS"
                    :hint="composerHint"
                    :can-attach="canAttach"
                    :accept="acceptTypes"
                    :chips="chips"
                    @send="send"
                    @attach="addFiles"
                    @remove-chip="removeChip"
                />
                <p v-if="theme.showPoweredBy" class="rp-powered">Powered by <a href="https://ragpulse.dev" target="_blank" rel="noopener">RAGPulse</a></p>
            </div>
        </footer>

        <dialog ref="confirmDialog" class="rp-confirm" aria-labelledby="rp-confirm-title" aria-describedby="rp-confirm-text" @click.self="confirmDialog?.close()">
            <div class="rp-confirm-body">
                <p id="rp-confirm-title" class="c-card-title">Start over?</p>
                <p id="rp-confirm-text" class="c-card-text">This clears the current conversation.</p>
                <div class="c-row">
                    <button class="c-btn rp-btn-ghost" type="button" autofocus @click="confirmDialog?.close()">Cancel</button>
                    <button class="c-btn" type="button" @click="confirmNewConversation">Start over</button>
                </div>
            </div>
        </dialog>

        <FilePreview
            v-if="previewFile && stored"
            :key="previewFile.uploadId"
            :name="previewFile.name"
            :size="previewFile.size"
            :url="`${api}/sessions/${stored.sessionId}/uploads/${previewFile.uploadId}`"
            :headers="{'x-session-token': stored.token}"
            @close="previewFile = null"
        />
    </div>
</template>

<style>
/* Shared form styles for the chat cards (scoped to the chat root) */
.rp .c-card {
    background: var(--c-surface);
    border: 1px solid var(--c-border);
    border-radius: var(--c-r-card);
    padding: 18px;
    box-shadow: var(--c-shadow);
    backdrop-filter: var(--c-blur, none);
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin-top: 16px;
    margin-left: 38px;
}
.rp .c-card.compact {
    margin: 2px 0 0;
    padding: 12px;
    border-radius: max(0px, calc(var(--c-r-card) - 4px));
    gap: 8px;
}
.rp .c-card-title {
    font-weight: 650;
    font-size: 15px;
    margin: 0;
}
.rp .c-card-text {
    color: var(--c-muted);
    font-size: 13px;
    margin: 2px 0 0;
    display: flex;
    align-items: center;
    gap: 6px;
}
.rp .c-field {
    display: flex;
    flex-direction: column;
    gap: 5px;
}
.rp .c-label {
    font-size: 12.5px;
    font-weight: 550;
    color: var(--c-text);
}
.rp .c-opt {
    font-weight: 400;
    color: var(--c-dim);
}
.rp .c-input {
    width: 100%;
    background: var(--c-bg);
    color: var(--c-text);
    border: 1px solid var(--c-border);
    border-radius: var(--c-r-field);
    padding: 10px 12px;
    font-size: 14.5px;
    outline: none;
    transition:
        border-color 0.15s,
        box-shadow 0.15s;
    min-width: 0;
}
.rp textarea.c-input {
    resize: vertical;
    min-height: 76px;
    line-height: 1.5;
}
.rp .c-input::placeholder {
    color: var(--c-dim);
}
.rp .c-input:focus {
    border-color: var(--c-highlight);
    box-shadow: var(--c-ring);
}
.rp .c-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    height: 42px;
    padding: 0 16px;
    border: 0;
    border-radius: var(--c-r-btn);
    background: var(--c-accent);
    color: var(--c-accent-ink);
    font-weight: 600;
    font-size: 14px;
    transition:
        transform 0.12s var(--ease),
        opacity 0.15s;
}
.rp .c-btn.sm {
    height: 40px;
    padding: 0 14px;
    flex-shrink: 0;
}
.rp .c-btn:hover:not(:disabled) {
    transform: translateY(-1px);
}
.rp .c-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
}
.rp .c-row {
    display: flex;
    gap: 8px;
}
.rp .c-form,
.rp .c-inline {
    display: flex;
    flex-direction: column;
    gap: 8px;
}
.rp .c-error {
    color: #f87171;
    font-size: 12.5px;
    margin: 0;
}
.rp .c-done {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    font-size: 13.5px;
    color: var(--c-text);
}
.rp .c-done svg {
    color: var(--c-highlight);
    flex-shrink: 0;
}
.rp .c-spin {
    width: 16px;
    height: 16px;
    border-radius: 50%;
    border: 2px solid currentColor;
    border-right-color: transparent;
    animation: rp-spin 0.7s linear infinite;
}
@keyframes rp-spin {
    to {
        transform: rotate(360deg);
    }
}
.rp-offline-notice {
    margin: 0;
    line-height: 1.6;
    overflow-wrap: anywhere;
}
.rp-offline-notice a {
    color: inherit;
    text-decoration: underline;
}
/* Keeps an open sources overlay above the following messages */
.rp .msg:has(.src-pop) {
    position: relative;
    z-index: 3;
}
.rp :focus-visible {
    outline: none;
    box-shadow: var(--c-ring);
}
.rp ::selection {
    background: var(--c-highlight-soft);
    color: inherit;
}
</style>

<style scoped>
.rp {
    position: fixed;
    inset: var(--viewport-top, 0px) 0 auto;
    height: var(--viewport-height, 100%);
    container-type: size;
    display: flex;
    flex-direction: column;
    background-color: var(--c-bg);
    background-image: var(--c-backdrop, none);
    color: var(--c-text);
    font-family: var(--font-sans);
    font-size: 14.5px;
    -webkit-font-smoothing: antialiased;
    overflow: hidden;
}
.rp-light {
    color-scheme: light;
}
.rp-dark {
    color-scheme: dark;
}

.rp-head {
    position: relative;
    display: flex;
    align-items: center;
    gap: 12px;
    flex-shrink: 0;
    padding: calc(12px + env(safe-area-inset-top)) max(16px, env(safe-area-inset-right), calc((100% - 760px) / 2)) 12px max(16px, env(safe-area-inset-left), calc((100% - 760px) / 2));
    background: var(--c-surface);
    border-bottom: 1px solid var(--c-border);
    backdrop-filter: var(--c-blur, none);
}
.rp-head::before {
    content: "";
    position: absolute;
    inset: 0 0 auto;
    height: 3px;
    background: linear-gradient(90deg, var(--c-accent), var(--c-accent2));
}
.rp-avatar {
    width: 40px;
    height: 40px;
    border-radius: var(--c-r-avatar, var(--c-r-icon));
    flex-shrink: 0;
    display: grid;
    place-items: center;
    font-weight: 700;
    font-size: 17px;
    background: linear-gradient(135deg, var(--c-accent), var(--c-accent2));
    color: var(--c-accent-ink);
    box-shadow: 0 6px 18px -6px var(--c-accent);
}
.rp-avatar-icon {
    background: #fff;
    padding: 5px;
    box-shadow: inset 0 0 0 1px var(--c-border);
}
.rp-avatar img {
    width: 100%;
    height: 100%;
    object-fit: contain;
}
.rp-id {
    flex: 1;
    min-width: 0;
}
.rp-name {
    margin: 0;
    font-weight: 650;
    font-size: 15.5px;
    letter-spacing: -0.01em;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.rp-sub {
    margin: 2px 0 0;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    color: var(--c-muted);
    min-width: 0;
}
.rp-pulse {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #34d399;
    flex-shrink: 0;
    position: relative;
}
.rp-pulse::after {
    content: "";
    position: absolute;
    inset: -3px;
    border-radius: 50%;
    border: 2px solid #34d399;
    opacity: 0;
    animation: rp-ping 2.2s var(--ease) infinite;
}
@keyframes rp-ping {
    0% {
        transform: scale(0.6);
        opacity: 0.7;
    }
    80%,
    100% {
        transform: scale(1.6);
        opacity: 0;
    }
}
.rp-icon {
    width: 36px;
    height: 36px;
    border-radius: var(--c-r-icon-btn, var(--c-r-icon));
    border: 0;
    background: transparent;
    color: var(--c-muted);
    display: grid;
    place-items: center;
    flex-shrink: 0;
    transition:
        background 0.15s,
        color 0.15s;
}
.rp-icon:hover:not(:disabled) {
    background: var(--c-surface-2);
    color: var(--c-text);
}
.rp-icon:disabled {
    opacity: 0.4;
    cursor: not-allowed;
}

.rp-scroll {
    flex: 1;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 20px max(16px, env(safe-area-inset-right)) 12px max(16px, env(safe-area-inset-left));
    scrollbar-width: thin;
    scrollbar-color: var(--c-surface-2) transparent;
}
.rp-col {
    max-width: 720px;
    margin: 0 auto;
    width: 100%;
}
.rp-in {
    animation: rp-rise 0.35s var(--ease) both;
}
@keyframes rp-rise {
    from {
        opacity: 0;
        transform: translateY(8px);
    }
}

.rp-loading {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 16px 0 0 38px;
}
.rp-loading span {
    height: 40px;
    border-radius: var(--c-r-loading, var(--c-r-bubble));
    background: var(--c-surface);
    animation: rp-fade 1.2s ease-in-out infinite alternate;
}
.rp-loading span:nth-child(1) {
    width: 55%;
    margin-left: auto;
}
.rp-loading span:nth-child(2) {
    width: 70%;
}
@keyframes rp-fade {
    to {
        opacity: 0.4;
    }
}

.rp-foot {
    flex-shrink: 0;
    padding: 8px max(12px, env(safe-area-inset-right)) calc(8px + env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left));
}
.rp-banner {
    margin: 0 0 8px;
    padding: 8px 12px;
    border-radius: var(--c-r-field);
    font-size: 13px;
    background: rgb(248 113 113 / 0.12);
    color: #f87171;
}
.rp-ended {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    margin-top: 22px;
    padding-top: 18px;
    border-top: 1px dashed var(--c-border);
    text-align: center;
}
.rp-ended p {
    margin: 0;
    font-size: 13px;
    color: var(--c-muted);
}

.rp-confirm {
    width: min(340px, calc(100% - 32px));
    padding: 0;
    border: 1px solid var(--c-border);
    border-radius: var(--c-r-card);
    background: var(--c-surface);
    backdrop-filter: var(--c-blur, none);
    color: var(--c-text);
    box-shadow: 0 18px 48px -12px rgb(0 0 0 / 0.45);
}
.rp-confirm::backdrop {
    background: rgb(0 0 0 / 0.45);
}
.rp-confirm[open] {
    animation: rp-rise 0.2s var(--ease) both;
}
.rp-confirm-body {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 18px;
}
.rp-confirm .c-row {
    margin-top: 12px;
}
.rp-confirm .c-btn {
    flex: 1;
}
.rp .rp-btn-ghost {
    background: var(--c-surface-2);
    color: var(--c-text);
}

.rp-powered {
    margin: 8px 0 0;
    text-align: center;
    font-size: 11px;
    color: var(--c-dim);
    letter-spacing: 0.01em;
}
.rp-powered a {
    color: var(--c-muted);
    font-weight: 600;
}
.rp-powered a:hover {
    color: var(--c-text);
}

@container (max-height: 240px) {
    .rp-head,
    .rp-scroll,
    .rp-foot {
        padding-block: 4px;
    }
    .rp-powered {
        display: none;
    }
}

@media (prefers-reduced-motion: reduce) {
    .rp-pulse::after,
    .rp-in,
    .rp-confirm[open],
    .rp-loading span {
        animation: none;
    }
    .rp-scroll {
        scroll-behavior: auto;
    }
}

.rp .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
}
</style>
