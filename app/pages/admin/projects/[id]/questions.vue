<script setup lang="ts">
import {ArrowLeft, BookOpen, BookPlus, Check, CheckCircle2, Inbox, Languages, MessageSquareReply, MessagesSquare, RotateCcw, Send, Trash2, XCircle} from "@lucide/vue"
import {MAX_QUESTION_IDS, type AnswerEmailStatus, type ChatMessage, type Faq, type Question, type QuestionStatus} from "#shared/types"
import {USER_SPECIFIC_CODE} from "#shared/utils/answer-faq"
import {languageName} from "#shared/utils/languages"

/** `faq` lists the questions added to the FAQ, whatever their status */
type Tab = QuestionStatus | "faq" | "all"
type Counts = Record<Tab, number>

const route = useRoute()
const router = useRouter()
const projectId = useProjectId()
const allowed = await guardProjectPage(projectId.value!, "questions:reply")
const {can} = useMe()
const {refresh: refreshProjects, setOpenQuestions} = useProjects()
const toast = useToast()
const {confirm} = useConfirm()
useHead({title: "Escalated questions · RAGPulse"})

const tabs: Array<{id: Tab; label: string}> = [
    {id: "open", label: "Open"},
    {id: "answered", label: "Answered"},
    {id: "dismissed", label: "Dismissed"},
    {id: "faq", label: "Added to FAQ"},
    {id: "all", label: "All"}
]
/** The same tabs for the dropdown shown where they don't fit */
const tabOptions = computed(() => tabs.map((t) => ({value: t.id, label: counts.value ? `${t.label} (${counts.value[t.id]})` : t.label})))
const emptyText: Record<Tab, {title: string; text: string}> = {
    open: {title: "Inbox zero", text: "No open questions. Nice work!"},
    answered: {title: "Nothing here", text: "No questions with this status."},
    dismissed: {title: "Nothing here", text: "No questions with this status."},
    faq: {title: "Nothing here", text: "No questions were added to the FAQ yet."},
    all: {title: "Nothing here", text: "No escalated questions yet."}
}
const tab = ref<Tab>("open")
const items = ref<InboxQuestion[]>([])
const counts = ref<Counts | null>(null)
const loading = ref(true)
const selectedId = ref<string | undefined>(typeof route.query.q === "string" ? route.query.q : undefined)
const selected = computed(() => items.value.find((q) => q._id === selectedId.value))
let deepLinkPending = !!selectedId.value
let requestId = 0
const deletedIds = new Set<string>()

const base = computed(() => `/api/projects/${projectId.value}/questions`)

let countsRequest = 0
async function loadCounts() {
    const id = ++countsRequest
    const latest = await $fetch<Counts>(`${base.value}/counts`).catch(() => null)
    if (!latest || id !== countsRequest) return
    counts.value = latest
    setOpenQuestions(projectId.value!, latest.open)
}

async function loadList({silent = false} = {}) {
    const id = ++requestId
    loading.value = true
    try {
        const list = (await $fetch<InboxQuestion[]>(base.value, {query: {status: tab.value}})).filter((q) => !deletedIds.has(q._id))
        if (id !== requestId) return
        items.value = list
        if (deepLinkPending && selectedId.value && !list.some((q) => q._id === selectedId.value) && tab.value !== "all") {
            tab.value = "all"
            return
        }
        deepLinkPending = false
    } catch (err) {
        if (!silent) toast.error(errorMessage(err))
    } finally {
        if (id === requestId) loading.value = false
    }
}

/**
 * Refreshes the counts and the listed questions, and adds new escalations on top. Questions that left the tab stay listed (like after a
 * reply) with their current state, read by id, so the one being read is only closed when it was deleted. A failed request changes nothing.
 */
