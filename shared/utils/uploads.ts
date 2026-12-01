// Chat file uploads: extension presets and limits, shared by the settings UI, the chat and the server.
import type {AppSettings, MessageAttachment} from "../types"

export const UPLOAD_PRESETS = ["none", "images", "images_documents", "everything", "custom"] as const
export type UploadPreset = (typeof UPLOAD_PRESETS)[number]

export const UPLOAD_PRESET_LABELS: Record<UploadPreset, string> = {
    none: "None",
    images: "Images",
    images_documents: "Images and Documents",
    everything: "Everything",
    custom: "Custom"
}

/** When uploaded files are deleted: with the end of the conversation, some days after the upload, or not automatically */
export const UPLOAD_DISCARD_MODES = ["ended", "days", "never"] as const
export type UploadDiscard = (typeof UPLOAD_DISCARD_MODES)[number]

export const DEFAULT_UPLOAD_MAX_MB = 5
export const UPLOAD_MAX_MB_LIMIT = 50
export const DEFAULT_UPLOAD_MAX_FILES = 3
export const UPLOAD_MAX_FILES_LIMIT = 20
export const DEFAULT_UPLOAD_DISCARD_DAYS = 30
export const UPLOAD_DISCARD_MAX_DAYS = 3650
export const UPLOAD_MAX_EXTENSIONS = 100
/** Files attached to a single message */
export const UPLOAD_MAX_PER_MESSAGE = 10

export const UPLOAD_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp"]
export const UPLOAD_DOCUMENT_EXTENSIONS = ["pdf", "docx", "xlsx", "pptx", "csv", "txt", "md"]

/** Files a browser can show, with the type they are shown as. Never HTML, SVG or XML documents: these could run as a page. */
const PREVIEW_TYPES: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf",
    ...Object.fromEntries(["txt", "md", "csv", "tsv", "log", "json", "xml", "yml", "yaml"].map((ext) => [ext, "text/plain"])),
    mp4: "video/mp4",
    webm: "video/webm",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    ogg: "audio/ogg"
}

/** Programs, scripts, installers, disk images, macro documents and browser-active files: never accepted, not even by "Everything" or "Custom". */
const BLOCKED_EXTENSIONS = new Set(
    (
        "ade adp apk app appimage appx appxbundle bat bin cab chm class cmd com command cpl csh dex deb diagcab diagcfg diagpack dll dmg dylib elf exe gadget hta htm html img inf ins ipa iso isp jar jnlp js jse ksh lib lnk mde mht mhtml mjs msc msi msix msixbundle msp mst nsh " +
        "ocx pif pkg ps1 ps1xml ps2 psc1 psd1 psm1 reg rpm run scf scr sct settingcontent-ms sh shb shtml shs so svg svgz swf sys url vb vbe vbs vhd vhdx vxd war wasm website workflow wsc wsf wsh xhtml xht xll xbap zsh " +
        "docm dotm potm ppam ppsm pptm sldm xlam xlsb xlsm xltm xla xlm iqy slk " +
        "py pyc pyo pyw pyz pyzw php phar phtml pl pm rb lua tcl applescript scpt scptd terminal desktop one onepkg appref-ms library-ms searchconnector-ms " +
        "msh msh1 msh2 mshxml msh1xml msh2xml ws vsto xnk mda mdb accde mam maf mag maq mar mas mat mav maw " +
        "bash cjs asp aspx ashx asmx jsp jspx cgi htc msu application"
    ).split(" ")
)

/** Lowercase extension of a file name, empty when it has none. Trims trailing dots and spaces as Windows does. */
export function uploadExtension(name: string): string {
    return /\.([a-z0-9_-]{1,20})$/i.exec(name.replace(/[\s.]+$/, ""))?.[1]?.toLowerCase() ?? ""
}

/** The type a file is previewed as, undefined when a browser can't show it. */
export function uploadPreviewType(name: string): string | undefined {
    const ext = uploadExtension(name)
    return Object.hasOwn(PREVIEW_TYPES, ext) ? PREVIEW_TYPES[ext] : undefined
}

/** Whether an extension is never accepted. */
export function isBlockedUploadExtension(ext: string): boolean {
    return BLOCKED_EXTENSIONS.has(ext)
}

/** Extensions typed as "png, .pdf docx" → `["png", "pdf", "docx"]`. */
export function parseUploadExtensions(value: string): string[] {
    const list = value
        .split(/[\s,;]+/)
        .map((e) => e.replace(/^\*?\./, "").toLowerCase())
        .filter(Boolean)
    return [...new Set(list)]
}

/** Why a custom extension can't be used, or null. */
export function uploadExtensionIssue(ext: string): string | null {
    if (!/^[a-z0-9_-]{1,20}$/.test(ext)) return `“${ext.slice(0, 30)}” is not a valid extension`
    return isBlockedUploadExtension(ext) ? `“${ext}” files can run code and are never allowed` : null
}

type UploadSettings = Pick<AppSettings, "uploadsEnabled" | "uploadPreset" | "uploadExtensions">

/** Extensions accepted by the settings: null = any that isn't blocked. */
export function allowedUploadExtensions(s: UploadSettings): string[] | null {
    if (!s.uploadsEnabled) return []
    if (s.uploadPreset === "images") return UPLOAD_IMAGE_EXTENSIONS
    if (s.uploadPreset === "images_documents") return [...UPLOAD_IMAGE_EXTENSIONS, ...UPLOAD_DOCUMENT_EXTENSIONS]
    if (s.uploadPreset === "custom") return s.uploadExtensions
    return s.uploadPreset === "everything" ? null : []
}

/** Whether a file name is accepted by a list of extensions (null = any that isn't blocked). */
export function isUploadNameAllowed(name: string, extensions: string[] | null): boolean {
    const ext = uploadExtension(name)
    if (!ext || isBlockedUploadExtension(ext)) return false
    return !extensions || extensions.includes(ext)
}

/** Message text of files sent without any. */
export function attachmentsText(attachments: Array<Pick<MessageAttachment, "name">>): string {
    return `Attached: ${attachments.map((a) => a.name).join(", ")}`
}

/** Whether the bucket settings are complete: uploads go to the Cloudflare R2 bucket, otherwise to the temp folder. */
export function uploadBucketConfigured(s: Pick<AppSettings, "uploadR2Endpoint" | "uploadR2Bucket" | "uploadR2AccessKeyId" | "uploadR2SecretAccessKey">): boolean {
    return !!(s.uploadR2Endpoint && s.uploadR2Bucket && s.uploadR2AccessKeyId && s.uploadR2SecretAccessKey)
}

/** The S3 API origin of a Cloudflare account, null for anything else: credentials and files are only ever sent to Cloudflare. */
export function r2Endpoint(value: string): string | null {
    try {
        const url = new URL(value.trim())
        const ok = url.protocol === "https:" && !url.port && !url.username && !url.password && /^[a-f0-9]{32}(\.(eu|fedramp))?\.r2\.cloudflarestorage\.com$/.test(url.hostname)
        return ok ? url.origin : null
    } catch {
        return null
    }
}
