// Restores a visitor's conversation (also used for polling human/bot agent replies).
// Ended conversations are returned read-only (`session.endedAt`), so the visitor can start a new one.
// `?visible=1` reports that the visitor has the chat open and visible (decides whether answers are emailed).
export default defineEventHandler(async (event) => {
    const project = await requireChatProject(event)
    enforceRateLimit(event, "chat-poll", 400, 600_000)
    const session = await requireChatSession(event, project, {allowEnded: true, allowResume: true})
    const token = getRequestHeader(event, "x-session-token")?.startsWith("resume_") ? resumedChatToken(session) : undefined
    if (!session.endedAt) {
        const visible = getQuery(event).visible
        // `visible=0` clears the presence flag: the visitor closed the chat, so pending answers get emailed
        if (visible === "1") await markVisitorSeen(session._id)
        else if (visible === "0") await markVisitorAway(session._id)
        // Nobody took over the escalated chat within the configured wait: post the email fallback notice once
        await maybePostEmailFallback(project, session)
    }
    const {messages, uploads} = await useCollections()
    const list = (await messages.find({sessionId: session._id}).sort({createdAt: -1}).limit(500).toArray()).reverse()
    const [{enabled: autoTranslateEnabled}, discarded] = await Promise.all([
        resolveAutoTranslate(project),
        list.some((m) => m.attachments?.length) ? uploads.find({sessionId: session._id, discardedAt: {$exists: true}}, {projection: {_id: 1}}).toArray() : Promise.resolve(undefined)
    ])
    const discardedSet = discarded ? new Set(discarded.map((u) => u._id)) : undefined
    setResponseHeader(event, "Cache-Control", "no-store")
    return {session: publicChatSession(session, project), messages: list.map((m) => publicChatMessage(m, project, discardedSet, session.visitorLanguage, autoTranslateEnabled)), ...(token ? {token} : {})}
})