let pollRequest = 0
async function poll() {
    if (document.visibilityState !== "visible" || loading.value) return
    const id = requestId
    const current = ++pollRequest
    const outdated = () => id !== requestId || current !== pollRequest
    const load = (query: {status: Tab} | {ids: string}) =>
        $fetch<InboxQuestion[]>(base.value, {query})
            .then((list) => list.filter((q) => !deletedIds.has(q._id)))
            .catch(() => null)
    const fresh = await load({status: tab.value})
    const inTab = new Set(fresh?.map((q) => q._id))
    const asked = items.value
        .map((q) => q._id)
        .filter((qid) => !inTab.has(qid))
        .sort((a, b) => Number(b === selectedId.value) - Number(a === selectedId.value))
        .slice(0, MAX_QUESTION_IDS)
    const found = fresh && asked.length && !outdated() ? await load({ids: asked.join(",")}) : null
    await loadCounts()
    if (!fresh || outdated()) return
    const open = selected.value
    items.value = mergeQuestions(items.value, fresh, found && {asked, found})
    if (open && !selected.value) {
        select(undefined)
        toast.info("This question was deleted")
    }
}

const POLL_MS = 15_000
let pollTimer: ReturnType<typeof setInterval> | undefined
watch(tab, () => loadList())
if (allowed) {
    onMounted(() => {
        loadList()
        loadCounts()
        pollTimer = setInterval(poll, POLL_MS)
    })
}
onBeforeUnmount(() => clearInterval(pollTimer))

function select(id?: string) {
    selectedId.value = id
    router.replace({query: {...route.query, q: id}})
}

watch(
    () => route.query.q,
    (q) => {
        const id = typeof q === "string" ? q : undefined
        if (id === selectedId.value) return
        selectedId.value = id
        if (id && !items.value.some((i) => i._id === id)) {
            deepLinkPending = true
            loadList()
        }
    }
)

// ----- Composer -----
const answer = ref("")
/** Human replies posted in the chat after the question: the answer is drafted from them */
const chatReplies = ref(0)
const suggestedAnswer = ref("")
const drafting = ref(false)
const setMode = computed(() => chatReplies.value > 0 && selected.value?.status === "open")
let draftRequest = 0

watch(
    [() => selected.value?._id, () => selected.value?.status],
    async ([id], [previousId]) => {
        // Text being written survives a status change by somebody else, like another answer
        const written = id === previousId && answer.value.trim() !== suggestedAnswer.value
        if (!written) answer.value = ""
        suggestedAnswer.value = ""
        chatReplies.value = 0
        const q = selected.value
        const request = ++draftRequest
        drafting.value = false
        if (!q || q.status !== "open") return
        drafting.value = true
        try {
            const res = await $fetch<{humanReplies: number; draft: string}>(`${base.value}/${q._id}/draft`)
            if (request !== draftRequest || !res.humanReplies) return
            chatReplies.value = res.humanReplies
            suggestedAnswer.value = res.draft.trim()
            if (!answer.value.trim()) answer.value = res.draft
        } catch {
            // The answer can still be written by hand
        } finally {
            if (request === draftRequest) drafting.value = false
        }
    },
    {immediate: true}
)

/** Explains where the answer goes: chat, FAQ and (only when the visitor is away) email. */
const composerHint = computed(() => {
    const q = selected.value
    if (!q) return undefined
    const parts: string[] = []
    if (setMode.value)
        parts.push(`${chatReplies.value === 1 ? "Taken from your reply" : `Composed from ${chatReplies.value} replies`} in the conversation. Saved without posting again; an edited answer is posted only if the conversation is still open.`)
    else parts.push("Posted in the visitor's chat if the conversation is still open.")
    if (!q.faqId && q.status === "open") parts.push(q.userSpecific ? "Not added to the FAQ: the question is specific to this visitor." : "Added to the FAQ.")
    if (q.visitorEmail) parts.push(`Emailed to ${q.visitorEmail} only if they don't see it in the chat.`)
    return parts.join(" ")
})

const {run, pending} = useAction()
const statusAction = useAction()
const deleteAction = useAction()
const faqAction = useAction()
const mutating = computed(() => pending.value || statusAction.pending.value || deleteAction.pending.value || faqAction.pending.value)

/** Whether the answer is shown as it was written instead of its translation */
const originalShown = ref(false)
watch([() => selected.value?._id, () => selected.value?.answer], () => (originalShown.value = false))

