<script setup lang="ts">
import {Activity, ArrowDown, Cpu, Database, FolderKanban, RefreshCw, Settings2, Sparkles} from "@lucide/vue"
import {aiProviderInfo, EMBEDDING_PROVIDER_NAMES, splitModelId, type AiProviderId} from "#shared/utils/ai-providers"
import {adminSignInHealth} from "#shared/utils/sign-in"

interface EnabledProvider {
    id: AiProviderId
    name: string
    embeddings: boolean
    verified: boolean
}

interface UsageTotals {
    calls: number
    failures: number
    promptTokens: number
    completionTokens: number
    cost: number
    costReports: number
}

interface SystemStats {
    db: {name: string; dataSize: number; storageSize: number; indexSize: number; collections: number; objects: number}
    collections: Array<{name: string; count: number; size: number; storageSize: number; indexSize: number}>
    vectorMode: "atlas" | "fallback" | "unknown"
    embeddingModel: string
    embeddingDimensions: number
    embedding: {model: string; total: number; current: number}
    perProject: Array<{projectId: string; title: string; chunks: number; documents: number; sessions: number; messages: number; estimatedBytes: number}>
    usageByModel: Array<UsageTotals & {model: string; purposes: Array<UsageTotals & {purpose: string}>}>
    /** The usage query failed: usageByModel is empty but not because nothing was used */
    usageError: boolean
    /** Days usage covers (older AI call records are deleted), 0 when it covers all time */
    usageRetentionDays: number
    config: {
        aiProvider: boolean
        embeddingProvider: boolean
        aiProviders: EnabledProvider[]
        smtp: boolean
        google: boolean
        microsoft: boolean
        googleDrive: string | null
        adminUrl: string
        chatUrl: string
    }
    scheduler: {queued: number; syncing: number; errors: number; idle?: number; nextDue?: string}
}

const {isAdmin} = useMe()
if (!isAdmin.value) await navigateTo("/admin", {replace: true})
useHead({title: "System · RAGPulse"})

const {data, error, status, refresh} = useFetch<SystemStats>("/api/system/stats", {lazy: true, server: false, immediate: isAdmin.value})

const collections = computed(() => [...(data.value?.collections ?? [])].sort((a, b) => b.storageSize + b.indexSize - (a.storageSize + a.indexSize)))
const maxProjectBytes = computed(() => Math.max(1, ...(data.value?.perProject.map((p) => p.estimatedBytes) ?? [1])))
const maxCollectionBytes = computed(() => Math.max(1, ...collections.value.map((c) => c.storageSize + c.indexSize)))

type UsageSort = "calls" | "tokens" | "cost"
type ModelUsage = SystemStats["usageByModel"][number]

const usageWindow = computed(() => {
    const days = data.value?.usageRetentionDays ?? 0
    return days > 0 ? `last ${days} day${days === 1 ? "" : "s"}` : ""
})

const purposeLabels: Record<string, string> = {
    "Chat.answer": "Chat answers",
    "Chat.detectLanguage": "Language detection",
    "Chat.translate": "Translations",
    "Faqs.embed": "FAQ embeddings",
    "Faqs.parse": "FAQ parsing",
    "Ingest.embed": "Source embeddings",
    "Ingest.reembed": "Re-embedding",
    "Ingest.summarizeFile": "Code summaries",
    "Ingest.summarizeRepository": "Repository summaries",
    "Ingest.transcribe": "Source transcription",
    "Questions.classify": "Question classification",
    "Questions.dedupe": "Question deduplication",
    "Questions.draft": "Answer drafts",
    "Questions.extract": "Question extraction",
    "Search.embed": "Search embeddings",
    "Session.learn": "FAQ learning",
    "Settings.testEmbedding": "Embedding model tests",
    "Uploads.guard": "Upload checks",
    "Uploads.vision": "Upload transcription and checks"
}

