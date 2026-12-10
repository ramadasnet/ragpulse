const MAX_ICON_FILE_BYTES = 5 * 1024 * 1024
const SMALL_ICON_BYTES = 200 * 1024
const ICON_PX = 128
// Mirrors PROJECT_ICON_MAX_CHARS in server/utils/projects.ts (stored data URI length cap)
const STORE_MAX_CHARS = 420_000
// Mime types accepted by the server for the stored icon (see iconSchema)
const STORE_MIME = /^image\/(png|jpe?g|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon)$/i
const ICON_EXT_MIME: [RegExp, string][] = [
    [/\.ico$/i, "image/x-icon"],
    [/\.svg$/i, "image/svg+xml"],
    [/\.png$/i, "image/png"],
    [/\.jpe?g$/i, "image/jpeg"],
    [/\.webp$/i, "image/webp"],
    [/\.gif$/i, "image/gif"],
    [/\.avif$/i, "image/avif"]
]

/** Decodes an image file for drawing; SVGs go through <img> since createImageBitmap cannot decode SVG blobs in every browser. */
async function decodeImage(file: File, mime: string): Promise<{source: CanvasImageSource; width: number; height: number; release: () => void}> {
    if (mime !== "image/svg+xml") {
        const bitmap = await createImageBitmap(file)
        return {source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close()}
    }
    const url = URL.createObjectURL(new Blob([file], {type: mime}))
    try {
        const img = new Image()
        img.src = url
        await img.decode()
        // SVGs without intrinsic dimensions report 0 — draw them at the icon size
        return {source: img, width: img.naturalWidth || ICON_PX, height: img.naturalHeight || ICON_PX, release: () => URL.revokeObjectURL(url)}
    } catch (err) {
        URL.revokeObjectURL(url)
        throw err
    }
}

/** Reads an image file as an icon data URI; unsupported or large images (including SVGs over the stored size cap) are downscaled to a 128px PNG. */
export async function fileToIcon(file: File): Promise<string | null> {
    if (file.size > MAX_ICON_FILE_BYTES) return null
    const mime = (file.type.startsWith("image/") && file.type) || ICON_EXT_MIME.find(([re]) => re.test(file.name))?.[1]
    if (!mime) return null
    const raw = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(file)
    })
    // The reader may report a missing or wrong mime — the one derived above wins
    const dataUri = raw.replace(/^data:[^,]*,/, `data:${mime};base64,`)
    const keepAsIs = mime === "image/svg+xml" ? dataUri.length <= STORE_MAX_CHARS : file.size <= SMALL_ICON_BYTES
    if (STORE_MIME.test(mime) && keepAsIs) return dataUri
    try {
        const image = await decodeImage(file, mime)
        try {
            const canvas = document.createElement("canvas")
            canvas.width = canvas.height = ICON_PX
            const ctx = canvas.getContext("2d")
            if (!ctx) return null
            const scale = Math.max(ICON_PX / image.width, ICON_PX / image.height)
            const w = image.width * scale
            const h = image.height * scale
            ctx.drawImage(image.source, (ICON_PX - w) / 2, (ICON_PX - h) / 2, w, h)
            const png = canvas.toDataURL("image/png")
            return png.length <= STORE_MAX_CHARS ? png : null
        } finally {
            image.release()
        }
    } catch {
        return null
    }
}
