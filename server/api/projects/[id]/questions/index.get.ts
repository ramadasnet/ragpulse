const STATUSES = ["open", "answered", "dismissed", "faq", "all"] as const

/** Questions of a project by status, or those added to the FAQ (`faq`, whatever their status), each flagged with whether its visitor has the chat open right now. */
export default defineEventHandler(async (event) => {
    const {project} = await requireProjectAccess(event, "questions:reply")
    const status = String(getQuery(event).status || "open") as (typeof STATUSES)[number]
    if (!STATUSES.includes(status)) throw createError({statusCode: 400, statusMessage: "Invalid status"})
    const {questions, sessions} = await useCollections()
    const filter: Record<string, any> = {projectId: project._id, deletion: {$exists: false}}
    if (status === "faq") filter.faqId = {$exists: true}
    else if (status !== "all") filter.status = status
    const list = await questions.find(filter).sort({createdAt: -1}).limit(200).toArray()
    const now = Date.now()
    const present = await sessions.find({_id: {$in: [...new Set(list.map((q) => q.sessionId))]}}, {projection: {visitorSeenAt: 1, visitorPresentAt: 1, visitorAway: 1, endedAt: 1}}).toArray()
    const inChat = new Set(present.filter((s) => visitorInChat(s, now)).map((s) => s._id))
    return list.map((q) => ({...q, visitorInChat: inChat.has(q.sessionId)}))
})