const usageSorts: Array<{id: UsageSort; label: string}> = [
    {id: "calls", label: "Calls"},
    {id: "tokens", label: "Tokens"},
    {id: "cost", label: "Cost"}
]
const usageSort = ref<UsageSort>("calls")
const usageValue: Record<UsageSort, (u: ModelUsage) => number> = {
    calls: (u) => u.calls,
    tokens: (u) => u.promptTokens + u.completionTokens,
    cost: (u) => u.cost
}
const usageRows = computed(() => {
    const value = usageValue[usageSort.value]
    return [...(data.value?.usageByModel ?? [])].sort((a, b) => value(b) - value(a) || b.calls - a.calls || a.model.localeCompare(b.model))
})
const usageMax = computed(() => Math.max(Number.EPSILON, ...usageRows.value.map(usageValue[usageSort.value])))
/** Bar segments of a model, as percentages of the top model: tokens split into input and output */
function usageBars(u: ModelUsage): Array<{kind: string; width: number}> {
    const max = usageMax.value
    if (usageSort.value === "tokens") {
        return [
            {kind: "input", width: (u.promptTokens / max) * 100},
            {kind: "output", width: (u.completionTokens / max) * 100}
        ]
    }
    return [{kind: usageSort.value, width: (usageValue[usageSort.value](u) / max) * 100}]
}
const sortState = (id: UsageSort) => (usageSort.value === id ? "descending" : "none")

// Radio-group keyboard behaviour for the sort buttons: one tab stop, arrow keys move and select
const usageSortButtons = ref<HTMLButtonElement[]>([])
function onUsageSortKeydown(e: KeyboardEvent, index: number) {
    const n = usageSorts.length
    let next: number
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (index + 1) % n
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (index - 1 + n) % n
    else if (e.key === "Home") next = 0
    else if (e.key === "End") next = n - 1
    else return
    e.preventDefault()
    usageSort.value = usageSorts[next]!.id
    usageSortButtons.value[next]?.focus()
}

/** Splits a stored model id into its display name and optional provider name. */
function modelLabel(id: string): {name: string; provider: string} {
    const {provider, model} = splitModelId(id)
    return {name: model, provider: provider ? aiProviderInfo(provider).name : ""}
}

const checks = computed(() => {
    const c = data.value?.config
    if (!c) return []
    const embeddingProviders = c.aiProviders
        .filter((p) => p.embeddings)
        .map((p) => p.name)
        .join(", ")
    return [
        {
            label: "AI providers",
            ok: c.aiProvider,
            level: c.aiProvider ? "ok" : "err",
            hint: "Enable an AI provider in Global Settings → AI Providers, chat and indexing will fail without one.",
            providers: c.aiProviders
        },
        {
            label: "Embeddings",
            ok: c.embeddingProvider,
            level: c.embeddingProvider ? "ok" : "err",
            hint: c.embeddingProvider ? `Available via ${embeddingProviders}.` : `No enabled provider has embedding models, so knowledge can't be indexed or searched. Enable ${EMBEDDING_PROVIDER_NAMES}.`
        },
        {
            label: "SMTP email",
            ok: c.smtp,
            level: c.smtp ? "ok" : "warn",
            hint: c.smtp ? "Escalations, replies and invites are emailed." : "Set RAG_smtp_pass (or CLOUDFLARE_API_TOKEN, only for the default Cloudflare SMTP server) and RAG_smtp_from to email support, visitors and invitees."
        },
        {label: "Admin sign-in", ...adminSignInHealth(c)},
        {label: "Google Drive", ok: !!c.googleDrive, level: c.googleDrive ? "ok" : "warn", hint: c.googleDrive ? `Share folders with ${c.googleDrive} (Viewer) to index them.` : "Set RAG_googleDrive_serviceAccountKey to index Google Drive folders."},
        {label: "Admin URL", ok: !!c.adminUrl, level: c.adminUrl ? "ok" : "warn", hint: c.adminUrl || "Set RAG_public_adminUrl so links in emails and the MCP endpoint are absolute."},
        {label: "Chat URL", ok: !!c.chatUrl, level: c.chatUrl ? "ok" : "warn", hint: c.chatUrl || "Set RAG_public_chatUrl so embed snippets and chat links point to the chat instance."}
    ]
})

