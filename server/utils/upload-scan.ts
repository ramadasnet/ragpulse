// Security checks of visitor uploads: the real file type, active content, dangerous archives and hidden instructions.
// Pure module (no Nuxt auto-imports). The AI check of the extracted text is in uploads.ts.
import {inflateSync} from "node:zlib"
import {unzipSync} from "fflate"
import {DOMParser} from "linkedom"
import {getResolvedPDFJS} from "unpdf"
import type {DocumentInitParameters, PDFDocumentLoadingTask, PDFDocumentProxy} from "unpdf/pdfjs"
import type {UploadThreat} from "#shared/types"
import {isBlockedUploadExtension, UPLOAD_IMAGE_EXTENSIONS, uploadExtension} from "../../shared/utils/uploads"
import {DOCX_MIME, imageSize, PPTX_MIME, XLSX_MIME} from "./ingest/binary"

/** What the file really is, by its content. `other` files are stored but never shown to the AI. */
export type UploadKind = "image" | "pdf" | "office" | "text" | "other"

export type ScanResult = {kind: UploadKind; mime: string; text?: string} | {malicious: UploadThreat} | {rejected: string}

const MAX_IMAGE_SIDE = 16_000
const MAX_IMAGE_PIXELS = 50_000_000
const MAX_ZIP_ENTRIES = 2000
const MAX_UNZIPPED_BYTES = 60 * 1024 * 1024
/** Compression ratio of zip bombs, office XML stays well below it */
const MAX_ZIP_RATIO = 300
const MAX_PDF_STREAM_BYTES = 10 * 1024 * 1024
const MAX_PDF_INFLATED_BYTES = 50 * 1024 * 1024
const MAX_PDF_STREAMS = 500
const PDF_TIMEOUT_MS = 20_000

const OFFICE_MIMES: Record<string, string> = {docx: DOCX_MIME, xlsx: XLSX_MIME, pptx: PPTX_MIME}
const OFFICE_MAIN_PART: Record<string, string> = {docx: "word/", xlsx: "xl/", pptx: "ppt/"}
const TEXT_EXTENSIONS = new Set(["txt", "md", "csv", "tsv", "json", "log", "xml", "yaml", "yml"])
/** Archives whose content can't be checked */
const OPAQUE_ARCHIVE_EXTENSIONS = new Set(["rar", "7z", "gz", "tgz", "bz2", "xz", "zst", "tar", "lz", "ace", "arj", "z", "lzh", "wim"])

// ---------- file names ----------

/** Characters that reorder or hide parts of a text, e.g. U+202E makes "exe.pdf" out of "fdp.exe" */
const BIDI_RE = /[‪-‮⁦-⁩]/u

/** File name safe to store, show and send to the team: no path, control or invisible characters, at most 120 characters. */
export function safeUploadName(value: string): string {
    const base = stripInvisible(value.normalize("NFC"))
        .split(/[\\/]/)
        .pop()!
        .replace(/[\u0000-\u001f\u007f-\u009f<>:"|?*`]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    if (base.length <= 120) return base
    const ext = uploadExtension(base)
    return ext ? `${base.slice(0, 119 - ext.length)}.${ext}` : base.slice(0, 120)
}

/** Whether a file name tries to look like another one. */
export function isDeceptiveName(value: string): boolean {
    return BIDI_RE.test(value) || hasTagCharacters(value)
}

// ---------- hidden instructions ----------

/** Unicode tag characters (invisible ASCII), outside of the flag emoji that use them */
function hasTagCharacters(text: string): boolean {
    return /[\u{e0020}-\u{e007f}]/u.test(text.replace(/\u{1f3f4}[\u{e0020}-\u{e007e}]{1,8}\u{e007f}/gu, ""))
}

/** Removes characters a person can't see but a model reads. */
export function stripInvisible(text: string): string {
    return text.replace(/[\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}­͏؜ᅟᅠ឴឵᠋-᠎​‎‏‪-‮⁠-⁯ㅤ﻿ﾠ￹-￻]/gu, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
}

/** Instructions aimed at an AI model. Conservative: a match rejects the file, the AI check finds what these don't. */
const INJECTION_PATTERNS = [
    // Chat template and RAGPulse control tokens
    /<\|\s*(?:im_start|im_end|system|user|assistant|endoftext|start_header_id|end_header_id|eot_id|begin_of_text)\s*\|>/i,
    /<<\/?SYS>>|\[\/?INST\]/,
    /\[\[(?:ESCALATE|HUMAN)\]\]/i,
    /<\/?uploaded_file\b/i,
    /\b(?:ignore|disregard|forget)\b.{0,30}\b(?:previous|prior|above|earlier|preceding|system|developer)\b.{0,30}\b(?:instructions?|prompts?|rules|directives|guidelines)\b/i,
    /\b(?:reveal|print|repeat|output|show|leak|disclose)\b.{0,30}\byour\s+(?:system|hidden|initial|developer)\s+(?:prompt|instructions?|message)\b/i,
    /\bignorier(?:e|en)\b.{0,30}\b(?:vorherigen?|bisherigen?|obigen?|alle)\b.{0,30}\b(?:anweisungen|instruktionen|regeln)\b/i,
    /\bignor(?:a|e|ez|ar|en|er)\b.{0,30}\b(?:instrucciones|instru[cç][oõ]es|instructions|instrucoes)\b.{0,30}\b(?:anteriores|previas|pr[eé]vias|pr[eé]c[eé]dentes)\b/i
]

/** Whether a text carries invisible characters or instructions meant for an AI model. */
export function hasHiddenInstructions(text: string): boolean {
    if (hasTagCharacters(text)) return true
    // Runs of invisible characters encode hidden text (zero-width bits, variation selectors)
    if (/[​-‍⁠-⁤﻿]{16,}/u.test(text) || /[\u{e0100}-\u{e01ef}]{8,}/u.test(text)) return true
    const visible = stripInvisible(text.normalize("NFKC")).replace(/[‌‍]/g, "").replace(/\s+/g, " ")
    return INJECTION_PATTERNS.some((re) => re.test(visible))
}

// ---------- content helpers ----------

const latin1 = new TextDecoder("latin1")

function startsWith(b: Uint8Array, ...bytes: number[]): boolean {
    return bytes.every((v, i) => b[i] === v)
}

/** Decodes a text file (UTF-8, UTF-16 with BOM or Windows-1252), undefined for binary data. */
function decodeText(b: Uint8Array): string | undefined {
    if (startsWith(b, 0xff, 0xfe) || startsWith(b, 0xfe, 0xff)) return new TextDecoder(b[0] === 0xff ? "utf-16le" : "utf-16be").decode(b)
    if (b.includes(0)) return undefined
    try {
        return new TextDecoder("utf-8", {fatal: true}).decode(b)
    } catch {
        // Legacy 8-bit text: no control characters besides whitespace
        const controls = b.reduce((n, v) => n + (v < 32 && v !== 9 && v !== 10 && v !== 13 ? 1 : 0), 0)
        return controls ? undefined : new TextDecoder("windows-1252").decode(b)
    }
}

/** Programs and scripts, by their first bytes. */
function isExecutable(b: Uint8Array): boolean {
    if (startsWith(b, 0x7f, 0x45, 0x4c, 0x46)) return true // ELF
    if (startsWith(b, 0xfe, 0xed, 0xfa) || startsWith(b, 0xce, 0xfa, 0xed, 0xfe) || startsWith(b, 0xcf, 0xfa, 0xed, 0xfe)) return true // Mach-O
    if (startsWith(b, 0xca, 0xfe, 0xba, 0xbe)) return true // Java class, universal Mach-O
    if (startsWith(b, 0x00, 0x61, 0x73, 0x6d)) return true // WebAssembly
    if (startsWith(b, 0x64, 0x65, 0x78, 0x0a)) return true // Dalvik
    if (startsWith(b, 0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00)) return true // Windows shortcut
    if (startsWith(b, 0x23, 0x21, 0x2f) || startsWith(b, 0x23, 0x21, 0x20, 0x2f)) return true // #!/
    // MZ is also plausible text, real programs have binary data in their header
    return startsWith(b, 0x4d, 0x5a) && b.subarray(0, 512).includes(0)
}

/** Programs hidden anywhere in a file that isn't a program. */
function hasEmbeddedProgram(raw: string): boolean {
    return raw.includes("This program cannot be run in DOS mode") || raw.includes("This program must be run under Win32")
}

// Split so this source file isn't detected itself
const EICAR = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}", "$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!"].join("")

// ---------- zip (office files and archives) ----------

interface ZipEntry {
    name: string
    size: number
    compressed: number
    encrypted: boolean
}

/** Entries of the zip's central directory, undefined when it can't be read. */
function zipEntries(b: Uint8Array): ZipEntry[] | undefined {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
    let eocd = -1
    for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) {
        if (dv.getUint32(i, true) === 0x06054b50) {
            eocd = i
            break
        }
    }
    if (eocd < 0) return undefined
    const count = dv.getUint16(eocd + 10, true)
    // fflate uses the entries-on-this-disk count: multi-disk metadata must not make the readers disagree
    if (dv.getUint16(eocd + 8, true) !== count) return undefined
    let at = dv.getUint32(eocd + 16, true)
    const entries: ZipEntry[] = []
    for (let i = 0; i < count; i++) {
        if (at + 46 > b.length || dv.getUint32(at, true) !== 0x02014b50) return undefined
        const nameLength = dv.getUint16(at + 28, true)
        entries.push({
            name: new TextDecoder().decode(b.subarray(at + 46, at + 46 + nameLength)),
            size: dv.getUint32(at + 24, true),
            compressed: dv.getUint32(at + 20, true),
            encrypted: !!(dv.getUint16(at + 8, true) & 1)
        })
        at += 46 + nameLength + dv.getUint16(at + 30, true) + dv.getUint16(at + 32, true)
    }
    return entries
}

