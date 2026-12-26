import type {ChatMessage, ChatSession, Project} from "#shared/types"
import {CHAT_LANGUAGE_CODES, type ChatLanguageCode, isValidLanguageCode, languageName} from "../../shared/utils/languages"
import logger from "./logger"

const TRANSLATE_TIMEOUT_MS = 30_000
const DETECT_TIMEOUT_MS = 15_000
/** Smallest output budget; longer texts get one token per character */
const TRANSLATE_MIN_TOKENS = 2000
export const DEFAULT_LANGUAGE: ChatLanguageCode = "en"
/** Maximum number of visitor messages inspected when auto-detecting the conversation language */
export const MAX_LANGUAGE_DETECT_ATTEMPTS = 2

export type AutoTranslateProject = Pick<Project, "_id" | "model" | "autoTranslate" | "defaultLanguage">

/** Target language for reverse-translating human/system messages back to the visitor when auto-translation is active for the session. */
export function sessionVisitorTargetLanguage(session?: Pick<ChatSession, "visitorLanguage" | "adminLanguage"> | null): string | undefined {
    if (!session?.adminLanguage || !session.visitorLanguage || session.visitorLanguage === session.adminLanguage) return undefined
    return session.visitorLanguage
}

/** Target language for showing team and bot replies to the admins, like the visitor and AI messages. None when the chat is already in that language. */
export function sessionAdminTargetLanguage(session?: Pick<ChatSession, "visitorLanguage" | "adminLanguage"> | null): string | undefined {
    return session?.adminLanguage && session.adminLanguage !== session.visitorLanguage ? session.adminLanguage : undefined
}

/** Target language for the built-in (English) system notices: the visitor's language, even when it is also the admin default. */
export function noticeTargetLanguage(session: Pick<ChatSession, "visitorLanguage">): string | undefined {
    return session.visitorLanguage === "en" ? undefined : session.visitorLanguage
}

/** Resolves effective auto-translation enabled flag and default language for a project (project overrides Global Settings). */
export async function resolveAutoTranslate(project: Pick<Project, "autoTranslate" | "defaultLanguage">): Promise<{enabled: boolean; defaultLanguage: ChatLanguageCode}> {
    const app = await getAppSettings()
    const enabled = project.autoTranslate !== undefined ? project.autoTranslate : !!app.autoTranslate
    const defaultLanguage: ChatLanguageCode = isValidLanguageCode(project.defaultLanguage) ? project.defaultLanguage : isValidLanguageCode(app.defaultLanguage) ? app.defaultLanguage : DEFAULT_LANGUAGE
    return {enabled, defaultLanguage}
}

