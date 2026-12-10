const MAX_ICON_FILE_BYTES = 5 * 1024 * 1024
const SMALL_ICON_BYTES = 200 * 1024
const ICON_PX = 128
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

/** Reads an image file as an icon data URI; unsupported or large images are downscaled to a 128px PNG. */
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
    if (STORE_MIME.test(mime) && (file.size <= SMALL_ICON_BYTES || mime === "image/svg+xml")) return dataUri
    try {
        const bitmap = await createImageBitmap(file)
        const canvas = document.createElement("canvas")
        canvas.width = canvas.height = ICON_PX
        const ctx = canvas.getContext("2d")
        if (!ctx) return null
        const scale = Math.max(ICON_PX / bitmap.width, ICON_PX / bitmap.height)
        const w = bitmap.width * scale
        const h = bitmap.height * scale
        ctx.drawImage(bitmap, (ICON_PX - w) / 2, (ICON_PX - h) / 2, w, h)
        bitmap.close()
        return canvas.toDataURL("image/png")
    } catch {
        return null
    }
}
