import {MAX_QUESTION_IDS} from "../../../../../shared/types"

const STATUSES = ["open", "answered", "dismissed", "faq", "all"] as const

/**
 * Questions of a project by status, or those added to the FAQ (`faq`, whatever their status), each flagged with whether its visitor has the chat open right now.
 * With `ids` (comma separated) it returns those questions instead, whatever their status: the ones left out don't exist anymore.
 */
export default defineEventHandler(async (event) => {
    const {project} = await requireProjectAccess(event, "questions:reply")
    const query = getQuery(event)
    const ids = query.ids === undefined ? undefined : [...new Set(String(query.ids).split(",").filter(Boolean))]
    if (ids && (ids.length > MAX_QUESTION_IDS || ids.some((id) => !/^[\w-]{1,64}$/.test(id)))) throw createError({statusCode: 400, statusMessage: "Invalid question ids"})
    const status = String(query.status || "open") as (typeof STATUSES)[number]
    if (!STATUSES.includes(status)) throw createError({statusCode: 400, statusMessage: "Invalid status"})
    const {questions, sessions} = await useCollections()
    const filter: Record<string, any> = {projectId: project._id, deletion: {$exists: false}}
    if (ids) filter._id = {$in: ids}
    else if (status === "faq") filter.faqId = {$exists: true}
    else if (status !== "all") filter.status = status
    const list = await questions.find(filter).sort({createdAt: -1}).limit(200).toArray()
    const now = Date.now()
    const present = await sessions.find({_id: {$in: [...new Set(list.map((q) => q.sessionId))]}}, {projection: {visitorSeenAt: 1, visitorPresentAt: 1, visitorAway: 1, endedAt: 1}}).toArray()
    const inChat = new Set(present.filter((s) => visitorInChat(s, now)).map((s) => s._id))
    return list.map((q) => ({...q, visitorInChat: inChat.has(q.sessionId)}))
})
