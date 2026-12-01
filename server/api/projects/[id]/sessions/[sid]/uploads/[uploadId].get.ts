// A file a visitor uploaded, for the preview and download on the conversation page.
export default defineEventHandler(async (event) => {
    const {project} = await requireProjectAccess(event, "sessions:read")
    return sendUpload(event, {_id: getRouterParam(event, "uploadId"), sessionId: getRouterParam(event, "sid"), projectId: project._id})
})