function replace(q: Question) {
    // A poll started before the change would bring back the old values
    pollRequest++
    items.value = items.value.map((i) => (i._id === q._id ? {...q, visitorInChat: i.visitorInChat} : i))
}

async function afterChange() {
    await Promise.all([loadCounts(), refreshProjects().catch(() => {})])
}

async function sendReply() {
    const q = selected.value
    const text = answer.value.trim()
    if (!q || !text || mutating.value) return
    const answerFromChat = text === suggestedAnswer.value
    const res = await run(() =>
        $fetch<{question: Question; message?: ChatMessage; alreadyInChat: boolean; faq?: Faq; email: AnswerEmailStatus}>(`${base.value}/${q._id}/reply`, {
            method: "POST",
            body: {answer: text, postToChat: !answerFromChat, answerFromChat}
        })
    )
    if (!res) return
    replace(res.question)
    answer.value = ""
    chatReplies.value = 0
    const parts = [res.message ? "Reply sent" : res.alreadyInChat || answerFromChat ? "Answer saved without reposting to chat" : "Answer set, not posted: the conversation ended"]
    if (res.faq) parts.push("added to FAQ")
    const emailText = {sent: "visitor emailed", scheduled: "visitor will be emailed unless they open the chat", seen: "visitor is in the chat, no email", failed: "email could not be sent", none: ""}[res.email]
    if (emailText) parts.push(emailText)
    toast.success(parts.join(" · "))
    await afterChange()
}

async function setStatus(status: "open" | "dismissed") {
    const q = selected.value
    if (!q || mutating.value) return
    const res = await statusAction.run(() => $fetch<Question>(`${base.value}/${q._id}`, {method: "PATCH", body: {status}}), status === "dismissed" ? "Question dismissed" : "Question reopened")
    if (!res) return
    replace(res)
    await afterChange()
}

/** Adds the answer of an answered question to the FAQ, when replying didn't. Only the answer shown now is added, never a later one. */
async function addToFaq() {
    const q = selected.value
    if (!q || mutating.value) return
    const text = q.question.length > 200 ? `${q.question.slice(0, 200)}…` : q.question
    const confirmUserSpecific = async () => (await confirm({title: "Add to FAQ?", message: `“${text}” is tagged as specific to this visitor. Its answer will be used to answer other visitors too.`, confirmLabel: "Add to FAQ"})) && !mutating.value
    const add = (allowUserSpecific: boolean) =>
        faqAction.run(() =>
            $fetch<{question: Question; faq: Faq; indexError?: string}>(`${base.value}/${q._id}/faq`, {method: "POST", body: {answeredAt: q.answeredAt, allowUserSpecific}}).catch((err) => {
                if (err?.data?.data?.code === USER_SPECIFIC_CODE) return "unconfirmed" as const
                throw err
            })
        )
    if (q.userSpecific && !(await confirmUserSpecific())) return
    let res = await add(!!q.userSpecific)
    if (res === "unconfirmed") {
        // Tagged after the question was listed
        await poll()
        if (!(await confirmUserSpecific())) return
        res = await add(true)
    }
    if (!res || res === "unconfirmed") {
        // Refused when the question changed meanwhile: answered again, added by somebody else, dismissed, reopened or deleted
        await poll()
        return
    }
    replace(res.question)
    if (res.indexError) toast.error(`Added to the FAQ, but indexing failed: ${res.indexError}`)
    else toast.success("Added to the FAQ")
    await afterChange()
}

async function remove() {
    const q = selected.value
    if (!q || mutating.value) return
    const kept = q.faqId ? "The conversation and the FAQ entry created from the answer are kept." : "The conversation is kept."
    const email = q.visitorEmailDueAt ? " The answer is still waiting to be emailed to the visitor: that email won't be sent." : ""
    const ok = await confirm({title: "Delete question?", message: `This escalated question will be permanently deleted. ${kept}${email}`, confirmLabel: "Delete", danger: true})
    if (!ok || mutating.value) return
    const res = await deleteAction.run(() => $fetch<{ok: boolean}>(`${base.value}/${q._id}` as string, {method: "DELETE"}), "Question deleted")
    if (!res) {
        await loadList({silent: true})
        if (selectedId.value === q._id && !items.value.some((i) => i._id === q._id)) select(undefined)
        await afterChange()
        return
    }
    // A poll or list request started before the deletion must not list the question again
    deletedIds.add(q._id)
    pollRequest++
    items.value = items.value.filter((i) => i._id !== q._id)
    if (selectedId.value === q._id) select(undefined)
    await afterChange()
}

