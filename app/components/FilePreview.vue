<script setup lang="ts">
import {Download, X} from "@lucide/vue"
import {uploadPreviewType} from "#shared/utils/uploads"

// Shows a visitor's upload in a dialog, on the dashboard and in the chat. The server only sends files as downloads:
// the preview is built here, with a type from a fixed list, so a file can never run as a page of this site.
const props = defineProps<{name: string; size: number; url: string; headers?: Record<string, string>}>()
const emit = defineEmits<{close: []}>()

/** Longer text files are cut, the download has everything */
const MAX_TEXT_CHARS = 200_000

const dialog = ref<HTMLDialogElement>()
const type = uploadPreviewType(props.name) ?? ""
const kind = type.split("/")[0]
const src = ref("")
const text = ref("")
const error = ref("")
const loading = ref(true)
const aborter = new AbortController()

/** UTF-8, UTF-16 with a byte order mark or Windows-1252, as accepted by the upload checks. */
function decode(bytes: ArrayBuffer): string {
    const [a, b] = new Uint8Array(bytes)
    if (a === 0xff && b === 0xfe) return new TextDecoder("utf-16le").decode(bytes)
    if (a === 0xfe && b === 0xff) return new TextDecoder("utf-16be").decode(bytes)
    try {
        return new TextDecoder("utf-8", {fatal: true}).decode(bytes)
    } catch {
        return new TextDecoder("windows-1252").decode(bytes)
    }
}

onMounted(async () => {
    dialog.value?.showModal()
    try {
        const res = await fetch(props.url, {headers: props.headers, signal: aborter.signal})
        if (!res.ok) throw new Error(res.status === 404 ? "This file is no longer available" : "The file could not be loaded")
        const bytes = await res.arrayBuffer()
        if (aborter.signal.aborted) return
        src.value = URL.createObjectURL(new Blob([bytes], {type}))
        if (kind === "text") {
            const full = decode(bytes)
            text.value = full.length > MAX_TEXT_CHARS ? `${full.slice(0, MAX_TEXT_CHARS)}…` : full
        } else if (type === "application/pdf" && navigator.pdfViewerEnabled === false) {
            error.value = "This browser can't show PDF files, download it instead"
        }
    } catch (err) {
        if (!aborter.signal.aborted) error.value = err instanceof Error && !(err instanceof TypeError) ? err.message : "The file could not be loaded"
    } finally {
        loading.value = false
    }
})
onBeforeUnmount(() => {
    aborter.abort()
    if (src.value) URL.revokeObjectURL(src.value)
})
</script>

<template>
    <dialog ref="dialog" class="preview" :aria-label="name" @close="emit('close')" @click.self="dialog?.close()">
        <div class="inner">
            <header class="head">
                <p class="name" :title="name">{{ name }}</p>
                <span class="size">{{ formatBytes(size) }}</span>
                <a v-if="src" class="action" :href="src" :download="name" aria-label="Download" title="Download"><Download :size="17" /></a>
                <button class="action" type="button" aria-label="Close" title="Close" @click="dialog?.close()"><X :size="18" /></button>
            </header>
            <div class="content">
                <p v-if="loading" class="note" role="status">Loading…</p>
                <p v-else-if="error" class="note" role="alert">{{ error }}</p>
                <img v-else-if="kind === 'image'" :src="src" :alt="name" @error="error = 'This image can\'t be shown'" />
                <iframe v-else-if="type === 'application/pdf'" :src="src" :title="name" />
                <video v-else-if="kind === 'video'" :src="src" controls playsinline @error="error = 'This video can\'t be played'" />
                <audio v-else-if="kind === 'audio'" :src="src" controls @error="error = 'This audio file can\'t be played'" />
                <pre v-else tabindex="0">{{ text }}</pre>
            </div>
        </div>
    </dialog>
</template>

<style scoped>
/* Colors of the chat theme (--c-*) or else of the dashboard */
.preview {
    width: fit-content;
    min-width: min(420px, calc(100vw - 24px));
    max-width: min(1000px, calc(100vw - 24px));
    max-height: calc(100dvh - 24px);
    padding: 0;
    overflow: hidden;
    border: 1px solid var(--c-border, var(--border));
    border-radius: 14px;
    background: var(--c-bg, var(--bg-elev));
    color: var(--c-text, var(--text));
}
.preview::backdrop {
    background: rgb(4 5 8 / 0.7);
    backdrop-filter: blur(4px);
}
.inner {
    display: flex;
    flex-direction: column;
    max-height: calc(100dvh - 26px);
}
.head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 8px 8px 16px;
    border-bottom: 1px solid var(--c-border, var(--border));
}
.name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 14px;
    font-weight: 600;
}
.size {
    flex-shrink: 0;
    font-size: 12px;
    color: var(--c-muted, var(--text-muted));
}
.action {
    display: grid;
    place-items: center;
    flex-shrink: 0;
    width: 40px;
    height: 40px;
    padding: 0;
    border: 0;
    border-radius: 9px;
    background: none;
    color: var(--c-muted, var(--text-muted));
}
.action:hover {
    background: var(--c-surface-2, var(--surface-2));
    color: var(--c-text, var(--text));
}
.content {
    display: grid;
    flex: 1;
    min-height: 0;
    place-items: center;
    overflow: auto;
}
.content img,
.content video {
    max-height: calc(100dvh - 84px);
    object-fit: contain;
}
.content iframe {
    width: min(998px, calc(100vw - 26px));
    height: calc(100dvh - 84px);
    border: 0;
    background: #fff;
}
.content audio {
    width: calc(100% - 32px);
    margin: 24px 16px;
}
.content pre {
    width: 100%;
    margin: 0;
    padding: 16px;
    font-family: var(--font-mono);
    font-size: 12.5px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}
.note {
    padding: 40px 24px;
    text-align: center;
    font-size: 14px;
    color: var(--c-muted, var(--text-muted));
}
</style>