/** Parses an ISO 639-1 language code from a short model reply (returns null when unknown or unsupported). */
export function parseDetectedLanguage(raw: string): ChatLanguageCode | null {
    const cleaned = raw
        .trim()
        .toLowerCase()
        .replace(/^["'`\s]+|["'`.\s]+$/g, "")
    if (!cleaned || cleaned === "unknown" || cleaned === "none" || cleaned === "und") return null
    const token = cleaned.split(/[\s,:;(/\-_]+/)[0] || ""
    return isValidLanguageCode(token) ? token : null
}

/**
 * Identifies the language of a visitor message using the configured decision model, retried with the
 * translation / project model when it fails (it may not exist on the configured providers).
 * Returns a supported ISO 639-1 language code, or null when the text is too short/ambiguous or detection fails.
 */
export async function detectLanguage(params: {text: string; project: Pick<Project, "_id" | "model">; sessionId?: string}): Promise<ChatLanguageCode | null> {
    const trimmed = params.text.trim()
    if (!trimmed) return null
    try {
        if (!(await hasAiProvider())) return null
        const app = await getAppSettings()
        const chatModel = app.translationModel || params.project.model || app.defaultModel
        const model = app.decisionModel || chatModel
        if (!model) return null
        const detect = (id: string) =>
            chatCompletion({
                model: id,
                temperature: 0,
                // The answer is tiny, but reasoning models spend their hidden thinking from the same budget
                maxTokens: TRANSLATE_MIN_TOKENS,
                noReasoning: true,
                signal: AbortSignal.timeout(DETECT_TIMEOUT_MS),
                session: params.sessionId,
                projectId: params.project._id,
                log: {action: "Chat.detectLanguage", context: [params.sessionId ? `Session ${params.sessionId}` : `Project ${params.project._id}`]},
                messages: [
                    {
                        role: "system",
                        content: `Identify the language of the user's message.
Reply with ONLY one two-letter ISO 639-1 code from this list: ${CHAT_LANGUAGE_CODES.join(", ")}.
If the message is too short, numeric, ambiguous, or not in a recognizable language, reply with ONLY: unknown.`
                    },
                    {role: "user", content: trimmed.slice(0, 1000)}
                ]
            })
        const res = await detect(model).catch((err) => (!chatModel || model === chatModel ? Promise.reject(err) : detect(chatModel)))
        return parseDetectedLanguage(res.content)
    } catch (err) {
        logger.warn("Chat.detectLanguage", `Language detection failed for ${params.sessionId || params.project._id}`, err)
        return null
    }
}

/**
 * Translates `text` into `targetLanguage` using the configured translation model (falling back to the project's
 * chat model or the global default model). Returns null when translation is skipped, unnecessary (already in
 * the target language), or fails so callers can safely fall back to the original text.
 */
export async function translateText(params: {text: string; targetLanguage: string; project: Pick<Project, "_id" | "model">; sessionId?: string}): Promise<string | null> {
    const trimmed = params.text.trim()
    if (!trimmed || !isValidLanguageCode(params.targetLanguage)) return null
    const targetName = languageName(params.targetLanguage)
    // The provider and settings lookups read the database: their failures fall back to the original text too
    try {
        if (!(await hasAiProvider())) return null
        const app = await getAppSettings()
        const model = app.translationModel || params.project.model || app.defaultModel
        if (!model) return null
        const res = await chatCompletion({
            model,
            temperature: 0.1,
            maxTokens: Math.max(TRANSLATE_MIN_TOKENS, trimmed.length),
            noReasoning: true,
            signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS),
            session: params.sessionId,
            projectId: params.project._id,
            log: {action: "Chat.translate", context: [params.sessionId ? `Session ${params.sessionId}` : `Project ${params.project._id}`, `Lang ${params.targetLanguage}`]},
            messages: [
                {
                    role: "system",
                    content: `You are a translator. Translate the user's message into ${targetName} (${params.targetLanguage}).
Rules:
- Preserve Markdown formatting, links, code blocks, URLs, product names and tone.
- If the message is already written in ${targetName}, output it unchanged.
- Output ONLY the translated text with no quotes, preamble or explanation.`
                },
                {role: "user", content: trimmed}
            ]
        })
        // A cut-off translation would hide the end of the message: show the original instead
        if (res.truncated) {
            logger.warn("Chat.translate", `Translation to ${params.targetLanguage} was cut off for ${params.sessionId || params.project._id}`)
            return null
        }
        const translated = res.content.trim()
        if (!translated || translated === trimmed) return null
        return translated
    } catch (err) {
        logger.warn("Chat.translate", `Translation to ${params.targetLanguage} failed for ${params.sessionId || params.project._id}`, err)
        return null
    }
}

/**
 * Translates an incoming message when auto-translation is enabled for the project (directly or globally) and a target
 * language is active for the recipient. Returns a `translations` map ready to store on `ChatMessage`, or undefined when skipped.
 */
export async function translateMessageForTarget(params: {project: AutoTranslateProject; sessionId: string; targetLanguage?: string; content: string}): Promise<Record<string, string> | undefined> {
    if (!params.targetLanguage || !isValidLanguageCode(params.targetLanguage)) return undefined
    const {enabled} = await resolveAutoTranslate(params.project)
    if (!enabled) return undefined
    const translated = await translateText({text: params.content, targetLanguage: params.targetLanguage, project: params.project, sessionId: params.sessionId})
    return translated ? {[params.targetLanguage]: translated} : undefined
}

/**
 * Translates a persisted message in the background and saves the translation on its document (without `messageId` it is only returned).
 * Resolves to the translation, or undefined when skipped or failed. Never rejects.
 */
export async function translateMessageInBackground(params: {project: AutoTranslateProject; sessionId: string; messageId?: string; targetLanguage?: string; content: string}): Promise<string | undefined> {
    const lang = params.targetLanguage
    if (!lang || !isValidLanguageCode(lang)) return undefined
    try {
        const {enabled} = await resolveAutoTranslate(params.project)
        if (!enabled) return undefined
        const translated = await translateText({text: params.content, targetLanguage: lang, project: params.project, sessionId: params.sessionId})
        if (!translated) return undefined
        if (params.messageId) {
            const {messages} = await useCollections()
            await messages.updateOne({_id: params.messageId}, {$set: {[`translations.${lang}`]: translated}})
        }
        return translated
    } catch (err) {
        logger.warn("Chat.translate", `Failed to store translation for ${params.messageId ? `message ${params.messageId}` : `session ${params.sessionId}`}`, err)
        return undefined
    }
}

/**
 * Translates a team or bot reply in the background. It can be written in either language of the chat: the visitor's version is for a reply
 * in the admins' language, the admins' version (returned like in `translateMessageInBackground`) for one in the visitor's. Never rejects.
 */
export function translateReplyInBackground(params: {project: AutoTranslateProject; session: Pick<ChatSession, "_id" | "visitorLanguage" | "adminLanguage">; messageId: string; content: string}): Promise<string | undefined> {
    const {project, session, messageId, content} = params
    const message = {project, sessionId: session._id, messageId, content}
    void translateMessageInBackground({...message, targetLanguage: sessionVisitorTargetLanguage(session)})
    return translateMessageInBackground({...message, targetLanguage: sessionAdminTargetLanguage(session)})
}

/**
 * Automatically detects the visitor's language on their 1st message (and 2nd if the 1st was indeterminate).
 * When the detected language differs from the effective default language, activates auto-translation on the
 * session (`visitorLanguage` + `adminLanguage`), translates the current message, and retro-translates any
 * earlier user/assistant messages in the conversation that do not yet have a saved translation.
 */
export async function detectAndActivateSessionLanguage(params: {
    project: AutoTranslateProject
    session: Pick<ChatSession, "_id" | "visitorLanguage" | "adminLanguage" | "languageDetectAttempts">
    userMessage: Pick<ChatMessage, "_id" | "content">
}): Promise<{visitorLanguage?: string; adminLanguage?: string}> {
    const {project, session, userMessage} = params
    const {enabled, defaultLanguage} = await resolveAutoTranslate(project)
    if (!enabled) return {visitorLanguage: session.visitorLanguage, adminLanguage: session.adminLanguage}

    const attempts = session.languageDetectAttempts ?? 0
    if (session.visitorLanguage || attempts >= MAX_LANGUAGE_DETECT_ATTEMPTS) {
        if (session.adminLanguage) {
            translateMessageInBackground({project, sessionId: session._id, messageId: userMessage._id, targetLanguage: session.adminLanguage, content: userMessage.content})
        }
        return {visitorLanguage: session.visitorLanguage, adminLanguage: session.adminLanguage}
    }

    const {sessions, messages} = await useCollections()
    await sessions.updateOne({_id: session._id}, {$inc: {languageDetectAttempts: 1}})
    session.languageDetectAttempts = attempts + 1

    const detected = await detectLanguage({text: userMessage.content, project, sessionId: session._id})
    if (!detected) {
        if (session.adminLanguage) {
            translateMessageInBackground({project, sessionId: session._id, messageId: userMessage._id, targetLanguage: session.adminLanguage, content: userMessage.content})
        }
        return {visitorLanguage: session.visitorLanguage, adminLanguage: session.adminLanguage}
    }

    const $set: Partial<ChatSession> = {visitorLanguage: detected}
    session.visitorLanguage = detected
    if (detected !== defaultLanguage && !session.adminLanguage) {
        $set.adminLanguage = defaultLanguage
        session.adminLanguage = defaultLanguage
    }
    await sessions.updateOne({_id: session._id, visitorLanguage: {$exists: false}}, {$set})

    if (session.adminLanguage) {
        const targetLanguage = session.adminLanguage
        translateMessageInBackground({project, sessionId: session._id, messageId: userMessage._id, targetLanguage, content: userMessage.content})
        // When identified on the 2nd message, retro-translate earlier user/assistant messages so the whole thread is translated for admins
        if (attempts > 0) {
            const prior = await messages
                .find(
                    {
                        sessionId: session._id,
                        _id: {$ne: userMessage._id},
                        role: {$in: ["user", "assistant"]},
                        [`translations.${targetLanguage}`]: {$exists: false}
                    },
                    {projection: {_id: 1, content: 1}}
                )
                .toArray()
            for (const m of prior) {
                translateMessageInBackground({project, sessionId: session._id, messageId: m._id, targetLanguage, content: m.content})
            }
        }
    }

    return {visitorLanguage: session.visitorLanguage, adminLanguage: session.adminLanguage}
}
