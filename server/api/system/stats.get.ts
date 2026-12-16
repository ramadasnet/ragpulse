import type {Db} from "mongodb"
import {AI_PROVIDERS} from "#shared/utils/ai-providers"
import logger from "../../utils/logger"
import {aiUsageCutoff, aiUsageRetentionDays} from "../../utils/ai-usage-retention"

const COLLECTIONS = ["projects", "sources", "faqs", "documents", "chunks", "sessions", "messages", "aiCalls", "questions", "users", "apiTokens", "syncRuns", "locks", "extractions", "settings"] as const

interface UsageTotals {
    calls: number
    failures: number
    promptTokens: number
    completionTokens: number
    cost: number
    costReports: number
}

interface CollectionStat {
    name: string
    count: number
    size: number
    storageSize: number
    indexSize: number
    avgObjSize: number
}

async function collectionStats(db: Db, name: string): Promise<CollectionStat> {
    const empty: CollectionStat = {name, count: 0, size: 0, storageSize: 0, indexSize: 0, avgObjSize: 0}
    try {
        const [row] = await db
            .collection(name)
            .aggregate<any>([{$collStats: {storageStats: {}}}])
            .toArray()
        const s = row?.storageStats
        if (s) {
            return {name, count: Number(s.count || 0), size: Number(s.size || 0), storageSize: Number(s.storageSize || 0), indexSize: Number(s.totalIndexSize || 0), avgObjSize: Number(s.avgObjSize || 0)}
        }
    } catch {
        // $collStats unsupported (or collection missing): fall back to the legacy command
    }
    try {
        const s: any = await db.command({collStats: name})
        return {name, count: Number(s.count || 0), size: Number(s.size || 0), storageSize: Number(s.storageSize || 0), indexSize: Number(s.totalIndexSize || 0), avgObjSize: Number(s.avgObjSize || 0)}
    } catch {
        try {
            return {...empty, count: await db.collection(name).estimatedDocumentCount()}
        } catch {
            return empty
        }
    }
}

async function countPerProject(db: Db, name: string): Promise<Map<string, number>> {
    try {
        const rows = await db
            .collection(name)
            .aggregate<{_id: string; n: number}>([{$group: {_id: "$projectId", n: {$sum: 1}}}])
            .toArray()
        return new Map(rows.map((r) => [String(r._id), r.n]))
    } catch {
        return new Map()
    }
}

