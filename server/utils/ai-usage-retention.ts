import type {Collections} from "./db"

export const DEFAULT_AI_USAGE_RETENTION_DAYS = 180
const DAY_MS = 24 * 3600 * 1000

/** Days AI call records are kept, from config: empty or invalid values use the default, 0 keeps them forever. */
export function aiUsageRetentionDays(value: unknown): number {
    if (value === "" || value === null || value === undefined) return DEFAULT_AI_USAGE_RETENTION_DAYS
    const days = Math.floor(Number(value))
    return Number.isFinite(days) && days >= 0 ? days : DEFAULT_AI_USAGE_RETENTION_DAYS
}

/** Oldest `createdAt` still kept for `days` of AI usage, undefined when usage is kept forever. */
export function aiUsageCutoff(days: number, now = new Date()): Date | undefined {
    return days > 0 ? new Date(now.getTime() - days * DAY_MS) : undefined
}

/**
 * Deletes AI call records created more than `days` ago.
 * @returns Number of deleted records.
 */
export async function purgeOldAiCalls(c: Pick<Collections, "aiCalls">, days: number, now = new Date()): Promise<number> {
    const cutoff = aiUsageCutoff(days, now)
    if (!cutoff) return 0
    const result = await c.aiCalls.deleteMany({createdAt: {$lt: cutoff}})
    return result.deletedCount
}
