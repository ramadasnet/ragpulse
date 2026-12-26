// Self-learning knowledge: when a chat session is flagged as finished, conversations that had
// human (support agent) replies are summarized into a sanitized FAQ entry of the project, so the
// assistant can answer the same question next time. Personal and sensitive data is stripped both
// by prompt instructions and by the deterministic scrubber below.

import type {ChatMessage, ChatSession, Faq, Project} from "#shared/types"
import {faqTextToMarkdown} from "./faq-index"
import logger from "./logger"
import type {ReplyAuthor} from "./questions"

const TRANSCRIPT_CHARS = 24_000
const TRANSCRIPT_MESSAGES = 120
const ANSWER_MAX_CHARS = 8_000

const LEARN_PROMPT = `You turn finished support chat transcripts into a reusable FAQ entry for a knowledge base that an AI assistant uses to answer future visitors.

Reply with strict JSON only, no markdown fences, exactly one of:
{"question": "...", "answer": "..."}
or, when the conversation taught nothing reusable for other visitors (small talk, personal account issues, missing or "I don't know" answers):
{"skip": "one short reason"}

Rules:
- Only SUPPORT AGENT messages carry new knowledge; the AI assistant already knew its answers. Visitor messages provide the question context.
- The question is generic, phrased the way any visitor would ask it: no "I", "my", names or order references.
- The answer keeps only durable, reusable facts from the support agent's replies (policies, steps, links, explanations), in the conversation's language, Markdown allowed.
- Remove ALL personal and sensitive data: names, emails, phone numbers, addresses, order/account/ticket numbers, IPs, passwords and tokens. Refer to people only by role ("the visitor", "the support agent"). Details that only apply to this one visitor are left out.
- One entry only: when several topics came up, pick the most valuable one.`

export interface SessionLearnResult {
    faq?: Faq
    /** Human-readable reason nothing was learned */
    skipped?: string
    /** Set when the FAQ was saved but embedding/indexing failed */
    indexError?: string
}

/**
 * Deterministic PII scrubber for text learned from a conversation. Removes the visitor's name
 * and email verbatim, every other email address (the project's public support email is kept),
 * card/order-like digit runs, phone numbers and token-like strings.
 */
export function sanitizeFaqText(text: string, session: {visitorName?: string; visitorEmail?: string}, keepEmail?: string): string {
    let out = text
    for (const verbatim of [session.visitorName, session.visitorEmail]) {
        const needle = verbatim?.trim()
        if (needle) out = out.split(needle).join("the visitor")
    }
    const keep = keepEmail?.trim().toLowerCase()
    return out
        .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, (m) => (m.toLowerCase() === keep ? m : ""))
        .replace(/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}\b/g, "")
        .replace(/\b(?:sk|pk|rk)_(?:live|test)_[\w]{8,}/gi, "")
        .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[\w]{20,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|sk-[A-Za-z0-9_-]{20,})/g, "")
        .replace(/\+\d[\d ()./-]{5,}\d/g, "")
        .replace(/\(\d{3}\)[ .-]?\d{3}[ .-]?\d{4}\b/g, "")
        .replace(/\b\d{3}[ .-]?\d{3}[ .-]?\d{4}\b/g, "")
        .replace(/\b\d[\d -]{9,}\d\b/g, "")
        .replace(/[ \t]{2,}/g, " ")
        .trim()
}

/**
 * Prepares text for the FAQ: HTML is converted to Markdown first, so entity-encoded or tag-split personal data
 * is visible to the scrubber, and the length limit applies to what is stored.
 */
export function cleanFaqText(text: string, session: {visitorName?: string; visitorEmail?: string}, keepEmail: string | undefined, maxChars: number): string {
    return sanitizeFaqText(faqTextToMarkdown(text), session, keepEmail).slice(0, maxChars)
}

/** Parses the model's JSON reply: `{question, answer}` to learn, `{skip: reason}` to skip. */
export function parseLearnedFaq(content: string): {question?: string; answer?: string; skip?: string} | null {
    const match = content.match(/\{[\s\S]*\}/)
    if (!match) return null
    try {
        return JSON.parse(match[0])
    } catch {
        return null
    }
}

function buildTranscript(messages: ChatMessage[]): string {
    const lines = messages
        .filter((m) => m.content?.trim())
        .slice(-TRANSCRIPT_MESSAGES)
        .map((m) => `${m.role === "user" ? "Visitor" : m.role === "agent" ? "Support agent" : "AI assistant"}: ${m.content.trim()}`)
    let out = ""
    for (const line of lines) {
        if (out.length + line.length > TRANSCRIPT_CHARS) break
        out += `${line}\n\n`
    }
    return out.trim()
}

/**
 * Messages a finished conversation can still learn from. Everything up to the last answered question is
 * left out: answered questions get their own FAQ entry, so learning them again would duplicate it.
 */
