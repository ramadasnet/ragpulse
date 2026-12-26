import type {Question} from "#shared/types"

/** A question of the inbox list, flagged while its visitor has the chat open */
export type InboxQuestion = Question & {visitorInChat?: boolean}

/**
 * Updates the listed questions with their current state and adds the new ones of the tab (`fresh`) on top. Questions that left the tab,
 * or are past its limit, stay listed with the state in `rest.found`. Only those asked for (`rest.asked`) and not found were deleted, and are
 * removed. Without `rest` (none asked for, or the request failed) questions missing from `fresh` stay as they are.
 */
export function mergeQuestions(items: InboxQuestion[], fresh: InboxQuestion[], rest?: {asked: string[]; found: InboxQuestion[]} | null): InboxQuestion[] {
    const known = new Set(items.map((q) => q._id))
    const current = new Map([...fresh, ...(rest?.found ?? [])].map((q) => [q._id, q]))
    const deleted = new Set(rest?.asked.filter((id) => !current.has(id)))
    return [...fresh.filter((q) => !known.has(q._id)), ...items.filter((q) => !deleted.has(q._id)).map((q) => current.get(q._id) ?? q)]
}
