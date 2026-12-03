import type {Project} from "#shared/types"
import {isValidLanguageCode, languageName} from "../../shared/utils/languages"
import logger from "./logger"

const TRANSLATE_TIMEOUT_MS = 30_000
/** Smallest output budget; longer texts get one token per character */
const TRANSLATE_MIN_TOKENS = 2000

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
 * Translates an incoming message when auto-translation is enabled on the project and a target language is active
 * for the recipient. Returns a `translations` map ready to store on `ChatMessage`, or undefined when skipped.
 */
export async function translateMessageForTarget(params: {project: Pick<Project, "_id" | "model" | "autoTranslate">; sessionId: string; targetLanguage?: string; content: string}): Promise<Record<string, string> | undefined> {
    if (!params.project.autoTranslate || !params.targetLanguage || !isValidLanguageCode(params.targetLanguage)) return undefined
    const translated = await translateText({text: params.content, targetLanguage: params.targetLanguage, project: params.project, sessionId: params.sessionId})
    return translated ? {[params.targetLanguage]: translated} : undefined
}

/** Translates a persisted message in the background and saves the translation on its document. Never throws. */
export function translateMessageInBackground(params: {project: Pick<Project, "_id" | "model" | "autoTranslate">; sessionId: string; messageId: string; targetLanguage?: string; content: string}): void {
    const lang = params.targetLanguage
    if (!params.project.autoTranslate || !lang || !isValidLanguageCode(lang)) return
    void translateText({text: params.content, targetLanguage: lang, project: params.project, sessionId: params.sessionId})
        .then(async (translated) => {
            if (!translated) return
            const {messages} = await useCollections()
            await messages.updateOne({_id: params.messageId}, {$set: {[`translations.${lang}`]: translated}})
        })
        .catch((err) => logger.warn("Chat.translate", `Failed to store translation for message ${params.messageId}`, err))
}
