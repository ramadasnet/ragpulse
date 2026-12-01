// A file the visitor uploaded in this conversation (also after it ended, while the file is kept), for the preview in the chat.
export default defineEventHandler(async (event) => {
    const project = await requireChatProject(event)
    enforceRateLimit(event, "chat-file", 120, 600_000)
    const session = await requireChatSession(event, project, {allowEnded: true})
    return sendUpload(event, {_id: getRouterParam(event, "uploadId"), sessionId: session._id, projectId: project._id})
})