function onKeydown(e: KeyboardEvent) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        sendReply()
    }
}

const reasonInfo: Record<string, {label: string; tone: "warning" | "danger" | "info"}> = {
    low_confidence: {label: "Low confidence", tone: "warning"},
    rate_limit: {label: "Limit reached", tone: "danger"},
    user_request: {label: "Asked for human", tone: "info"},
    upload_limit: {label: "Upload limit reached", tone: "danger"}
}
const statusTone = {open: "warning", answered: "success", dismissed: "neutral"} as const
</script>

<template>
    <div class="page">
        <header class="page-header">
            <div>
                <p class="eyebrow">Inbox</p>
                <h1>Escalated questions</h1>
                <p>Questions the assistant couldn't answer or that visitors escalated. Your answer appears in their chat, is saved to the FAQ (unless the question is user specific) and is emailed when they aren't in the chat.</p>
            </div>
        </header>

        <div class="filter">
            <div class="tabs" role="tablist" aria-label="Question status">
                <button v-for="t in tabs" :key="t.id" type="button" role="tab" :aria-selected="tab === t.id" :class="{on: tab === t.id}" @click="tab = t.id">
                    {{ t.label }}
                    <span v-if="counts" class="tab-count" :class="{hot: t.id === 'open' && counts.open}">{{ counts[t.id] }}</span>
                </button>
            </div>
            <div class="tab-select">
                <UiSelect v-model="tab" :options="tabOptions" aria-label="Question status" />
            </div>
        </div>

        <div class="inbox" :class="{'has-selection': !!selected}">
            <section class="panel list" aria-label="Questions">
                <div v-if="loading && !items.length" class="stack" style="padding: 12px">
                    <div v-for="i in 5" :key="i" class="skeleton" style="height: 58px" />
                </div>
                <div v-else-if="!items.length" class="list-empty">
                    <Inbox :size="22" class="accent" />
                    <p class="strong">{{ emptyText[tab].title }}</p>
                    <p class="muted small">{{ emptyText[tab].text }}</p>
                </div>
                <ul v-else class="items" :class="{busy: loading}">
                    <li v-for="q in items" :key="q._id">
                        <button type="button" class="item" :class="{active: q._id === selectedId}" @click="select(q._id)">
                            <span class="row between" style="--gap: 8px">
                                <span class="row truncate" style="--gap: 6px">
                                    <span class="dot" :class="q.status === 'open' ? 'warn' : q.status === 'answered' ? 'ok' : ''" />
                                    <span class="small strong truncate">{{ q.visitorName || "Visitor" }}</span>
                                </span>
                                <span class="tiny dim nowrap">{{ timeAgo(q.createdAt) }}</span>
                            </span>
                            <span class="clamp small muted">{{ q.question }}</span>
                        </button>
                    </li>
                </ul>
            </section>

            <section class="panel detail" aria-live="polite">
                <div v-if="!selected" class="detail-empty">
                    <MessageSquareReply :size="22" class="dim" />
                    <p class="muted">Select a question to reply.</p>
                </div>

                <template v-else>
                    <header class="detail-head">
                        <button type="button" class="back-btn small muted" @click="select(undefined)"><ArrowLeft :size="14" /> All questions</button>
                        <div class="row wrap" style="--gap: 6px">
                            <UiBadge :tone="statusTone[selected.status]">{{ selected.status }}</UiBadge>
                            <UiBadge :tone="reasonInfo[selected.reason]?.tone">{{ reasonInfo[selected.reason]?.label }}</UiBadge>
                            <UiBadge v-if="selected.userSpecific" tone="violet" title="Only concerns this visitor: the answer is not added to the FAQ">User specific</UiBadge>
                            <span class="tiny dim">{{ formatDate(selected.createdAt, true) }}</span>
                        </div>
                        <div class="row wrap" style="--gap: 6px">
                            <UiButton v-if="selected.status === 'dismissed'" size="sm" variant="ghost" :loading="statusAction.pending.value" :disabled="mutating" @click="setStatus('open')"> <RotateCcw :size="14" /> Reopen </UiButton>
                            <UiButton size="sm" variant="ghost" :loading="deleteAction.pending.value" :disabled="mutating" @click="remove"><Trash2 :size="14" /> Delete</UiButton>
                        </div>
                    </header>

                    <div class="detail-body">
                        <div class="visitor row" style="--gap: 10px">
                            <span class="avatar">{{ initials(selected.visitorName) }}</span>
                            <div class="grow">
                                <p class="strong truncate">{{ selected.visitorName || "Visitor" }}</p>
                                <p class="tiny dim truncate">
                                    <a v-if="selected.visitorEmail" :href="`mailto:${selected.visitorEmail}`" class="email">{{ selected.visitorEmail }}</a>
                                    <template v-else>No email left</template>
                                </p>
                            </div>
                            <UiButton
                                v-if="can(projectId, 'sessions:read')"
                                size="sm"
                                :variant="selected.visitorInChat ? 'primary' : 'accent'"
                                :title="selected.visitorInChat ? 'The visitor is in the chat right now' : undefined"
                                :to="`/admin/projects/${projectId}/conversations/${selected.sessionId}`"
                            >
                                <MessagesSquare :size="14" /> Open conversation
                            </UiButton>
                        </div>

                        <blockquote class="question pre-wrap">{{ selected.question }}</blockquote>

                        <div v-if="selected.answer" class="answer">
                            <p class="tiny dim row" style="--gap: 6px">
                                <CheckCircle2 :size="13" class="accent" />
                                Answered by {{ selected.answeredBy?.name || "Team" }}{{ selected.answeredBy?.via === "mcp" ? " (bot)" : "" }} · {{ timeAgo(selected.answeredAt) }}
                                <template v-if="selected.visitorNotifiedAt"> · emailed</template>
                                <span v-else-if="selected.visitorEmailDueAt" :title="`Emailed at ${formatDate(selected.visitorEmailDueAt, true)} unless the visitor opens the chat`"> · email pending</span>
                            </p>
                            <AdminMarkdownContent :content="(!originalShown && selected.answerTranslation?.text) || selected.answer" />
                            <button v-if="selected.answerTranslation" type="button" class="tr-toggle tiny dim" @click="originalShown = !originalShown">
                                <Languages :size="11" /> {{ originalShown ? "Show translation" : `Translated to ${languageName(selected.answerTranslation.language)} · Show original` }}
                            </button>
                            <p v-if="selected.faqId" class="tiny faq-ref row" style="--gap: 6px">
                                <BookOpen :size="13" />
                                <NuxtLink v-if="can(projectId, 'sources:manage')" :to="`/admin/projects/${projectId}/knowledge?tab=faq&faq=${selected.faqId}`" class="link">Added to the FAQ: view or delete</NuxtLink>
                                <span v-else>Added to the FAQ</span>
                            </p>
                            <div v-else-if="selected.status === 'answered'" class="faq-ref">
                                <UiButton size="sm" :loading="faqAction.pending.value" :disabled="mutating" @click="addToFaq"><BookPlus :size="14" /> Add to FAQ</UiButton>
                            </div>
                        </div>

                        <p v-if="selected.status === 'dismissed'" class="muted small">This question was dismissed. Reopen it to reply.</p>
                    </div>

                    <form v-if="selected.status !== 'dismissed'" class="composer" @submit.prevent="sendReply">
                        <UiTextarea
                            v-model="answer"
                            :label="selected.status === 'answered' ? 'Send a follow-up' : 'Your answer'"
                            :rows="5"
                            maxlength="8000"
                            :placeholder="drafting ? 'Summarizing the replies from the chat…' : 'Write a helpful answer… Markdown is supported.'"
                            :hint="composerHint"
                            @keydown="onKeydown"
                        />
                        <div class="row end wrap" style="--gap: 8px">
                            <UiButton v-if="selected.status === 'open'" variant="danger-outline" :loading="statusAction.pending.value" :disabled="mutating" @click="setStatus('dismissed')"><XCircle :size="14" /> Dismiss</UiButton>
                            <UiButton type="submit" variant="primary" :loading="pending" :disabled="!answer.trim() || mutating">
                                <template v-if="setMode"><Check :size="14" /> Set answer</template>
                                <template v-else><Send :size="14" /> Send answer</template>
                            </UiButton>
                        </div>
                    </form>
                </template>
            </section>
        </div>
    </div>
