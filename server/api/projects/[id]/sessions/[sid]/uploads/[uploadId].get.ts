// Downloads a file a visitor uploaded. Always as an attachment with a neutral type, so it never opens on the admin origin.
export default defineEventHandler(async (event) => {
    const {project} = await requireProjectAccess(event, "sessions:read")
    const {uploads} = await useCollections()
    const upload = await uploads.findOne({_id: getRouterParam(event, "uploadId"), sessionId: getRouterParam(event, "sid"), projectId: project._id})
    if (!upload || upload.orphanedAt || !upload.ready) throw createError({statusCode: 404, statusMessage: "File not found"})
    if (upload.discardedAt) throw createError({statusCode: 404, statusMessage: "This file was discarded"})
    const bytes = await readUpload(upload)
    if (!bytes) throw createError({statusCode: 404, statusMessage: "This file is not available on this server. Configure a bucket on Global Settings or share the uploads folder."})
    setResponseHeaders(event, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${upload.name.replace(/[^\w .()-]+/g, "_")}"; filename*=UTF-8''${encodeURIComponent(upload.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store"
    })
    return Buffer.from(bytes)
})