export function learnableMessages<T extends Pick<ChatMessage, "createdAt">>(list: T[], lastAnsweredAt?: Date | string): T[] {
    if (!lastAnsweredAt) return list
    const after = new Date(lastAnsweredAt).getTime()
    return list.filter((m) => new Date(m.createdAt).getTime() > after)
}

/**
 * Summarizes a finished conversation into a reusable FAQ entry when a human/agent contributed.
 * Creates the entry, or updates the FAQ learned from an earlier finish of the same session,
 * and (re)indexes it. Sessions without agent replies are skipped — they add no new knowledge.
 * Only replies after the last answered question are learned (see `learnableMessages`).
 */
export async function learnFaqFromSession(project: Project, session: ChatSession): Promise<SessionLearnResult> {
    const {messages, faqs, sessions, questions} = await useCollections()
    const [recent, lastAnswered] = await Promise.all([
        messages.find({sessionId: session._id}).sort({createdAt: -1}).limit(500).toArray(),
        // A deleted question still counts as answered, also while its deletion is not finished
        questions.findOne({sessionId: session._id, $or: [{status: "answered"}, {deletion: {$exists: true}, answeredAt: {$exists: true}}]}, {sort: {answeredAt: -1}, projection: {answeredAt: 1}})
    ])
    // Read after the questions: a deletion records the answer in the session before it removes the question, so one of the two reads finds it
    const current = await sessions.findOne({_id: session._id}, {projection: {deletedAnswerAt: 1}})
    const answeredAt = [lastAnswered?.answeredAt, session.deletedAnswerAt, current?.deletedAnswerAt]
        .filter((at) => !!at)
        .map((at) => new Date(at!))
        .sort((a, b) => b.getTime() - a.getTime())[0]
    const list = learnableMessages(recent.reverse(), answeredAt)
    if (!list.some((m) => m.role === "agent")) return {skipped: answeredAt ? "the answered questions of this conversation are already in the FAQ" : "no human replies in this conversation"}
    const text = buildTranscript(list)
    if (!text) return {skipped: "the conversation is empty"}

    const res = await chatCompletion({
        model: await projectModel(project),
        temperature: 0.2,
        maxTokens: 1200,
        signal: AbortSignal.timeout(60_000),
        projectId: project._id,
        log: {action: "Session.learn", context: [`Session ${session._id}`, `Project ${project._id}`]},
        messages: [
            {role: "system", content: LEARN_PROMPT},
            {role: "user", content: `Conversation with a visitor of "${project.title}":\n\n${text}`}
        ]
    })
    const parsed = parseLearnedFaq(res.content)
    const question = cleanFaqText(parsed?.question || "", session, project.supportEmail, 1000)
    const answer = cleanFaqText(parsed?.answer || "", session, project.supportEmail, ANSWER_MAX_CHARS)
    if (!question || !answer) return {skipped: parsed?.skip || "nothing reusable for other visitors"}

    const save = async (reuse: boolean): Promise<SessionLearnResult> => {
        const now = new Date()
        // Re-finishing a reopened session updates its previously learned FAQ instead of duplicating it,
        // unless an answered question took that entry over (read again, as the summary takes a while)
        const learnedFaqId = reuse && (await sessions.findOne({_id: session._id}, {projection: {learnedFaqId: 1}}))?.learnedFaqId
        const learned = learnedFaqId ? await faqs.findOne({_id: learnedFaqId, projectId: project._id}) : null
        const existing = learned && !(await questions.countDocuments({faqId: learned._id}, {limit: 1})) ? learned : null
        let faq: Faq
        if (existing) {
            faq = {...existing, question, answer, sessionId: session._id, updatedAt: now}
            await faqs.updateOne({_id: existing._id}, {$set: {question, answer, sessionId: session._id, updatedAt: now}})
        } else {
            faq = {_id: newId(), projectId: project._id, question, answer, sessionId: session._id, createdAt: now, updatedAt: now}
            await faqs.insertOne(faq)
            await sessions.updateOne({_id: session._id}, {$set: {learnedFaqId: faq._id}})
        }

        const result: SessionLearnResult = {faq}
        try {
            await indexFaq(faq)
        } catch (err: any) {
            result.indexError = String(err?.statusMessage || err?.message || err).slice(0, 300)
            logger.error("Session.learn", `Learned FAQ indexing failed for ${faq._id}`, err)
        }
        return result
    }
    // While an answered question is taking the previous entry over, this one gets its own
    const result = (await withLearnedFaqLock(session._id, () => save(true))) ?? (await save(false))
    logger.info("Session.learn", `Learned FAQ ${result.faq?._id} from session ${session._id} of ${project.title}`)
    return result
}

const LEARNED_LOCK_TTL_SECONDS = 30
const LEARNED_LOCK_WAIT_MS = 10_000

