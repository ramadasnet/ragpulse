// Where uploaded files are kept: the Cloudflare R2 bucket of the Global Settings, or a temp folder of this machine.
import {createHash} from "node:crypto"
import {mkdir, readdir, readFile, rename, rm, stat, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import type {H3Event} from "h3"
import type {AppSettings, Upload} from "#shared/types"
import {uploadBucketConfigured} from "#shared/utils/uploads"

type BucketSettings = Pick<AppSettings, "uploadR2Endpoint" | "uploadR2Bucket" | "uploadR2AccessKeyId" | "uploadR2SecretAccessKey">

/** Files of other programs in a custom folder are never touched */
const TEMP_FILE_RE = /^([0-9A-Za-z]{16})\.upload$/

/** The temp folder: a per-database subfolder of NUXT_UPLOADS_DIR or of the system's temp directory, so several databases never sweep each other's files. */
function uploadsDir(): string {
    const config = useRuntimeConfig()
    const custom = String(config.uploads?.dir || "").trim()
    return join(custom || tmpdir(), `ragpulse-uploads-${createHash("sha256").update(String(config.mongodbUri)).digest("hex").slice(0, 12)}`)
}

function tempPath(id: string): string {
    const name = `${id}.upload`
    if (!TEMP_FILE_RE.test(name)) throw new Error("Invalid upload id")
    return join(uploadsDir(), name)
}

function r2Client(s: BucketSettings, target?: Pick<Upload, "endpoint" | "bucket">) {
    return new Bun.S3Client({
        endpoint: target?.endpoint || s.uploadR2Endpoint,
        bucket: target?.bucket || s.uploadR2Bucket,
        accessKeyId: s.uploadR2AccessKeyId,
        secretAccessKey: s.uploadR2SecretAccessKey,
        region: "auto"
    })
}

const r2Key = (upload: Pick<Upload, "_id" | "projectId">) => `ragpulse-uploads/${upload.projectId}/${upload._id}`

/** Where a new file will be stored, saved with its record. */
export function uploadTarget(s: BucketSettings): Pick<Upload, "storage" | "endpoint" | "bucket"> {
    return uploadBucketConfigured(s) ? {storage: "r2", endpoint: s.uploadR2Endpoint, bucket: s.uploadR2Bucket} : {storage: "temp"}
}

/** A store that hangs beyond this fails instead: an upload never stays incomplete past its cleanup grace because of one stuck write */
const STORE_TIMEOUT_MS = 120_000

export async function storeUpload(upload: Upload, bytes: Uint8Array): Promise<void> {
    let timedOut = false
    const write = (async () => {
        if (upload.storage === "r2") {
            // Never served with the visitor's content type
            await r2Client(await getAppSettings(), upload).write(r2Key(upload), bytes, {type: "application/octet-stream"})
            return
        }
        await mkdir(uploadsDir(), {recursive: true, mode: 0o700})
        // Not readable by other users of the machine, not executable, never overwrites
        await writeFile(tempPath(upload._id), bytes, {mode: 0o600, flag: "wx"})
    })()
    // If a write finishes after the timeout already rejected the caller, remove the late object (and silence late rejections)
    void write.then(
        () => {
            if (timedOut) return deleteStoredUpload(upload).catch(() => {})
        },
        () => {}
    )
    let timeout: ReturnType<typeof setTimeout>
    try {
        await Promise.race([
            write,
            new Promise<never>((_, reject) => {
                timeout = setTimeout(() => {
                    timedOut = true
                    reject(new Error("Storing the upload timed out"))
                }, STORE_TIMEOUT_MS)
            })
        ])
    } finally {
        clearTimeout(timeout!)
    }
}

/** The stored file, null when it isn't on this machine (temp folder) or no longer exists. */
export async function readUpload(upload: Upload): Promise<Uint8Array | null> {
    if (upload.storage === "r2") {
        const file = r2Client(await getAppSettings(), upload).file(r2Key(upload))
        return (await file.exists()) ? new Uint8Array(await file.arrayBuffer()) : null
    }
    return readFile(tempPath(upload._id)).catch((err) => {
        if (err?.code === "ENOENT") return null
        throw err
    })
}

/** Responds with a stored file. Always as an attachment with a neutral type, so it never opens as a page of this site. */
export async function sendUpload(event: H3Event, filter: {_id?: string; sessionId?: string; projectId: string}): Promise<Buffer> {
    const {uploads} = await useCollections()
    const upload = await uploads.findOne(filter)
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
}

/** Deletes the stored file. Files in the temp folder of another machine are deleted by its own `sweepTempUploads`. */
export async function deleteStoredUpload(upload: Upload): Promise<void> {
    if (upload.storage === "r2") await r2Client(await getAppSettings(), upload).delete(r2Key(upload))
    else await rm(tempPath(upload._id), {force: true})
}

/** Files a custom NUXT_UPLOADS_DIR holds directly (stored before the per-database subfolder existed) are moved into the subfolder, or they would be unreachable. */
async function migrateLegacyTempUploads(): Promise<void> {
    const custom = String(useRuntimeConfig().uploads?.dir || "").trim()
    if (!custom) return
    const legacy = (await readdir(custom).catch(() => [] as string[])).filter((n) => TEMP_FILE_RE.test(n))
    if (!legacy.length) return
    await mkdir(uploadsDir(), {recursive: true, mode: 0o700})
    for (const name of legacy) await rename(join(custom, name), join(uploadsDir(), name)).catch(() => {})
}

/** Deletes the files in this machine's temp folder that were discarded or whose record is gone. */
export async function sweepTempUploads(): Promise<number> {
    await migrateLegacyTempUploads()
    const names = await readdir(uploadsDir()).catch(() => [] as string[])
    const ids = names.map((n) => TEMP_FILE_RE.exec(n)?.[1]).filter((id): id is string => !!id)
    if (!ids.length) return 0
    const {uploads} = await useCollections()
    const active = new Set((await uploads.find({_id: {$in: ids}, discardedAt: {$exists: false}}, {projection: {_id: 1}}).toArray()).map((u) => u._id))
    let deleted = 0
    for (const id of ids) {
        if (active.has(id)) continue
        const path = tempPath(id)
        // Files stored after the records were read are left alone
        const info = await stat(path).catch(() => null)
        if (!info || Date.now() - info.mtimeMs < 60_000) continue
        await rm(path, {force: true})
        deleted++
    }
    return deleted
}

/** Writes, reads and deletes a test object. Throws a 400 when the bucket doesn't work. */
export async function testUploadBucket(s: BucketSettings, target?: Pick<Upload, "endpoint" | "bucket">): Promise<void> {
    const client = r2Client(s, target)
    const key = `ragpulse-uploads/test-${newId()}`
    try {
        await client.write(key, "RAGPulse bucket check")
        if ((await client.file(key).text()) !== "RAGPulse bucket check") throw new Error("the test file could not be read back")
        // Deleting must work too, or discarded uploads would stay in the bucket
        await client.delete(key)
    } catch (err: any) {
        // The test object must not stay in the bucket when the read-back failed
        await client.delete(key).catch(() => {})
        // Status texts must stay printable ASCII
        const detail = String(err?.code || err?.message || "request failed")
            .replace(/[^\x20-\x7e]+/g, " ")
            .slice(0, 120)
        throw createError({statusCode: 400, statusMessage: `The Cloudflare bucket can't be used: ${detail}`})
    }
}