export default defineEventHandler(async (event) => {
    await requireAdmin(event)
    const db = await useDb()
    const config = useRuntimeConfig()
    const {projects, sources, messages: messagesCol} = await useCollections()
    // AI call records older than the retention are deleted, so usage covers the same window for every purpose
    const usageRetentionDays = aiUsageRetentionDays(config.ai.usageRetentionDays)
    const usageSince = aiUsageCutoff(usageRetentionDays)
    const inWindow = usageSince ? {createdAt: {$gte: usageSince}} : {}

    const [settings, embedding, dbStats, collections, projectList, chunks, documents, sessions, messages, schedulerRows, nextDue, usageByModel] = await Promise.all([
        getAppSettings(),
        embeddingStatus(),
        db.stats().catch(() => null),
        Promise.all(COLLECTIONS.map((name) => collectionStats(db, name))),
        projects
            .find({}, {projection: {_id: 1, title: 1}})
            .sort({createdAt: 1})
            .toArray(),
        countPerProject(db, "chunks"),
        countPerProject(db, "documents"),
        countPerProject(db, "sessions"),
        countPerProject(db, "messages"),
        sources
            .aggregate<{_id: string; n: number}>([{$group: {_id: "$status", n: {$sum: 1}}}])
            .toArray()
            .catch(() => []),
        sources
            .find({status: "idle", nextSyncAt: {$lt: MANUAL_NEXT_SYNC}}, {projection: {nextSyncAt: 1}})
            .sort({nextSyncAt: 1})
            .limit(1)
            .toArray()
            .catch(() => []),
        messagesCol
            .aggregate<UsageTotals & {_id: string; purposes: Array<UsageTotals & {purpose: string}>}>([
                {$match: {role: "assistant", model: {$type: "string", $ne: ""}, ...inWindow}},
                // Keep historical answers (and answers whose call record could not be saved or is already deleted).
                // Only call records inside the window count as recorded: an answer saved just after the cutoff for a call
                // started just before it is counted here instead, so each answer is counted exactly once.
                {$lookup: {from: "aiCalls", localField: "_id", foreignField: "messageId", pipeline: [{$match: inWindow}, {$project: {_id: 1}}], as: "recorded"}},
                {$match: {"recorded.0": {$exists: false}}},
                {$project: {model: 1, usage: 1, purpose: {$literal: "Chat.answer"}, success: {$literal: true}}},
                {$unionWith: {coll: "aiCalls", pipeline: [{$match: inWindow}]}},
                {
                    $group: {
                        _id: {model: "$model", purpose: "$purpose"},
                        calls: {$sum: 1},
                        failures: {$sum: {$cond: ["$success", 0, 1]}},
                        promptTokens: {$sum: "$usage.promptTokens"},
                        completionTokens: {$sum: "$usage.completionTokens"},
                        cost: {$sum: "$usage.cost"},
                        costReports: {$sum: {$cond: [{$isNumber: "$usage.cost"}, 1, 0]}}
                    }
                },
                {$sort: {calls: -1, "_id.purpose": 1}},
                {$project: {purpose: "$_id.purpose", calls: 1, failures: 1, promptTokens: 1, completionTokens: 1, cost: 1, costReports: 1}},
                {
                    $group: {
                        _id: "$_id.model",
                        calls: {$sum: "$calls"},
                        failures: {$sum: "$failures"},
                        promptTokens: {$sum: "$promptTokens"},
                        completionTokens: {$sum: "$completionTokens"},
                        cost: {$sum: "$cost"},
                        costReports: {$sum: "$costReports"},
                        purposes: {$push: {purpose: "$purpose", calls: "$calls", failures: "$failures", promptTokens: "$promptTokens", completionTokens: "$completionTokens", cost: "$cost", costReports: "$costReports"}}
                    }
                }
            ])
            .toArray()
            .catch((err) => {
                // The other diagnostics must still load when the usage query fails
                logger.warn("System.stats", "Could not aggregate model usage", String(err?.message || err))
                return null
            })
    ])

    const avg = (name: string) => collections.find((c) => c.name === name)?.avgObjSize ?? 0
    const perProject = projectList
        .map((p) => {
            const row = {
                projectId: p._id,
                title: p.title,
                chunks: chunks.get(p._id) ?? 0,
                documents: documents.get(p._id) ?? 0,
                sessions: sessions.get(p._id) ?? 0,
                messages: messages.get(p._id) ?? 0
            }
            // Rough data size estimate from average document sizes
            const estimatedBytes = Math.round(row.chunks * avg("chunks") + row.documents * avg("documents") + row.sessions * avg("sessions") + row.messages * avg("messages"))
            return {...row, estimatedBytes}
        })
        .sort((a, b) => b.estimatedBytes - a.estimatedBytes)

    const status = new Map(schedulerRows.map((r) => [r._id, r.n]))
    let googleDrive: string | null = null
    try {
        googleDrive = config.googleDrive.serviceAccountKey ? parseServiceAccountKey(config.googleDrive.serviceAccountKey).client_email : null
    } catch {}

    const enabledProviders = AI_PROVIDERS.filter((p) => providerEnabled(settings, p.id))

    return {
        db: {
            name: db.databaseName,
            dataSize: Number(dbStats?.dataSize || 0),
            storageSize: Number(dbStats?.storageSize || 0),
            indexSize: Number(dbStats?.indexSize || 0),
            collections: Number(dbStats?.collections || 0),
            objects: Number(dbStats?.objects || 0)
        },
        collections: collections.map(({avgObjSize: _avg, ...c}) => c),
        vectorMode: getVectorMode(),
        embeddingModel: settings.embeddingModel,
        embeddingDimensions: settings.embeddingDimensions,
        embedding,
        perProject,
        usageByModel: (usageByModel ?? []).map(({_id, ...u}) => ({model: _id, ...u})),
        usageError: usageByModel === null,
        /** Days usage covers, 0 when it covers all time */
        usageRetentionDays,
        config: {
            aiProvider: enabledProviders.length > 0,
            // Indexing and retrieval need embeddings, which not every provider has
            embeddingProvider: enabledProviders.some((p) => p.embeddings),
            aiProviders: enabledProviders.map((p) => ({id: p.id, name: p.name, embeddings: p.embeddings, verified: providerVerified(settings, p.id)})),
            smtp: isMailConfigured(),
            ...configuredSignInProviders(config.oauth),
            googleDrive,
            adminUrl: String(config.public.adminUrl || ""),
            chatUrl: String(config.public.chatUrl || "")
        },
        scheduler: {
            queued: status.get("queued") ?? 0,
            syncing: status.get("syncing") ?? 0,
            errors: status.get("error") ?? 0,
            idle: status.get("idle") ?? 0,
            nextDue: nextDue[0]?.nextSyncAt ? new Date(nextDue[0].nextSyncAt).toISOString() : undefined
        }
    }
})