const vector = computed(() => {
    const mode = data.value?.vectorMode
    if (mode === "atlas") {
        return {
            tone: "success" as const,
            label: "Atlas Vector Search",
            text: "Similarity search runs inside MongoDB with $vectorSearch on an indexed embedding field. Fast and scales to millions of chunks."
        }
    }
    if (mode === "fallback") {
        return {
            tone: "warning" as const,
            label: "In-app similarity (fallback)",
            text: "This MongoDB has no vector search, so RAGPulse loads a project's embeddings and computes cosine similarity in the app. Fine for small knowledge bases (a few thousand chunks). For scale, run the mongodb/mongodb-atlas-local image, MongoDB Atlas, or Community 8.2+ with mongot — the index is created automatically on startup."
        }
    }
    return {tone: "neutral" as const, label: "Unknown", text: "The database connection has not determined the vector search mode yet."}
})
</script>

<template>
    <div class="page">
        <header class="page-header">
            <div>
                <p class="eyebrow">Workspace</p>
                <h1>System</h1>
                <p>Database and model usage, vector search, the sync scheduler and configuration health.</p>
            </div>
            <UiButton variant="secondary" :loading="status === 'pending' && !!data" @click="refresh()"><RefreshCw :size="14" /> Refresh</UiButton>
        </header>

        <p v-if="error" class="panel panel-pad danger-text">{{ errorMessage(error) }}</p>

        <div v-else-if="!data" class="stack section-stack">
            <div class="grid-4">
                <div v-for="i in 4" :key="i" class="panel stat-skel">
                    <div class="skeleton" style="width: 50%; height: 11px" />
                    <div class="skeleton" style="width: 40%; height: 26px" />
                </div>
            </div>
            <div class="panel panel-pad stack"><div v-for="i in 6" :key="i" class="skeleton" style="height: 16px" /></div>
        </div>

        <div v-else class="stack section-stack">
            <div class="grid-4">
                <UiStat label="Data size" :value="formatBytes(data.db.dataSize)" :hint="`${formatNumber(data.db.objects)} documents`" />
                <UiStat label="Storage" :value="formatBytes(data.db.storageSize)" hint="On disk (compressed)" />
                <UiStat label="Indexes" :value="formatBytes(data.db.indexSize)" :hint="`${data.db.collections} collections`" />
                <UiStat label="Database" :value="data.db.name" :hint="`Embeddings: ${data.embeddingDimensions} dims`" />
            </div>

            <div class="grid-2 section-stack">
                <UiCard title="Vector search">
                    <template #icon><Cpu :size="18" /></template>
                    <div class="stack" style="--gap: 12px">
                        <div class="row" style="--gap: 8px">
                            <UiBadge :tone="vector.tone">{{ vector.label }}</UiBadge>
                            <span class="mono tiny dim truncate" :title="data.embeddingModel">{{ data.embeddingModel }}</span>
                        </div>
                        <p class="small muted">{{ vector.text }}</p>
                        <p v-if="data.embedding.current < data.embedding.total" class="small warn-text">
                            Re-indexing after an embedding model change: {{ formatNumber(data.embedding.current) }} of {{ formatNumber(data.embedding.total) }} chunks done.
                        </p>
                        <NuxtLink to="/admin/settings" class="tiny accent">Change the embedding model in Global Settings</NuxtLink>
                    </div>
                </UiCard>

                <UiCard title="Sync scheduler">
                    <template #icon><Activity :size="18" /></template>
                    <div class="sched">
                        <div>
                            <span class="dot" :class="data.scheduler.queued ? 'warn' : 'ok'" /><b>{{ data.scheduler.queued }}</b
                            ><span class="tiny dim">queued</span>
                        </div>
                        <div>
                            <span class="dot" :class="data.scheduler.syncing ? 'busy' : ''" /><b>{{ data.scheduler.syncing }}</b
                            ><span class="tiny dim">syncing</span>
                        </div>
                        <div>
                            <span class="dot" :class="data.scheduler.errors ? 'err' : 'ok'" /><b>{{ data.scheduler.errors }}</b
                            ><span class="tiny dim">errors</span>
                        </div>
                    </div>
                    <p class="small muted" style="margin-top: 12px">
                        Next scheduled refresh:
                        <strong class="text">{{ data.scheduler.nextDue ? `${timeAgo(data.scheduler.nextDue)} (${formatDate(data.scheduler.nextDue, true)})` : "none" }}</strong>
                    </p>
                </UiCard>
            </div>

            <UiCard :title="usageWindow ? `Usage by model (${usageWindow})` : 'Usage by model'" title-id="usage-by-model-title" :pad="false">
                <template #icon><Sparkles :size="18" /></template>
                <template v-if="data.usageByModel.length" #actions>
                    <div class="segmented" role="radiogroup" aria-label="Sort models by">
                        <button
                            v-for="(s, i) in usageSorts"
                            :key="s.id"
                            ref="usageSortButtons"
                            type="button"
                            role="radio"
                            :aria-checked="usageSort === s.id"
                            :tabindex="usageSort === s.id ? 0 : -1"
                            :class="{on: usageSort === s.id}"
                            @click="usageSort = s.id"
                            @keydown="onUsageSortKeydown($event, i)"
                        >
                            {{ s.label }}
                        </button>
                    </div>
                </template>
                <p v-if="data.usageError" class="usage-empty muted small">Model usage is unavailable: it could not be loaded.</p>
                <p v-else-if="!data.usageByModel.length" class="usage-empty muted small">{{ usageWindow ? `No model usage in the ${usageWindow}.` : "No model usage yet." }}</p>
                <template v-else>
                    <figure class="usage-chart">
                        <figcaption class="usage-legend tiny muted">
                            <template v-if="usageSort === 'tokens'">
                                <span><i class="sw input" /> Input</span>
                                <span><i class="sw output" /> Output</span>
                            </template>
                            <span v-else><i class="sw" :class="usageSort" /> {{ usageSorts.find((s) => s.id === usageSort)?.label }} per model</span>
                        </figcaption>
                        <ol class="usage-bars" :aria-label="`Models by ${usageSort}`">
                            <li v-for="u in usageRows" :key="u.model">
                                <span class="usage-bar-label small truncate" :title="u.model"
                                    >{{ modelLabel(u.model).name }}<template v-if="modelLabel(u.model).provider"> · {{ modelLabel(u.model).provider }}</template></span
                                >
                                <span class="usage-track" aria-hidden="true">
                                    <span v-for="bar in usageBars(u)" :key="bar.kind" class="usage-fill" :class="bar.kind" :style="{width: `${bar.width}%`}" />
                                </span>
                                <span class="usage-bar-value small">{{ usageSort === "cost" ? formatCost(u.costReports ? u.cost : null) : formatNumber(usageValue[usageSort](u)) }}</span>
                            </li>
                        </ol>
                    </figure>
                    <div tabindex="0" role="region" aria-labelledby="usage-by-model-title" class="usage-wrap">
                        <table class="table usage-table">
                            <thead>
                                <tr>
                                    <th scope="col">Model</th>
                                    <th scope="col" class="num" :aria-sort="sortState('calls')">
                                        <button type="button" class="sort-btn" :class="{on: usageSort === 'calls'}" @click="usageSort = 'calls'">Calls <ArrowDown :size="12" aria-hidden="true" /></button>
                                    </th>
                                    <th scope="col" class="num">Input</th>
                                    <th scope="col" class="num">Output</th>
                                    <th scope="col" class="num" :aria-sort="sortState('tokens')">
                                        <button type="button" class="sort-btn" :class="{on: usageSort === 'tokens'}" @click="usageSort = 'tokens'">Total tokens <ArrowDown :size="12" aria-hidden="true" /></button>
                                    </th>
                                    <th scope="col" class="num" :aria-sort="sortState('cost')">
                                        <button type="button" class="sort-btn" :class="{on: usageSort === 'cost'}" @click="usageSort = 'cost'">Cost <ArrowDown :size="12" aria-hidden="true" /></button>
                                    </th>
                                    <th scope="col">Purpose</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="u in usageRows" :key="u.model">
                                    <th scope="row">
                                        <div class="model-cell">
                                            <span class="mono small truncate" :title="u.model">{{ modelLabel(u.model).name }}</span>
                                            <UiBadge v-if="modelLabel(u.model).provider" tone="neutral">{{ modelLabel(u.model).provider }}</UiBadge>
                                        </div>
                                    </th>
                                    <td class="num" :class="{sorted: usageSort === 'calls'}">{{ formatNumber(u.calls) }}</td>
                                    <td class="num">{{ formatNumber(u.promptTokens) }}</td>
                                    <td class="num">{{ formatNumber(u.completionTokens) }}</td>
                                    <td class="num" :class="{sorted: usageSort === 'tokens'}">{{ formatNumber(u.promptTokens + u.completionTokens) }}</td>
                                    <td class="num" :class="{sorted: usageSort === 'cost'}">{{ formatCost(u.costReports ? u.cost : null) }}</td>
                                    <td class="usage-purpose">
                                        <details>
                                            <summary class="small">{{ u.purposes.length === 1 ? (purposeLabels[u.purposes[0]!.purpose] ?? u.purposes[0]!.purpose) : `${formatNumber(u.purposes.length)} purposes` }}</summary>
                                            <ul class="usage-purposes small">
                                                <li v-for="p in u.purposes" :key="p.purpose">
                                                    <strong>{{ purposeLabels[p.purpose] ?? p.purpose }}</strong>
                                                    <span class="muted tiny">
                                                        {{ formatNumber(p.calls) }} {{ p.calls === 1 ? "call" : "calls" }}<template v-if="p.failures">, {{ formatNumber(p.failures) }} failed</template> ·
                                                        {{ formatNumber(p.promptTokens + p.completionTokens) }} tokens<template v-if="p.costReports"> · {{ formatCost(p.cost) }}</template>
                                                    </span>
                                                </li>
                                            </ul>
                                        </details>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                    <p class="usage-empty muted small">
                        {{ usageWindow ? `Covers the ${usageWindow}: older AI call records are deleted.` : "Covers all time." }} Includes retries and failed requests. Tokens and costs are totals reported by providers. Before all-call tracking, only
                        saved chat answers are counted.
                    </p>
                </template>
            </UiCard>

            <UiCard title="Usage by project" :pad="false">
                <template #icon><FolderKanban :size="18" /></template>
                <p v-if="!data.perProject.length" class="usage-empty muted small">No projects yet.</p>
                <ul v-else class="projects">
                    <li v-for="p in data.perProject" :key="p.projectId">
                        <div class="row between" style="--gap: 12px">
                            <NuxtLink :to="`/admin/projects/${p.projectId}`" class="strong truncate plink">{{ p.title }}</NuxtLink>
                            <span class="small muted nowrap">{{ formatBytes(p.estimatedBytes) }}</span>
                        </div>
                        <div class="bar"><span :style="{width: `${Math.max(1, (p.estimatedBytes / maxProjectBytes) * 100)}%`}" /></div>
                        <p class="tiny dim">{{ formatNumber(p.chunks) }} chunks · {{ formatNumber(p.documents) }} documents · {{ formatNumber(p.sessions) }} conversations · {{ formatNumber(p.messages) }} messages</p>
                    </li>
                </ul>
            </UiCard>

            <UiCard title="Collections" :pad="false">
                <template #icon><Database :size="18" /></template>
                <div class="coll-wrap">
                    <table class="table">
                        <thead>
                            <tr>
                                <th>Collection</th>
                                <th class="num">Documents</th>
                                <th class="num">Data</th>
                                <th class="num">Storage</th>
                                <th class="num">Indexes</th>
                                <th class="hide-sm" style="width: 22%"><span class="sr-only">Share</span></th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="c in collections" :key="c.name">
                                <td class="mono small">{{ c.name }}</td>
                                <td class="num">{{ formatNumber(c.count) }}</td>
                                <td class="num">{{ formatBytes(c.size) }}</td>
                                <td class="num">{{ formatBytes(c.storageSize) }}</td>
                                <td class="num">{{ formatBytes(c.indexSize) }}</td>
                                <td class="hide-sm">
                                    <div class="bar thin"><span :style="{width: `${((c.storageSize + c.indexSize) / maxCollectionBytes) * 100}%`}" /></div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </UiCard>

            <UiCard title="Configuration health">
                <template #icon><Settings2 :size="18" /></template>
                <ul class="checks">
                    <li v-for="c in checks" :key="c.label">
                        <span class="dot" :class="c.level" />
                        <div class="grow">
                            <p class="strong small">{{ c.label }}</p>
                            <div v-if="c.providers?.length" class="provider-list">
                                <UiBadge v-for="p in c.providers" :key="p.id" :tone="p.verified ? 'neutral' : 'warning'" :title="p.verified ? `${p.name} (verified)` : `${p.name} (not tested yet)`">
                                    {{ p.name }}
                                </UiBadge>
                            </div>
                            <p v-else class="tiny dim break">{{ c.hint }}</p>
                        </div>
                        <UiBadge :tone="c.ok ? 'success' : c.level === 'err' ? 'danger' : 'warning'">{{ c.ok ? "OK" : "Missing" }}</UiBadge>
                    </li>
                </ul>
            </UiCard>
        </div>
    </div>