</template>

<style scoped>
.filter {
    container-type: inline-size;
    margin-bottom: 16px;
}
.tab-select {
    display: none;
}
.tabs {
    display: flex;
    gap: 0;
    border-bottom: 1px solid var(--border);
}
.tabs button {
    background: none;
    border: 0;
    padding: 8px 6px 10px;
    color: var(--text-muted);
    font-weight: 500;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
    white-space: nowrap;
}
.tabs button:hover {
    color: var(--text);
}
.tabs button.on {
    color: var(--text);
    border-bottom-color: var(--accent);
}
.tab-count {
    font-size: 11px;
    padding: 0 5px;
    border-radius: 99px;
    background: var(--surface-2);
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
}
.tab-count.hot {
    background: var(--warning-soft);
    color: var(--warning);
}

/* The tabs with five-digit counts still fit above this width: narrower ones get the dropdown */
@container (max-width: 600px) {
    .tabs {
        display: none;
    }
    .tab-select {
        display: block;
    }
}

.inbox {
    display: grid;
    grid-template-columns: 340px minmax(0, 1fr);
    gap: 16px;
    align-items: start;
}
.list {
    overflow: hidden;
    position: sticky;
    top: 16px;
}
.items {
    list-style: none;
    margin: 0;
    padding: 6px;
    max-height: calc(100dvh - 260px);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
}
.items.busy {
    opacity: 0.6;
}
.item {
    width: 100%;
    text-align: left;
    background: none;
    border: 1px solid transparent;
    border-radius: 10px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
}
.item:hover {
    background: var(--surface-2);
}
.item.active {
    background: var(--surface-2);
    border-color: var(--border-strong);
}
.clamp {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
}
.list-empty,
.detail-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 48px 20px;
    text-align: center;
}
.detail {
    overflow: hidden;
    min-height: 360px;
}
.detail-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
}
.back-btn {
    display: none;
    background: none;
    border: 0;
    padding: 0;
    align-items: center;
    gap: 6px;
}
.detail-body {
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 16px;
}
.email {
    color: var(--accent);
}
.question {
    margin: 0;
    padding: 14px 16px;
    border-left: 3px solid var(--warning);
    background: var(--bg-elev);
    border-radius: 0 var(--radius) var(--radius) 0;
    font-size: 15px;
    line-height: 1.55;
}
.answer {
    padding: 14px 16px;
    border-radius: var(--radius);
    background: var(--violet-soft);
    border: 1px solid rgb(157 140 255 / 0.25);
    display: flex;
    flex-direction: column;
    gap: 8px;
}
.faq-ref {
    color: var(--text-muted);
    padding-top: 8px;
    border-top: 1px solid rgb(157 140 255 / 0.2);
}
.link {
    color: var(--accent);
}
.tr-toggle {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: 4px;
    padding: 0;
    border: 0;
    background: none;
    cursor: pointer;
}
.tr-toggle:hover {
    color: var(--text);
    text-decoration: underline;
}
.composer {
    border-top: 1px solid var(--border);
    padding: 16px 20px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    background: var(--bg-elev);
}
@media (max-width: 900px) {
    .inbox {
        grid-template-columns: minmax(0, 1fr);
    }
    .list {
        position: static;
    }
    .items {
        max-height: none;
    }
    .inbox.has-selection .list {
        display: none;
    }
    .inbox:not(.has-selection) .detail {
        display: none;
    }
    .back-btn {
        display: inline-flex;
        width: 100%;
    }
}
</style>
