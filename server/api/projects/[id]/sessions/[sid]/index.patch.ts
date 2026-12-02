import {z} from "zod"
import {CHAT_LANGUAGE_CODES} from "#shared/utils/languages"

const schema = z
    .object({
        finished: z.boolean().optional(),
        /** Target language code for auto-translating incoming visitor messages for admins, or empty string to disable */
        adminLanguage: z.union([z.literal(""), z.enum(CHAT_LANGUAGE_CODES)]).optional()
    })
    .refine((d) => d.finished !== undefined || d.adminLanguage !== undefined, "Nothing to update")

/** Updates a conversation: sets admin auto-translation language and/or marks it finished (learning a FAQ in the background). */
export default defineEventHandler(async (event) => {
    const body = await readZodBody(event, schema)
    const {user, project} = await requireProjectAccess(event, body.finished !== undefined ? "questions:reply" : "sessions:read")
    const sid = getRouterParam(event, "sid")
    const {sessions} = await useCollections()
    const session = await sessions.findOne({_id: sid, projectId: project._id}, {projection: SESSION_SAFE_PROJECTION})
    if (!session) throw createError({statusCode: 404, statusMessage: "Conversation not found"})

    if (body.adminLanguage !== undefined) {
        if (body.adminLanguage && !project.autoTranslate) {
            throw createError({statusCode: 400, statusMessage: "Auto-translation is not enabled for this project"})
        }
        await sessions.updateOne({_id: session._id}, body.adminLanguage ? {$set: {adminLanguage: body.adminLanguage}} : {$unset: {adminLanguage: ""}})
        if (body.adminLanguage) session.adminLanguage = body.adminLanguage
        else delete session.adminLanguage
    }

    if (body.finished !== undefined) {
        return finishSession({session, finished: body.finished, author: {userId: user._id, name: user.name, via: "admin"}, learnInBackground: true})
    }
    return {session}
})
