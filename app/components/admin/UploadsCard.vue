<script setup lang="ts">
import {FileUp} from "@lucide/vue"
import {
    parseUploadExtensions,
    UPLOAD_DISCARD_MAX_DAYS,
    UPLOAD_DOCUMENT_EXTENSIONS,
    UPLOAD_IMAGE_EXTENSIONS,
    UPLOAD_MAX_FILES_LIMIT,
    UPLOAD_MAX_MB_LIMIT,
    UPLOAD_PRESET_LABELS,
    UPLOAD_PRESETS,
    uploadExtensionIssue,
    type UploadDiscard,
    type UploadPreset
} from "#shared/utils/uploads"

/** The upload fields of the Global Settings form, edited in place. */
interface UploadsForm {
    uploadsEnabled: boolean
    uploadPreset: UploadPreset
    uploadExtensionsText: string
    uploadMaxMb: number | string
    uploadMaxFiles: number | string
    uploadCheckModel: string
    uploadDiscard: UploadDiscard
    uploadDiscardDays: number | string
    uploadR2Endpoint: string
    uploadR2Bucket: string
    uploadR2AccessKeyId: string
    uploadR2SecretAccessKey: string
    /** Models that apply while no upload check model is chosen */
    decisionModel: string
    defaultModel: string
}

const props = defineProps<{
    form: UploadsForm
    errors: Partial<Record<string, string>>
    /** The saved settings (for the secret placeholder and the remove-bucket button) */
    settings: {hasUploadR2SecretAccessKey: boolean; uploadR2Endpoint: string; uploadR2Bucket: string}
}>()
const emit = defineEmits<{removeBucket: []}>()

const presetOptions = UPLOAD_PRESETS.map((value) => ({value, label: UPLOAD_PRESET_LABELS[value]}))
const discardOptions = [
    {value: "ended", label: "When the conversation ends"},
    {value: "days", label: "After a number of days"},
    {value: "never", label: "Never"}
]

/** Extensions of the picked preset, or the special meaning of "Everything" and "None". */
const presetHint = computed(() => {
    const f = props.form
    if (f.uploadPreset === "images") return UPLOAD_IMAGE_EXTENSIONS.map((e) => `.${e}`).join(", ")
    if (f.uploadPreset === "images_documents") return [...UPLOAD_IMAGE_EXTENSIONS, ...UPLOAD_DOCUMENT_EXTENSIONS].map((e) => `.${e}`).join(", ")
    if (f.uploadPreset === "everything") return "Any file type except programs, scripts and other files that can run code"
    if (f.uploadPreset === "none") return "Visitors can't upload files"
    const extensions = parseUploadExtensions(f.uploadExtensionsText).filter((e) => !uploadExtensionIssue(e))
    return extensions.length ? extensions.map((e) => `.${e}`).join(", ") : "No extensions yet"
})
</script>

<template>
    <UiCard>
        <template #header>
            <div class="row" style="--gap: 8px">
                <FileUp :size="16" class="dim" />
                <h2 class="card-title">Chat file uploads</h2>
            </div>
        </template>
        <div class="stack" style="--gap: 16px">
            <UiToggle v-model="form.uploadsEnabled" label="Allow visitors to upload files" description="Visitors can attach files to their chat messages. Every file is checked before it is stored or shown to the assistant." />
            <template v-if="form.uploadsEnabled">
                <UiSelect v-model="form.uploadPreset" label="Allowed file types" :options="presetOptions" :hint="presetHint" />
                <UiInput
                    v-if="form.uploadPreset === 'custom'"
                    v-model="form.uploadExtensionsText"
                    label="Extensions"
                    :error="errors.uploadExtensionsText"
                    hint="Comma or space separated, e.g. png, jpg, pdf. Extensions of files that can run code are never allowed."
                    placeholder="png, jpg, pdf"
                />
                <UiInput v-model.number="form.uploadMaxMb" type="number" :min="0.1" :max="UPLOAD_MAX_MB_LIMIT" step="0.1" label="Maximum file size (MB)" :error="errors.uploadMaxMb" />
                <UiInput
                    v-model.number="form.uploadMaxFiles"
                    type="number"
                    :min="1"
                    :max="UPLOAD_MAX_FILES_LIMIT"
                    label="Files the assistant reads per conversation"
                    :error="errors.uploadMaxFiles"
                    hint="Further files are passed on to the team, and the chat is escalated."
                />
                <AdminModelPicker
                    v-model="form.uploadCheckModel"
                    label="Upload check model"
                    :default-model="form.decisionModel || form.defaultModel"
                    hint="Checks files for instructions that try to manipulate the assistant. Pick a fast model that can see images: they are then checked while they are transcribed. Pick the default model to use the decision model."
                />
                <UiSelect v-model="form.uploadDiscard" label="Delete uploaded files" :options="discardOptions" />
                <UiInput v-if="form.uploadDiscard === 'days'" v-model.number="form.uploadDiscardDays" type="number" :min="1" :max="UPLOAD_DISCARD_MAX_DAYS" label="Delete after (days)" :error="errors.uploadDiscardDays" />
                <div class="bucket">
                    <p class="small strong">Cloudflare R2 bucket</p>
                    <p class="tiny dim">
                        Optional. Fill in all four fields to use a bucket. Without a bucket, files are stored in the temp folder of the server that received them. With separate admin and chat servers, the team can only download files from a bucket.
                    </p>
                    <UiInput v-model="form.uploadR2Endpoint" label="S3 API endpoint" inputmode="url" autocomplete="off" placeholder="https://ACCOUNT-ID.r2.cloudflarestorage.com" />
                    <UiInput v-model="form.uploadR2Bucket" label="Bucket name" autocomplete="off" />
                    <UiInput v-model="form.uploadR2AccessKeyId" label="Access key ID" autocomplete="off" />
                    <UiInput v-model="form.uploadR2SecretAccessKey" secret label="Secret access key" :placeholder="settings.hasUploadR2SecretAccessKey ? 'Saved, leave empty to keep' : ''" hint="The bucket is tested when it is saved.">
                        <template v-if="settings.uploadR2Endpoint || settings.uploadR2Bucket" #aside>
                            <button type="button" class="link-btn tiny" @click="emit('removeBucket')">Remove bucket</button>
                        </template>
                    </UiInput>
                </div>
            </template>
        </div>
    </UiCard>
</template>

<style scoped>
.card-title {
    font-size: 15px;
}
.link-btn {
    background: none;
    border: 0;
    padding: 0;
    color: var(--accent);
}
.bucket {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding-top: 16px;
    border-top: 1px solid var(--border);
}
.bucket > p {
    margin: 0;
}
</style>