/**
 * Serializes writing and indexing the FAQ entry learned from a session (across servers): learning it again and an answered
 * question taking it over never overwrite each other, and what was stored last is what is indexed. Undefined when it stays busy.
 */
export async function withLearnedFaqLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T | undefined> {
    const name = `learned-faq:${sessionId}`
    const owner = newId()
    const deadline = Date.now() + LEARNED_LOCK_WAIT_MS
    while (!(await acquireLock(name, owner, LEARNED_LOCK_TTL_SECONDS))) {
        if (Date.now() >= deadline) return undefined
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 100))
    }
    // Indexing can outlast the lock when the embeddings are slow
    const renew = setInterval(() => void acquireLock(name, owner, LEARNED_LOCK_TTL_SECONDS).catch(() => {}), (LEARNED_LOCK_TTL_SECONDS / 3) * 1000)
    try {
        return await fn()
    } finally {
        clearInterval(renew)
        // An unreleased lock expires after its TTL
        await releaseLock(name, owner).catch(() => {})
    }
}

/** Learning runs per session: the next one of a session waits for it, and shutdown waits for all of them. */
const learnings = new Map<string, Promise<SessionLearnResult>>()

/**
 * Runs `learnFaqFromSession` after any learning of the same session still running, with the FAQ that one
 * learned, so finishing a conversation twice in a row updates one FAQ entry instead of creating two. Never throws.
 */
function learnInOrder(project: Project, session: ChatSession): Promise<SessionLearnResult> {
    const run = (learnings.get(session._id) ?? Promise.resolve())
        .then(async () => {
            const {sessions} = await useCollections()
            const current = await sessions.findOne({_id: session._id}, {projection: {learnedFaqId: 1}})
            return learnFaqFromSession(project, {...session, learnedFaqId: current?.learnedFaqId})
        })
        .catch((err: any): SessionLearnResult => {
            logger.error("Session.learn", `Learning from session ${session._id} failed`, err)
            return {skipped: "summarization failed"}
        })
    learnings.set(session._id, run)
    void run.finally(() => {
        if (learnings.get(session._id) === run) learnings.delete(session._id)
    })
    return run
}

/** Waits (up to `timeoutMs`) for FAQ learnings still running, so a graceful restart does not drop them. */
export async function waitForPendingLearning(timeoutMs = 10_000): Promise<void> {
    if (!learnings.size) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
    })
    try {
        await Promise.race([Promise.allSettled([...learnings.values()]), timeout])
    } finally {
        clearTimeout(timer)
    }
}

/**
 * Flags a conversation as finished, or reopens it (`finished: false`). Finishing gives the chat back to the
 * assistant (ends a human takeover) and triggers learning via `learnFaqFromSession`; its failures never block
 * the flag itself. With `learnInBackground` the AI call does not delay the response and `learned` is not returned.
 * New messages posted into a finished session reopen it automatically ($unset in the writers).
 */
export async function finishSession(params: {session: ChatSession; finished: boolean; author: ReplyAuthor; learnInBackground?: boolean}): Promise<{session: ChatSession; learned?: SessionLearnResult}> {
    const {sessions, projects} = await useCollections()
    const {session, finished, author} = params
    if (!finished) {
        await sessions.updateOne({_id: session._id}, {$unset: {finishedAt: "", finishedBy: ""}})
        logger.info("Session.finish", `Session ${session._id}`, `Reopened by ${author.name} (${author.via})`)
        const {finishedAt, finishedBy, ...rest} = session
        return {session: rest}
    }

    const now = new Date()
    const update: Pick<ChatSession, "finishedAt" | "finishedBy" | "emailFallbackAt"> = {finishedAt: session.finishedAt ?? now, finishedBy: author}
    // A team member took over: the questions open now must not get the "nobody picked up the chat" notice afterwards
    if (session.humanHandledAt) update.emailFallbackAt = now
    // A finished conversation is handed back to the assistant; its open questions stay open in the inbox until answered
    await sessions.updateOne({_id: session._id}, {$set: update, $unset: {humanHandledAt: "", humanHandledBy: ""}})
    logger.info("Session.finish", `Session ${session._id}`, `Finished by ${author.name} (${author.via})`, session.humanHandledAt ? "Takeover ended" : "")
    const {humanHandledAt, humanHandledBy, ...rest} = session
    const next: ChatSession = {...rest, ...update}

    const project = await projects.findOne({_id: session.projectId})
    if (!project || !(await hasAiProvider())) return {session: next, learned: {skipped: project ? "no AI provider configured" : "project not found"}}
    const learning = learnInOrder(project, next)
    if (params.learnInBackground) return {session: next}
    const learned = await learning
    if (learned.faq) next.learnedFaqId = learned.faq._id
    return {session: next, learned}
}
