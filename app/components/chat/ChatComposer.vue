<script setup lang="ts">
import {ArrowUp, File as FileIcon, Paperclip, X} from "lucide-vue-next"

/** A file waiting to be sent with the next message. */
interface ComposerChip {
    id: string
    name: string
    size: number
    status: "uploading" | "ready"
}

const props = withDefaults(
    defineProps<{
        placeholder?: string
        disabled?: boolean
        busy?: boolean
        max?: number
        hint?: string
        /** Visitors may attach files: paperclip, drag-and-drop and paste */
        canAttach?: boolean
        accept?: string
        chips?: ComposerChip[]
    }>(),
    {max: 2000, chips: () => []}
)
const emit = defineEmits<{send: [content: string]; attach: [files: File[]]; removeChip: [id: string]}>()
const text = defineModel<string>({default: ""})

const el = ref<HTMLTextAreaElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const uploading = computed(() => props.chips.some((c) => c.status === "uploading"))
const hasReady = computed(() => props.chips.some((c) => c.status === "ready"))
const canSend = computed(() => !props.disabled && !props.busy && !uploading.value && (!!text.value.trim() || hasReady.value))
const showCounter = computed(() => text.value.length > props.max * 0.85)

function pickFiles() {
    fileInput.value?.click()
}

function onPick(e: Event) {
    const input = e.target as HTMLInputElement
    const files = [...(input.files ?? [])]
    input.value = ""
    if (files.length) emit("attach", files)
}

// Only file drags are intercepted: dragged text must drop into the textarea as usual
function onDragover(e: DragEvent) {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault()
}

function onDrop(e: DragEvent) {
    if (!e.dataTransfer?.types.includes("Files")) return
    // A file drop must never open the file in the browser
    e.preventDefault()
    if (!props.canAttach) return
    const files = [...(e.dataTransfer?.files ?? [])]
    if (files.length) emit("attach", files)
}

function onPaste(e: ClipboardEvent) {
    if (!props.canAttach) return
    // Cells copied from Excel/Word/Docs carry a file AND text: the text paste must win
    const types = e.clipboardData?.types ?? []
    if (types.includes("text/plain") || types.includes("text/html")) return
    const files = [...(e.clipboardData?.files ?? [])]
    if (!files.length) return
    e.preventDefault()
    emit("attach", files)
}

function resize() {
    const t = el.value
    if (!t) return
    t.style.height = "auto"
    t.style.height = `${Math.min(t.scrollHeight, 150)}px`
}
watch(text, () => nextTick(resize))

function submit() {
    if (!canSend.value) return
    emit("send", text.value.trim())
}

function onKeydown(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        submit()
    }
}

defineExpose({focus: () => el.value?.focus()})
</script>

<template>
    <div v-if="chips.length" class="chips">
        <span v-for="chip in chips" :key="chip.id" class="chip" :class="{uploading: chip.status === 'uploading'}">
            <span v-if="chip.status === 'uploading'" class="spin" aria-hidden="true" />
            <FileIcon v-else :size="12" aria-hidden="true" />
            <span class="chip-name">{{ chip.name }}</span>
            <span class="chip-size">{{ formatBytes(chip.size) }}</span>
            <button type="button" class="chip-remove" :aria-label="`Remove ${chip.name}`" @click="emit('removeChip', chip.id)"><X :size="12" /></button>
        </span>
    </div>
    <form class="composer" :class="{disabled}" @submit.prevent="submit" @dragover="onDragover" @drop="onDrop">
        <label class="sr-only" for="rp-input">Your message</label>
        <textarea id="rp-input" ref="el" v-model="text" rows="1" :maxlength="max" :placeholder="placeholder" :disabled="disabled" enterkeyhint="send" autocomplete="off" @keydown="onKeydown" @paste="onPaste" />
        <div class="side">
            <span v-if="showCounter" class="counter" :class="{full: text.length >= max}">{{ text.length }}/{{ max }}</span>
            <template v-if="canAttach">
                <input ref="fileInput" type="file" multiple class="sr-only" tabindex="-1" aria-hidden="true" :accept="accept" @change="onPick" />
                <button type="button" class="attach" aria-label="Attach files" :disabled="disabled" @click="pickFiles"><Paperclip :size="17" /></button>
            </template>
            <button type="submit" class="send" :disabled="!canSend" :aria-label="busy ? 'Waiting for reply' : 'Send message'">
                <span v-if="busy" class="spin" aria-hidden="true" />
                <ArrowUp v-else :size="18" :stroke-width="2.4" />
            </button>
        </div>
    </form>
    <p v-if="hint" class="hint">{{ hint }}</p>