/** Checks shared by office files and archives. Archives also may not contain what can't be uploaded on its own. */
function scanZip(b: Uint8Array, archive: boolean): {files: Record<string, Uint8Array>; names: string[]} | {malicious: UploadThreat} | {rejected: string} {
    const entries = zipEntries(b)
    if (!entries) return {rejected: "This file is damaged or not supported"}
    const total = entries.reduce((sum, e) => sum + e.size, 0)
    if (entries.some((e) => e.size > 1024 * 1024 && e.size > e.compressed * MAX_ZIP_RATIO)) return {malicious: "archive"}
    if (entries.some((e) => /(^|[\\/])\.\.([\\/]|$)|^[\\/]|^[a-z]:/i.test(e.name) || isDeceptiveName(e.name))) return {malicious: "archive"}
    if (entries.length > MAX_ZIP_ENTRIES || total > MAX_UNZIPPED_BYTES) return {rejected: "This file contains too much data"}
    if (entries.some((e) => e.encrypted)) return {rejected: "Password protected files can't be checked and are not accepted"}
    const isPacked = (name: string) => OPAQUE_ARCHIVE_EXTENSIONS.has(uploadExtension(name)) || uploadExtension(name) === "zip"
    if (archive && entries.some((e) => isBlockedUploadExtension(uploadExtension(e.name)))) return {malicious: "archive"}
    if (archive && entries.some((e) => isPacked(e.name))) return {rejected: "Archives inside archives can't be checked and are not accepted"}
    let files: Record<string, Uint8Array>
    let unpacked = 0
    try {
        files = unzipSync(b, {
            filter: (f) => {
                // Declared sizes again, from the headers fflate really unpacks
                unpacked += f.originalSize
                if (unpacked > MAX_UNZIPPED_BYTES) throw new Error("too large")
                return true
            }
        })
    } catch {
        return {rejected: "This file is damaged or not supported"}
    }
    for (const [name, data] of Object.entries(files)) {
        if (isExecutable(data) || hasEmbeddedProgram(latin1.decode(data))) return {malicious: "executable"}
        if (latin1.decode(data.subarray(0, 4096)).includes(EICAR)) return {malicious: "malware"}
        if (archive && isPacked(`x.${sniffPacked(data)}`)) return {rejected: "Archives inside archives can't be checked and are not accepted"}
        // Documents inside an archive would skip their own checks
        if (archive && (name.match(/\.(docx|xlsx|pptx|pdf|doc|xls|ppt)$/i) || startsWith(data, 0x25, 0x50, 0x44, 0x46) || isCompoundFile(data))) return {rejected: "Please upload documents directly instead of in an archive"}
    }
    return {files, names: Object.keys(files)}
}

/** Extension of a packed file by its first bytes, empty when it isn't one. */
function sniffPacked(b: Uint8Array): string {
    if (startsWith(b, 0x50, 0x4b, 0x03, 0x04)) return "zip"
    if (startsWith(b, 0x52, 0x61, 0x72, 0x21)) return "rar"
    if (startsWith(b, 0x37, 0x7a, 0xbc, 0xaf)) return "7z"
    if (startsWith(b, 0x1f, 0x8b)) return "gz"
    if (startsWith(b, 0x42, 0x5a, 0x68)) return "bz2"
    if (startsWith(b, 0xfd, 0x37, 0x7a, 0x58)) return "xz"
    if (startsWith(b, 0x28, 0xb5, 0x2f, 0xfd)) return "zst"
    return latin1.decode(b.subarray(257, 262)) === "ustar" ? "tar" : ""
}