</template>

<style scoped>
.stat-skel {
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 92px;
}
.sched {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
}
.sched > div {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: var(--radius);
}
.sched b {
    font-size: 18px;
    font-variant-numeric: tabular-nums;
}
.warn-text {
    color: var(--warning);
}
.text {
    color: var(--text);
    font-weight: 500;
}
.checks {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr));
    gap: 10px;
}
.checks li {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev);
}
.break {
    word-break: break-word;
}
.provider-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
}
.usage-empty {
    padding: 20px var(--card-inset);
}
.segmented {
    display: inline-flex;
    padding: 3px;
    gap: 3px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: var(--radius);
}
.segmented button {
    height: 26px;
    padding: 0 10px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-muted);
    font-size: 12.5px;
    font-weight: 500;
    transition:
        background 0.15s,
        color 0.15s;
}
.segmented button:hover {
    color: var(--text);
}
.segmented button.on {
    background: var(--surface-3);
    color: var(--text);
}
.usage-chart {
    margin: 0;
    padding: 14px var(--card-inset) 16px;
    border-bottom: 1px solid var(--border);
}
.usage-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    margin-bottom: 10px;
}
.usage-legend span {
    display: inline-flex;
    align-items: center;
    gap: 6px;
}
.sw {
    width: 10px;
    height: 10px;
    border-radius: 3px;
    background: var(--accent);
}
.sw.output,
.usage-fill.output {
    background: var(--violet);
}
.sw.cost,
.usage-fill.cost {
    background: var(--warning);
}
.usage-bars {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: minmax(0, max-content) minmax(80px, 1fr) max-content;
    gap: 8px 12px;
    align-items: center;
}
.usage-bars li {
    display: contents;
}
.usage-bar-label {
    max-width: 220px;
    font-family: var(--font-mono);
}
.usage-bar-value {
    text-align: right;
    font-variant-numeric: tabular-nums;
    color: var(--text);
}
.usage-track {
    display: flex;
    height: 10px;
    border-radius: 5px;
    background: var(--surface-2);
    overflow: hidden;
}
.usage-fill {
    height: 100%;
    background: var(--accent);
    transition: width 0.35s var(--ease);
}
.usage-fill + .usage-fill {
    box-shadow: inset 1px 0 0 var(--bg-elev);
}
@media (prefers-reduced-motion: reduce) {
    .usage-fill {
        transition: none;
    }
}
.sort-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
}
.sort-btn svg {
    opacity: 0;
    transition: opacity 0.15s;
}
.sort-btn:hover,
.sort-btn.on {
    color: var(--text);
}
.sort-btn:hover svg {
    opacity: 0.5;
}
.sort-btn.on svg {
    opacity: 1;
    color: var(--accent);
}
.usage-table td.sorted {
    color: var(--text);
    font-weight: 600;
}
.usage-wrap {
    overflow: auto;
    max-inline-size: 100%;
    max-block-size: min(500px, 80vh);
    container-type: inline-size;
}
.usage-table {
    border-collapse: separate;
    border-spacing: 0;
    --label-2: "Calls";
    --label-3: "Input";
    --label-4: "Output";
    --label-5: "Total tokens";
    --label-6: "Cost";
}
.usage-table thead {
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
}
.usage-table tbody th {
    position: sticky;
    inset-inline-start: 0;
    z-index: 1;
    background: var(--surface);
    color: var(--text);
    font-size: 13.5px;
    font-weight: 500;
    text-transform: none;
    letter-spacing: normal;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
}
.usage-table tbody tr:last-child th {
    border-bottom: 0;
}
.model-cell {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}
.usage-purpose summary {
    cursor: pointer;
}
.usage-purposes {
    list-style: none;
    padding: 0;
    margin: 8px 0 0;
    display: grid;
    gap: 6px;
}
.usage-purposes span {
    display: block;
}
@media (max-width: 520px) {
    .usage-bar-label {
        max-width: 110px;
    }
}
@container (width < 600px) {
    .usage-wrap {
        max-block-size: none;
    }
    .usage-table,
    .usage-table thead,
    .usage-table tbody,
    .usage-table tr,
    .usage-table th,
    .usage-table td {
        display: block;
    }
    .usage-table thead {
        display: none;
    }
    .usage-table tbody tr + tr {
        border-top: 1px solid var(--border);
    }
    .usage-table tbody th {
        position: sticky;
        inset-block-start: 0;
        z-index: 2;
        background: var(--bg-elev);
        padding: 10px var(--card-inset);
        border-bottom: 1px solid var(--border);
        white-space: normal;
    }
    .usage-table tbody tr:last-child th {
        border-bottom: 1px solid var(--border);
    }
    .model-cell {
        flex-wrap: wrap;
    }
    .usage-table td {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 8px var(--card-inset);
        border-bottom: 0;
        text-align: right;
    }
    .usage-table td:last-child {
        padding-bottom: 12px;
    }
    .usage-table td::before {
        color: var(--text-dim);
        font-size: 12px;
        text-align: left;
    }
    .usage-table td:nth-child(2)::before {
        content: var(--label-2);
    }
    .usage-table td:nth-child(3)::before {
        content: var(--label-3);
    }
    .usage-table td:nth-child(4)::before {
        content: var(--label-4);
    }
    .usage-table td:nth-child(5)::before {
        content: var(--label-5);
    }
    .usage-table td:nth-child(6)::before {
        content: var(--label-6);
    }
    .usage-table td.usage-purpose {
        display: block;
        text-align: left;
    }
}
.projects {
    list-style: none;
    margin: 0;
    padding: 0;
}
.projects li {
    padding: 14px var(--card-inset);
    display: flex;
    flex-direction: column;
    gap: 6px;
}
.projects li + li {
    border-top: 1px solid var(--border);
}
.plink:hover {
    color: var(--accent);
}
.bar {
    height: 6px;
    border-radius: 6px;
    background: var(--surface-2);
    overflow: hidden;
}
.bar.thin {
    height: 4px;
}
.bar span {
    display: block;
    height: 100%;
    border-radius: 6px;
    background: linear-gradient(90deg, var(--accent), var(--violet));
}
.coll-wrap {
    overflow-x: auto;
}
.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}
@media (max-width: 720px) {
    .hide-sm {
        display: none;
    }
    .sched {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