</template>

<style scoped>
.composer {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    padding: 6px 6px 6px 14px;
    background: var(--c-surface);
    border: 1px solid var(--c-border);
    border-radius: var(--c-r-composer);
    box-shadow: var(--c-shadow);
    backdrop-filter: var(--c-blur, none);
    transition:
        border-color 0.15s,
        box-shadow 0.15s;
}
.composer:focus-within {
    border-color: var(--c-highlight);
    box-shadow: var(--c-ring);
}
.composer.disabled {
    opacity: 0.6;
}
textarea {
    flex: 1;
    min-width: 0;
    resize: none;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--c-text);
    font-size: 15px;
    line-height: 1.45;
    padding: 8px 0;
    max-height: 150px;
    min-height: 38px;
}
textarea::placeholder {
    color: var(--c-dim);
}
textarea:focus-visible {
    border-radius: 6px;
    box-shadow: none;
}
@media (pointer: coarse) {
    textarea {
        font-size: 16px;
    }
}
@container (max-height: 240px) {
    textarea {
        max-height: max(38px, 25cqh);
    }
}
.side {
    display: flex;
    align-items: center;
    gap: 8px;
}
.counter {
    font-size: 11px;
    color: var(--c-dim);
    font-variant-numeric: tabular-nums;
}
.counter.full {
    color: #f87171;
}
.send {
    width: 38px;
    height: 38px;
    border-radius: var(--c-r-send, var(--c-r-icon));
    border: 0;
    display: grid;
    place-items: center;
    background: var(--c-accent);
    color: var(--c-accent-ink);
    transition:
        transform 0.12s var(--ease),
        opacity 0.15s;
}
.send:hover:not(:disabled) {
    transform: translateY(-1px);
}
.send:active:not(:disabled) {
    transform: scale(0.94);
}
.send:disabled {
    opacity: 0.35;
    cursor: not-allowed;
}
.spin {
    width: 16px;
    height: 16px;
    border-radius: 50%;
    border: 2px solid currentColor;
    border-right-color: transparent;
    animation: rp-spin 0.7s linear infinite;
}
@keyframes rp-spin {
    to {
        transform: rotate(360deg);
    }
}
.attach {
    width: 34px;
    height: 34px;
    border-radius: var(--c-r-icon, 10px);
    border: 0;
    display: grid;
    place-items: center;
    background: transparent;
    color: var(--c-dim);
    transition:
        color 0.15s,
        background 0.15s;
}
.attach:hover:not(:disabled) {
    color: var(--c-text);
    background: var(--c-highlight-soft);
}
.attach:disabled {
    opacity: 0.35;
    cursor: not-allowed;
}
.chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0 2px 6px;
}
.chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    padding: 4px 6px 4px 8px;
    border-radius: 99px;
    font-size: 12px;
    background: var(--c-surface);
    border: 1px solid var(--c-border);
    color: var(--c-text);
}
.chip.uploading {
    color: var(--c-dim);
}
.chip .spin {
    width: 11px;
    height: 11px;
    border-width: 1.5px;
}
.chip-name {
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.chip-size {
    color: var(--c-dim);
    font-size: 11px;
    flex-shrink: 0;
}
.chip-remove {
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--c-dim);
    flex-shrink: 0;
}
.chip-remove:hover {
    color: var(--c-text);
    background: var(--c-highlight-soft);
}
.hint {
    margin: 6px 4px 0;
    font-size: 11.5px;
    color: var(--c-dim);
    text-align: center;
}
.sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
}
@media (prefers-reduced-motion: reduce) {
    .spin {
        animation-duration: 2s;
    }
}
</style>