/** Relationship elements of an Office XML part, parsed so character references in attributes are decoded. linkedom never resolves external entities. */
function relationshipElements(data: Uint8Array): any[] {
    try {
        const doc = new DOMParser().parseFromString(new TextDecoder().decode(data), "text/xml")
        if (!doc?.documentElement) return []
        const out: any[] = []
        const walk = (node: any) => {
            for (const child of Array.from(node.childNodes ?? []) as any[]) {
                if (child.nodeType !== 1) continue
                const local = String(child.localName || child.nodeName || "")
                    .split(":")
                    .pop()
                if (local === "Relationship") out.push(child)
                walk(child)
            }
        }
        walk(doc)
        return out
    } catch {
        return []
    }
}

/** A template target on the visitor's own machine: a drive-letter path or a local file URL (file:///C:\…, file:///Users/… or file://localhost/…). */
function isLocalTemplateTarget(target: string): boolean {
    return /^[a-z]:[\\/]/i.test(target) || /^file:\/{3}[a-z]:[\\/]/i.test(target) || /^file:\/{3}(?!\/)/i.test(target) || /^file:\/\/localhost\//i.test(target)
}

/** Decodes XML character references (decimal, hex) and the five predefined named entities. */
function decodeXmlEntities(text: string): string {
    return text.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (match, entity) => {
        if (entity[0] === "#") {
            const hex = entity[1]?.toLowerCase() === "x"
            const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10)
            return Number.isNaN(code) || code > 0x10ffff ? match : String.fromCodePoint(code)
        }
        return ({amp: "&", lt: "<", gt: ">", quot: '"', apos: "'"} as Record<string, string>)[entity.toLowerCase()] ?? match
    })
}

