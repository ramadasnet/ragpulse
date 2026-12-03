import {z} from "zod"
import {CHAT_LANGUAGE_CODES} from "#shared/utils/languages"

const schema = z.object({
    /** Target language code for incoming messages, or empty string to disable auto-translation */
    visitorLanguage: z.union([z.literal(""), z.enum(CHAT_LANGUAGE_CODES)])
})

// Updates per-session visitor settings (currently auto-translation language).
export default defineEventHandler(async (event) => {
    const project = await requireChatProject(event)
    enforceRateLimit(event, "chat-session-patch", 60, 600_000)
    const session = await requireChatSession(event, project)

    const parsed = schema.safeParse(await readLimitedJson(event, 1024))
    if (!parsed.success) throw createError({statusCode: 400, statusMessage: parsed.error.issues[0]?.message || "Invalid request"})
    const {visitorLanguage} = parsed.data

    if (visitorLanguage && !project.autoTranslate) {
        throw createError({statusCode: 400, statusMessage: "Auto-translation is not enabled for this project"})
    }

    const {sessions} = await useCollections()
    await sessions.updateOne({_id: session._id}, visitorLanguage ? {$set: {visitorLanguage}} : {$unset: {visitorLanguage: ""}})
    if (visitorLanguage) session.visitorLanguage = visitorLanguage
    else delete session.visitorLanguage

    setResponseHeader(event, "Cache-Control", "no-store")
    return {session: publicChatSession(session)}
})