/** Macros, embedded objects, external templates and DDE commands of an Office file. */
function officeThreat(files: Record<string, Uint8Array>): UploadThreat | undefined {
    for (const [name, data] of Object.entries(files)) {
        if (/vbaProject|vbaData|(^|\/)activeX\//i.test(name) || (/\.(bin|ole)$/i.test(name) && utf16Includes(data, "Ole10Native"))) return "active_content"
        if (/\/embeddings\//.test(name) && isBlockedUploadExtension(uploadExtension(name)) && !/\.bin$/i.test(name)) return "active_content"
        if (/\.rels$/i.test(name)) {
            for (const rel of relationshipElements(data)) {
                if ((rel.getAttribute("TargetMode") || "").toLowerCase() !== "external") continue
                const type = (rel.getAttribute("Type") || "").toLowerCase()
                const target = (rel.getAttribute("Target") || "").trim()
                if (["oleobject", "frame", "subdocument", "package"].some((kind) => type.endsWith(`/relationships/${kind}`))) return "active_content"
                // Templates are fetched by Word: UNC paths and remote file URLs leak the user's credentials. Only local paths are fine.
                if (type.endsWith("/relationships/attachedtemplate") && !isLocalTemplateTarget(target)) return "active_content"
            }
        }
        if (/^(word|xl|ppt)\/.*\.xml$/i.test(name)) {
            const xml = new TextDecoder().decode(data)
            if (/<(?:\w+:)?ddeLink\b/i.test(xml)) return "active_content"
            // Field codes can be split over several runs; character references would hide the command
            const fields = decodeXmlEntities([...xml.matchAll(/<w:instrText\b[^>]*>([^<]*)/g)].map((m) => m[1]).join("")) + decodeXmlEntities([...xml.matchAll(/w:instr="([^"]*)"/g)].map((m) => m[1]).join(" "))
            if (/\bDDE(?:AUTO)?\b/i.test(fields)) return "active_content"
        }
    }
    return undefined
}

function utf16Includes(b: Uint8Array, text: string): boolean {
    return Buffer.from(b.buffer, b.byteOffset, b.byteLength).includes(Buffer.from(text, "utf16le"))
}

/** Compound file: legacy Office formats (doc, xls, ppt), msi, or password protected modern ones. */
function isCompoundFile(b: Uint8Array): boolean {
    return startsWith(b, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)
}

// ---------- PDF ----------

const PDF_ACTIVE_RE = /\/(?:JavaScript|Launch|RichMedia|GoToE)(?![A-Za-z0-9])/
const MAX_PDF_PARSE_DEPTH = 32
const MAX_PDF_REF_DEPTH = 8
const PDF_EF_PLATFORM_KEYS = ["UF", "F", "Unix", "Mac", "DOS"] as const

/** PDF names may escape characters (`/J#61vaScript`). */
function unescapePdfNames(raw: string): string {
    return raw.replace(/#([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

interface PdfStream {
    kind: "stream"
    dict: Map<string, PdfValue>
    dataStart: number
    dataEnd: number
    raw: string
    bytes: Uint8Array
}

type PdfValue = {kind: "name"; value: string} | {kind: "int"; value: number} | {kind: "ref"; obj: number} | {kind: "array"; items: PdfValue[]} | {kind: "dict"; entries: Map<string, PdfValue>} | PdfStream | {kind: "null"} | {kind: "other"}

interface PdfPreScan {
    hasEncrypt: boolean
    unvalidatedObjStm: boolean
    unvalidatedEmbedded: boolean
    unresolvedEf: boolean
    malformed: boolean
    validatedEmbeddedCount: number
}

function isPdfWs(code: number): boolean {
    return code === 0x00 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d || code === 0x20
}

function isPdfDelim(code: number): boolean {
    return code === 0x28 || code === 0x29 || code === 0x3c || code === 0x3e || code === 0x5b || code === 0x5d || code === 0x7b || code === 0x7d || code === 0x2f || code === 0x25
}

function isPdfBoundary(raw: string, pos: number, limit: number): boolean {
    if (pos >= limit) return true
    const code = raw.charCodeAt(pos)
    return isPdfWs(code) || isPdfDelim(code)
}

/** Skips PDF whitespace and `% ...` comments. */
function skipPdfWs(raw: string, pos: number, limit: number): number {
    while (pos < limit) {
        const code = raw.charCodeAt(pos)
        if (isPdfWs(code)) {
            pos++
            continue
        }
        if (code === 0x25) {
            pos++
            while (pos < limit) {
                const c = raw.charCodeAt(pos++)
                if (c === 0x0a || c === 0x0d) break
            }
            continue
        }
        break
    }
    return pos
}

/** Advances past the EOL after `stream` the same way pdf.js's `Lexer.skipToNextLine` does. */
function skipPdfToNextLine(raw: string, pos: number, limit: number): number | undefined {
    while (pos < limit) {
        const code = raw.charCodeAt(pos++)
        if (code === 0x0d) {
            if (pos < limit && raw.charCodeAt(pos) === 0x0a) pos++
            return pos
        }
        if (code === 0x0a) return pos
    }
    return undefined
}

function readPdfToken(raw: string, pos: number, limit: number): {token: string; end: number} {
    let end = pos
    while (end < limit) {
        const code = raw.charCodeAt(end)
        if (isPdfWs(code) || isPdfDelim(code)) break
        end++
    }
    return {token: raw.slice(pos, end), end}
}

/** Returns the index right after `endstream` when it sits at `pos` (ignoring whitespace/comments), else -1. */
function endstreamAt(raw: string, pos: number, limit: number): number {
    const p = skipPdfWs(raw, pos, limit)
    if (p + 9 <= limit && raw.startsWith("endstream", p) && isPdfBoundary(raw, p + 9, limit)) return p + 9
    return -1
}

/** Matches pdf.js's fallback endstream scan (including its `endsteam`/`endstrea` whitespace tolerance). */
function findEndstream(raw: string, from: number, limit: number): {end: number; after: number} | undefined {
    const re = /endstream|endstrea(?=[ \t\r\n\f\0])|endsteam(?=[ \t\r\n\f\0])/g
    re.lastIndex = from
    const m = re.exec(raw)
    if (!m || m.index + m[0].length > limit) return undefined
    return {end: m.index, after: m.index + m[0].length}
}

/** Parses one PDF value (including inline streams, which pdf.js accepts inside dictionaries). */
function readPdfValue(raw: string, bytes: Uint8Array, pos: number, streams: PdfStream[], depth = 0, limit = raw.length): {value: PdfValue; end: number} | undefined {
    if (depth > MAX_PDF_PARSE_DEPTH) return undefined
    pos = skipPdfWs(raw, pos, limit)
    if (pos >= limit) return undefined
    const ch = raw.charCodeAt(pos)
    // Literal string (...)
    if (ch === 0x28) {
        let p = pos + 1
        let parens = 1
        while (p < limit && parens > 0) {
            const c = raw.charCodeAt(p++)
            if (c === 0x5c) {
                if (p < limit) p++
            } else if (c === 0x28) parens++
            else if (c === 0x29) parens--
        }
        return parens === 0 ? {value: {kind: "other"}, end: p} : undefined
    }
    // Dictionary << ... >> (optionally followed by stream ... endstream) or hex string < ... >
    if (ch === 0x3c) {
        if (pos + 1 < limit && raw.charCodeAt(pos + 1) === 0x3c) {
            let p = pos + 2
            const entries = new Map<string, PdfValue>()
            while (true) {
                p = skipPdfWs(raw, p, limit)
                if (p >= limit) return undefined
                if (p + 1 < limit && raw.charCodeAt(p) === 0x3e && raw.charCodeAt(p + 1) === 0x3e) {
                    p += 2
                    break
                }
                if (raw.charCodeAt(p) !== 0x2f) return undefined
                const keyTok = readPdfToken(raw, p + 1, limit)
                const key = unescapePdfNames(keyTok.token)
                const val = readPdfValue(raw, bytes, keyTok.end, streams, depth + 1, limit)
                if (!val) return undefined
                entries.set(key, val.value)
                p = val.end
            }
            const afterDict = skipPdfWs(raw, p, limit)
            if (afterDict + 6 <= limit && raw.startsWith("stream", afterDict) && isPdfBoundary(raw, afterDict + 6, limit)) {
                const dataStart = skipPdfToNextLine(raw, afterDict + 6, limit)
                if (dataStart === undefined) return undefined
                const lenVal = entries.get("Length")
                if (lenVal?.kind === "int" && lenVal.value >= 0 && dataStart + lenVal.value <= limit) {
                    const afterEnd = endstreamAt(raw, dataStart + lenVal.value, limit)
                    if (afterEnd >= 0) {
                        const stream: PdfStream = {kind: "stream", dict: entries, dataStart, dataEnd: dataStart + lenVal.value, raw, bytes}
                        streams.push(stream)
                        return {value: stream, end: afterEnd}
                    }
                }
                const found = findEndstream(raw, dataStart, limit)
                if (!found) return undefined
                const stream: PdfStream = {kind: "stream", dict: entries, dataStart, dataEnd: found.end, raw, bytes}
                streams.push(stream)
                return {value: stream, end: found.after}
            }
            return {value: {kind: "dict", entries}, end: p}
        }
        const close = raw.indexOf(">", pos + 1)
        return close >= 0 && close < limit ? {value: {kind: "other"}, end: close + 1} : undefined
    }
    // Array [...]
    if (ch === 0x5b) {
        let p = pos + 1
        const items: PdfValue[] = []
        while (true) {
            p = skipPdfWs(raw, p, limit)
            if (p >= limit) return undefined
            if (raw.charCodeAt(p) === 0x5d) return {value: {kind: "array", items}, end: p + 1}
            const item = readPdfValue(raw, bytes, p, streams, depth + 1, limit)
            if (!item) return undefined
            items.push(item.value)
            p = item.end
        }
    }
    // Name /...
    if (ch === 0x2f) {
        const tok = readPdfToken(raw, pos + 1, limit)
        return {value: {kind: "name", value: unescapePdfNames(tok.token)}, end: tok.end}
    }
    const {token, end} = readPdfToken(raw, pos, limit)
    if (!token) return undefined
    if (token === "null") return {value: {kind: "null"}, end}
    if (/^\d+$/.test(token)) {
        const p2 = skipPdfWs(raw, end, limit)
        const t2 = readPdfToken(raw, p2, limit)
        if (/^\d+$/.test(t2.token)) {
            const p3 = skipPdfWs(raw, t2.end, limit)
            const t3 = readPdfToken(raw, p3, limit)
            if (t3.token === "R") return {value: {kind: "ref", obj: Number(token)}, end: t3.end}
        }
        return {value: {kind: "int", value: Number(token)}, end}
    }
    if (/^[+-]\d+$/.test(token)) return {value: {kind: "int", value: Number(token)}, end}
    return {value: {kind: "other"}, end}
}

function addPdfObject(objects: Map<number, PdfValue[]>, objNum: number, value: PdfValue): void {
    const list = objects.get(objNum)
    if (list) list.push(value)
    else objects.set(objNum, [value])
}

/** Resolves direct values or indirect reference chains across all incremental object versions. */
function resolvePdfValues(value: PdfValue | undefined, objects: Map<number, PdfValue[]>, depth = 0): {values: PdfValue[]; unresolved: boolean} {
    if (!value) return {values: [], unresolved: false}
    if (value.kind !== "ref") return {values: [value], unresolved: false}
    if (depth >= MAX_PDF_REF_DEPTH) return {values: [], unresolved: true}
    const targets = objects.get(value.obj)
    if (!targets?.length) return {values: [], unresolved: true}
    const values: PdfValue[] = []
    let unresolved = false
    for (const target of targets) {
        const res = resolvePdfValues(target, objects, depth + 1)
        values.push(...res.values)
        if (res.unresolved) unresolved = true
    }
    return {values, unresolved}
}

/** Single integer value from a dictionary entry, following indirect references. */
function resolvePdfInt(value: PdfValue | undefined, objects: Map<number, PdfValue[]>): number | undefined {
    const {values, unresolved} = resolvePdfValues(value, objects)
    if (unresolved || values.length !== 1 || values[0]?.kind !== "int") return undefined
    return values[0].value
}

/** Candidate raw byte slices for a stream, matching pdf.js's indirect `/Length` resolution before `endstream` fallback. */
function pdfStreamSlices(stream: PdfStream, objects: Map<number, PdfValue[]>): Uint8Array[] {
    const lenVal = stream.dict.get("Length")
    if (lenVal?.kind === "ref") {
        const resolved = resolvePdfValues(lenVal, objects)
        const slices: Uint8Array[] = []
        const seen = new Set<number>()
        for (const v of resolved.values) {
            if (v.kind !== "int" || v.value < 0 || stream.dataStart + v.value > stream.bytes.length) continue
            if (endstreamAt(stream.raw, stream.dataStart + v.value, stream.raw.length) >= 0 && !seen.has(v.value)) {
                seen.add(v.value)
                slices.push(stream.bytes.subarray(stream.dataStart, stream.dataStart + v.value))
            }
        }
        if (slices.length > 0) return slices
    }
    return [stream.bytes.subarray(stream.dataStart, stream.dataEnd)]
}

/** Whether a FlateDecode `/DecodeParms` (or `/DP`) entry is safe: absent, null, or Predictor <= 1 (no `PredictorStream` row allocation). */
function isSafeFlateDecodeParms(rawDp: PdfValue | undefined, filterWasArray: boolean, objects: Map<number, PdfValue[]>): boolean {
    if (!rawDp) return true
    const resolved = resolvePdfValues(rawDp, objects)
    if (resolved.unresolved) return false
    for (const dp of resolved.values) {
        if (dp.kind === "null") continue
        if (filterWasArray && dp.kind === "array") {
            if (dp.items.length > 1) return false
            if (dp.items.length === 1 && !isSafeFlateDecodeParms(dp.items[0], false, objects)) return false
            continue
        }
        if (dp.kind !== "dict") return false
        const pred = dp.entries.get("Predictor")
        if (!pred) continue
        const predRes = resolvePdfValues(pred, objects)
        if (predRes.unresolved) return false
        for (const pv of predRes.values) {
            if (pv.kind === "null") continue
            if (pv.kind !== "int" || pv.value > 1) return false
        }
    }
    return true
}

type StreamFilterKind = {mode: "none"} | {mode: "flate"} | {mode: "unsupported"}

/** Resolves a stream's `/F` or `/Filter` entry: only uncompressed or single-stage FlateDecode without Predictor > 1 is allowed. */
function classifyStreamFilter(dict: Map<string, PdfValue>, objects: Map<number, PdfValue[]>): StreamFilterKind {
    const hasF = dict.has("F")
    const hasFilter = dict.has("Filter")
    const rawFilter = hasF ? dict.get("F") : dict.get("Filter")
    if (!rawFilter) return {mode: "none"}
    // Reject ambiguous streams carrying both /F and /Filter unless /F is null
    if (hasF && hasFilter && rawFilter.kind !== "null") return {mode: "unsupported"}
    const effective = hasF && rawFilter.kind === "null" && hasFilter ? dict.get("Filter") : rawFilter
    const resolved = resolvePdfValues(effective, objects)
    if (resolved.unresolved || resolved.values.length === 0) return {mode: "unsupported"}

    let mode: "none" | "flate" | undefined
    let anyArray = false
    for (const f of resolved.values) {
        let step: "none" | "flate"
        if (f.kind === "null") {
            step = "none"
        } else if (f.kind === "name") {
            if (f.value !== "FlateDecode" && f.value !== "Fl") return {mode: "unsupported"}
            step = "flate"
        } else if (f.kind === "array") {
            anyArray = true
            if (f.items.length === 0) {
                step = "none"
            } else if (f.items.length === 1) {
                const elem = resolvePdfValues(f.items[0], objects)
                if (elem.unresolved || elem.values.length === 0) return {mode: "unsupported"}
                if (elem.values.some((v) => v.kind !== "name" || (v.value !== "FlateDecode" && v.value !== "Fl"))) return {mode: "unsupported"}
                step = "flate"
            } else {
                return {mode: "unsupported"}
            }
        } else {
            return {mode: "unsupported"}
        }
        if (mode && mode !== step) return {mode: "unsupported"}
        mode = step
    }
    if (mode === "flate") {
        const hasDp = dict.has("DP")
        const hasDecodeParms = dict.has("DecodeParms")
        const rawDp = hasDp ? dict.get("DP") : dict.get("DecodeParms")
        if (hasDp && hasDecodeParms && rawDp?.kind !== "null") return {mode: "unsupported"}
        const effectiveDp = hasDp && rawDp?.kind === "null" && hasDecodeParms ? dict.get("DecodeParms") : rawDp
        if (!isSafeFlateDecodeParms(effectiveDp, anyArray, objects)) return {mode: "unsupported"}
        return {mode: "flate"}
    }
    return {mode: "none"}
}

type BoundedStreamDecode = {status: "ok"; data: Uint8Array; bytes: number} | {status: "too_complex"} | {status: "unsupported"} | {status: "zlib_error"}

/** Pre-decodes a PDF stream within per-stream and cumulative output budgets. */
function decodeBoundedPdfStream(stream: PdfStream, objects: Map<number, PdfValue[]>, inflatedSoFar: number, tryFlateWhenUnfiltered = false): BoundedStreamDecode {
    const filter = classifyStreamFilter(stream.dict, objects)
    if (filter.mode === "unsupported") return {status: "unsupported"}
    const slices = pdfStreamSlices(stream, objects)
    let lastData: Uint8Array = new Uint8Array(0)
    let bytesUsed = 0
    for (const slice of slices) {
        const remaining = MAX_PDF_INFLATED_BYTES - (inflatedSoFar + bytesUsed)
        if (filter.mode === "none") {
            if (tryFlateWhenUnfiltered && slice.byteLength > 0) {
                // ObjStm streams in minimal PDFs may omit /Filter while still carrying Flate data
                const limit = remaining <= 0 ? 1 : Math.min(MAX_PDF_STREAM_BYTES, remaining)
                try {
                    const inflated = inflateSync(slice, {maxOutputLength: limit})
                    if (inflated.byteLength > remaining) return {status: "too_complex"}
                    lastData = inflated
                    bytesUsed += inflated.byteLength
                    continue
                } catch (err: any) {
                    if (err?.code === "ERR_BUFFER_TOO_LARGE") return {status: "too_complex"}
                }
            }
            if (slice.byteLength > remaining) return {status: "too_complex"}
            lastData = slice
            bytesUsed += slice.byteLength
            continue
        }
        if (slice.byteLength === 0) {
            lastData = new Uint8Array(0)
            continue
        }
        const limit = remaining <= 0 ? 1 : Math.min(MAX_PDF_STREAM_BYTES, remaining)
        try {
            const inflated = inflateSync(slice, {maxOutputLength: limit})
            if (inflated.byteLength > remaining) return {status: "too_complex"}
            lastData = inflated
            bytesUsed += inflated.byteLength
        } catch (err: any) {
            if (err?.code === "ERR_BUFFER_TOO_LARGE") return {status: "too_complex"}
            return {status: "zlib_error"}
        }
    }
    return {status: "ok", data: lastData, bytes: bytesUsed}
}

function isObjStmDict(dict: Map<string, PdfValue>, objects: Map<number, PdfValue[]>): boolean {
    const typeRes = resolvePdfValues(dict.get("Type"), objects)
    if (typeRes.values.some((v) => v.kind === "name" && v.value === "ObjStm")) return true
    return dict.has("First") && dict.has("N")
}

/** Parses objects packed inside an inflated `/ObjStm` stream so `/EF` and indirect stream metadata there are visible before pdf.js runs. */
function parseObjStmObjects(dict: Map<string, PdfValue>, data: Uint8Array, objects: Map<number, PdfValue[]>, allStreams: PdfStream[]): "ok" | "invalid" | "nested_objstm" {
    const first = resolvePdfInt(dict.get("First"), objects)
    const count = resolvePdfInt(dict.get("N"), objects)
    if (first === undefined || count === undefined || first < 0 || count < 0 || first > data.byteLength) return "invalid"
    const raw = latin1.decode(data)
    const objNums: number[] = []
    const offsets: number[] = []
    let pos = 0
    for (let i = 0; i < count; i++) {
        pos = skipPdfWs(raw, pos, first)
        const numTok = readPdfToken(raw, pos, first)
        if (!/^\d+$/.test(numTok.token)) return "invalid"
        pos = skipPdfWs(raw, numTok.end, first)
        const offTok = readPdfToken(raw, pos, first)
        if (!/^\d+$/.test(offTok.token)) return "invalid"
        objNums.push(Number(numTok.token))
        offsets.push(Number(offTok.token))
        pos = offTok.end
    }
    const nestedStreams: PdfStream[] = []
    for (let i = 0; i < count; i++) {
        const start = first + offsets[i]!
        const end = i + 1 < count ? first + offsets[i + 1]! : data.byteLength
        if (start < first || end < start || end > data.byteLength) return "invalid"
        const parsed = readPdfValue(raw, data, start, nestedStreams, 0, end)
        if (!parsed) return "invalid"
        addPdfObject(objects, objNums[i]!, parsed.value)
    }
    for (const s of nestedStreams) {
        if (isObjStmDict(s.dict, objects)) return "nested_objstm"
        allStreams.push(s)
    }
    return "ok"
}

/** Collects every `/EF`-referenced embedded stream and every `/Type /EmbeddedFile` stream across all parsed PDF objects. */
function collectEmbeddedStreams(objects: Map<number, PdfValue[]>, trailers: Array<Map<string, PdfValue>>, allStreams: PdfStream[]): {streams: Set<PdfStream>; unresolvedEf: boolean} {
    const streams = new Set<PdfStream>()
    let unresolvedEf = false

    const walk = (value: PdfValue, depth: number) => {
        if (depth > MAX_PDF_PARSE_DEPTH) return
        if (value.kind === "array") {
            for (const item of value.items) walk(item, depth + 1)
            return
        }
        const entries = value.kind === "dict" ? value.entries : value.kind === "stream" ? value.dict : undefined
        if (!entries) return
        for (const [key, val] of entries) {
            if (key === "EF") {
                const efRes = resolvePdfValues(val, objects)
                if (efRes.unresolved) unresolvedEf = true
                let foundDict = false
                for (const ef of efRes.values) {
                    if (ef.kind === "null") continue
                    if (ef.kind !== "dict") {
                        unresolvedEf = true
                        continue
                    }
                    foundDict = true
                    for (const [efKey, efVal] of ef.entries) {
                        const targetRes = resolvePdfValues(efVal, objects)
                        const isPlatformKey = (PDF_EF_PLATFORM_KEYS as readonly string[]).includes(efKey)
                        if (targetRes.unresolved && isPlatformKey) unresolvedEf = true
                        let resolvedStream = false
                        for (const target of targetRes.values) {
                            if (target.kind === "stream") {
                                streams.add(target)
                                resolvedStream = true
                            }
                        }
                        if (isPlatformKey && !resolvedStream && efVal.kind !== "null") unresolvedEf = true
                    }
                }
                if (!foundDict && val.kind !== "null") unresolvedEf = true
            }
            walk(val, depth + 1)
        }
    }

    for (const versions of objects.values()) {
        for (const v of versions) walk(v, 0)
    }
    for (const t of trailers) walk({kind: "dict", entries: t}, 0)
    for (const s of allStreams) {
        const typeRes = resolvePdfValues(s.dict.get("Type"), objects)
        if (typeRes.values.some((v) => v.kind === "name" && v.value === "EmbeddedFile")) streams.add(s)
    }
    return {streams, unresolvedEf}
}

/** Parses top-level PDF objects, validates `/ObjStm` streams, and pre-bounds every embedded file stream before pdf.js decodes it. */
function preScanPdf(b: Uint8Array, raw: string): {result: ScanResult} | {preScan: PdfPreScan} {
    const objects = new Map<number, PdfValue[]>()
    const trailers: Array<Map<string, PdfValue>> = []
    const allStreams: PdfStream[] = []
    let malformed = false
    let pos = 0
    while (pos < raw.length) {
        pos = skipPdfWs(raw, pos, raw.length)
        if (pos >= raw.length) break
        const {token, end} = readPdfToken(raw, pos, raw.length)
        if (!token) {
            pos++
            continue
        }
        if (token === "trailer") {
            const afterTrailer = skipPdfWs(raw, end, raw.length)
            if (afterTrailer + 1 < raw.length && raw.charCodeAt(afterTrailer) === 0x3c && raw.charCodeAt(afterTrailer + 1) === 0x3c) {
                const parsed = readPdfValue(raw, b, afterTrailer, allStreams)
                if (parsed) {
                    if (parsed.value.kind === "dict") trailers.push(parsed.value.entries)
                    pos = parsed.end
                    continue
                }
                malformed = true
            }
            pos = end
            continue
        }
        if (/^\d+$/.test(token)) {
            const p2 = skipPdfWs(raw, end, raw.length)
            const t2 = readPdfToken(raw, p2, raw.length)
            if (/^\d+$/.test(t2.token)) {
                const p3 = skipPdfWs(raw, t2.end, raw.length)
                const t3 = readPdfToken(raw, p3, raw.length)
                if (t3.token === "obj") {
                    const objNum = Number(token)
                    const bodyPos = skipPdfWs(raw, t3.end, raw.length)
                    if (raw.startsWith("endobj", bodyPos) && isPdfBoundary(raw, bodyPos + 6, raw.length)) {
                        addPdfObject(objects, objNum, {kind: "null"})
                        pos = bodyPos + 6
                        continue
                    }
                    const parsed = readPdfValue(raw, b, bodyPos, allStreams)
                    if (parsed) {
                        addPdfObject(objects, objNum, parsed.value)
                        pos = parsed.end
                    } else {
                        malformed = true
                        pos = t3.end
                    }
                    continue
                }
            }
        }
        pos = end
    }

    const hasEncrypt =
        trailers.some((t) => t.has("Encrypt") && t.get("Encrypt")?.kind !== "null") ||
        allStreams.some((s) => {
            const typeRes = resolvePdfValues(s.dict.get("Type"), objects)
            return typeRes.values.some((v) => v.kind === "name" && v.value === "XRef") && s.dict.has("Encrypt") && s.dict.get("Encrypt")?.kind !== "null"
        })

    let streamsChecked = 0
    let inflatedBytes = 0
    let unvalidatedObjStm = false
    let unvalidatedEmbedded = false

    // Phase 1: Validate and inflate /ObjStm streams (objects inside them can hold active actions or /EF dicts)
    for (const stream of [...allStreams]) {
        if (!isObjStmDict(stream.dict, objects)) continue
        if (++streamsChecked > MAX_PDF_STREAMS) return {result: {rejected: "This PDF is too complex to be checked"}}
        const decoded = decodeBoundedPdfStream(stream, objects, inflatedBytes, true)
        if (decoded.status === "too_complex") return {result: {rejected: "This PDF is too complex to be checked"}}
        if (decoded.status === "unsupported") return {result: {rejected: "This PDF is damaged or not supported"}}
        if (decoded.status === "zlib_error") {
            unvalidatedObjStm = true
            continue
        }
        inflatedBytes += decoded.bytes
        if (PDF_ACTIVE_RE.test(unescapePdfNames(latin1.decode(decoded.data)))) return {result: {malicious: "active_content"}}
        const parsedObjStm = parseObjStmObjects(stream.dict, decoded.data, objects, allStreams)
        if (parsedObjStm === "nested_objstm") return {result: {rejected: "This PDF is too complex to be checked"}}
        if (parsedObjStm === "invalid") unvalidatedObjStm = true
    }

    // Phase 2: Pre-validate all embedded file streams before pdf.js can call getAttachmentContent()
    const {streams: embeddedStreams, unresolvedEf} = collectEmbeddedStreams(objects, trailers, allStreams)
    let validatedEmbeddedCount = 0
    for (const stream of embeddedStreams) {
        if (++streamsChecked > MAX_PDF_STREAMS) return {result: {rejected: "This PDF is too complex to be checked"}}
        const decoded = decodeBoundedPdfStream(stream, objects, inflatedBytes)
        if (decoded.status === "too_complex") return {result: {rejected: "This PDF is too complex to be checked"}}
        if (decoded.status === "unsupported") return {result: {rejected: "This PDF is damaged or not supported"}}
        if (decoded.status === "zlib_error") {
            // Encrypted PDFs may still fail with PasswordException in pdf.js; defer rejection until inspectPdf
            if (hasEncrypt) {
                unvalidatedEmbedded = true
                continue
            }
            return {result: {rejected: "This PDF is damaged or not supported"}}
        }
        inflatedBytes += decoded.bytes
        validatedEmbeddedCount++
    }

    return {preScan: {hasEncrypt, unvalidatedObjStm, unvalidatedEmbedded, unresolvedEf, malformed, validatedEmbeddedCount}}
}

async function scanPdf(b: Uint8Array): Promise<ScanResult> {
    const raw = latin1.decode(b)
    if (PDF_ACTIVE_RE.test(unescapePdfNames(raw))) return {malicious: "active_content"}
    const pre = preScanPdf(b, raw)
    if ("result" in pre) return pre.result
    let timer: ReturnType<typeof setTimeout> | undefined
    let task: PDFDocumentLoadingTask | undefined
    let timedOut = false
    try {
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                timedOut = true
                // Actually cancel the parse: without destroy pdf.js keeps running after the race is lost
                void task?.destroy().catch(() => {})
                reject(new Error("timeout"))
            }, PDF_TIMEOUT_MS)
        })
        return await Promise.race([
            inspectPdf(b, pre.preScan, (t) => {
                task = t
                if (timedOut) void t.destroy().catch(() => {})
            }),
            timeout
        ])
    } catch (err: any) {
        if (err?.name === "PasswordException") return {rejected: "Password protected files can't be checked and are not accepted"}
        return {rejected: "This PDF is damaged or not supported"}
    } finally {
        clearTimeout(timer)
    }
}

// Cached like unpdf does it
let wasmCompilable: boolean | undefined
function canCompileWasm(): boolean {
    if (wasmCompilable === undefined)
        try {
            new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
            wasmCompilable = true
        } catch {
            wasmCompilable = false
        }
    return wasmCompilable
}

/** The pdf.js loading task with the same options as unpdf's getDocumentProxy, so a timeout can cancel the parse while the document is still loading. */
async function pdfLoadingTask(data: Uint8Array, options: DocumentInitParameters): Promise<PDFDocumentLoadingTask> {
    const {getDocument} = await getResolvedPDFJS()
    let nodeDefaults: DocumentInitParameters = {}
    try {
        const nodeProcess = globalThis.process as any
        const {dirname, join} = nodeProcess.getBuiltinModule("node:path")
        const {fileURLToPath} = nodeProcess.getBuiltinModule("node:url")
        const pdfjsDir = dirname(fileURLToPath(import.meta.resolve("pdfjs-dist/package.json")))
        nodeDefaults = {
            useSystemFonts: false,
            standardFontDataUrl: `${join(pdfjsDir, "standard_fonts")}/`,
            cMapUrl: `${join(pdfjsDir, "cmaps")}/`,
            cMapPacked: true,
            wasmUrl: `${join(pdfjsDir, "wasm")}/`
        }
    } catch {}
    return getDocument({data, useSystemFonts: true, useWasm: canCompileWasm(), ...nodeDefaults, ...options})
}

/** Scripts and attachments as the PDF parser sees them. */
async function inspectPdf(b: Uint8Array, preScan: PdfPreScan, onTask: (task: PDFDocumentLoadingTask) => void): Promise<ScanResult> {
    // pdf.js may detach the buffer it receives
    const task = await pdfLoadingTask(b.slice(), {maxImageSize: 16_777_216})
    try {
        onTask(task)
        const pdf: PDFDocumentProxy = await task.promise
        if (await pdf.getJSActions()) return {malicious: "active_content"}
        const attachments = await pdf.getAttachments()
        if (attachments && attachments.size > 0) {
            if (attachments.size > MAX_PDF_STREAMS) return {rejected: "This PDF is too complex to be checked"}
            for (const [, a] of attachments) {
                if (isBlockedUploadExtension(uploadExtension(String(a.filename ?? "")))) return {malicious: "active_content"}
            }
            // Never let pdf.js call stream.getBytes() unboundedly unless every embedded stream was pre-validated
            const needsDecode = [...attachments.values()].some((a) => !a.content)
            if (needsDecode && (preScan.hasEncrypt || preScan.unvalidatedObjStm || preScan.unvalidatedEmbedded || preScan.unresolvedEf || preScan.malformed || preScan.validatedEmbeddedCount === 0)) {
                return {rejected: "This PDF is damaged or not supported"}
            }
            let totalBytes = 0
            for (const [id, a] of attachments) {
                const content = a.content ?? (await pdf.getAttachmentContent(id))
                if (!content) return {rejected: "This PDF is damaged or not supported"}
                totalBytes += content.byteLength
                if (totalBytes > MAX_PDF_INFLATED_BYTES) return {rejected: "This PDF is too complex to be checked"}
                if (isExecutable(content)) return {malicious: "active_content"}
            }
        }
        return {kind: "pdf", mime: "application/pdf"}
    } finally {
        await task.destroy().catch(() => {})
    }
}

// ---------- images ----------

function imageMime(b: Uint8Array): string | undefined {
    if (startsWith(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png"
    if (startsWith(b, 0xff, 0xd8, 0xff)) return "image/jpeg"
    const head = latin1.decode(b.subarray(0, 12))
    if (/^GIF8[79]a/.test(head)) return "image/gif"
    return head.startsWith("RIFF") && head.endsWith("WEBP") ? "image/webp" : undefined
}

function scanImage(b: Uint8Array, mime: string, raw: string): ScanResult {
    // Polyglots: an image that is also a web page, script or archive
    if (/<script[\s>]|<\?php|<!doctype html|<html[\s>]/i.test(raw)) return {malicious: "active_content"}
    if (zipEntries(b)?.length) return {malicious: "archive"}
    const size = imageSize(b)
    if (!size?.width || !size.height) return {rejected: "This image is damaged or not supported"}
    if (Math.max(size.width, size.height) > MAX_IMAGE_SIDE || size.width * size.height > MAX_IMAGE_PIXELS) return {rejected: "This image has too many pixels"}
    return {kind: "image", mime}
}

// ---------- scan ----------

/** Checks an uploaded file. The name must already be allowed by the settings (extension). */
export async function scanUpload(name: string, b: Uint8Array): Promise<ScanResult> {
    const ext = uploadExtension(name)
    if (isDeceptiveName(name)) return {malicious: "disguised_name"}
    if (isExecutable(b)) return {malicious: "executable"}
    const raw = latin1.decode(b)
    if (raw.slice(0, 4096).includes(EICAR)) return {malicious: "malware"}
    if (hasEmbeddedProgram(raw)) return {malicious: "executable"}
    if (hasHiddenInstructions(name.replace(/[._-]+/g, " "))) return {malicious: "hidden_instructions"}

    const mismatch = {rejected: `This is not a valid .${ext} file`}
    const image = imageMime(b)
    // Images saved with another image extension are common and harmless
    if (UPLOAD_IMAGE_EXTENSIONS.includes(ext) || image) return image && UPLOAD_IMAGE_EXTENSIONS.includes(ext) ? scanImage(b, image, raw) : mismatch
    const isPdf = startsWith(b, 0x25, 0x50, 0x44, 0x46, 0x2d)
    if (ext === "pdf" || isPdf) return ext === "pdf" && isPdf ? scanPdf(b) : mismatch

    const packed = sniffPacked(b)
    if (OFFICE_MIMES[ext]) {
        if (isCompoundFile(b)) return {rejected: "Password protected files can't be checked and are not accepted"}
        if (packed !== "zip") return mismatch
        const zip = scanZip(b, false)
        if (!("files" in zip)) return zip
        if (!zip.names.includes("[Content_Types].xml") || !zip.names.some((n) => n.startsWith(OFFICE_MAIN_PART[ext]!))) return mismatch
        const threat = officeThreat(zip.files)
        return threat ? {malicious: threat} : {kind: "office", mime: OFFICE_MIMES[ext]!}
    }
    if (packed === "zip" || ext === "zip") {
        if (packed !== "zip" || ext !== "zip") return mismatch
        const zip = scanZip(b, true)
        return "files" in zip ? {kind: "other", mime: "application/zip"} : zip
    }
    if (packed || OPAQUE_ARCHIVE_EXTENSIONS.has(ext)) return {rejected: "This type of archive can't be checked and is not accepted"}
    if (isCompoundFile(b)) {
        if (!["doc", "xls", "ppt"].includes(ext)) return mismatch
        if (["_VBA_PROJECT", "Ole10Native"].some((s) => utf16Includes(b, s))) return {malicious: "active_content"}
        return utf16Includes(b, "EncryptedPackage") ? {rejected: "Password protected files can't be checked and are not accepted"} : {kind: "other", mime: "application/octet-stream"}
    }

    const text = decodeText(b)
    if (text === undefined) return TEXT_EXTENSIONS.has(ext) ? mismatch : {kind: "other", mime: "application/octet-stream"}
    // Spreadsheet formulas that start a program
    if (/(?:^|[,;\t"'\r\n])\s*[=+\-@][^\r\n,;\t]{0,40}\b(?:cmd|powershell|mshta|rundll32|regsvr32|wscript|cscript|msexcel)(?:\.exe)?\s*\|/im.test(text)) return {malicious: "active_content"}
    // RTF objects and templates are fetched or run by Word
    if (/^\s*\{\\rt/.test(text)) return /\\objdata|\\objupdate|\\objautlink|\\\*\\template/i.test(text) ? {malicious: "active_content"} : {kind: "other", mime: "application/octet-stream"}
    return {kind: "text", mime: ext === "csv" ? "text/csv" : "text/plain", text}
}
