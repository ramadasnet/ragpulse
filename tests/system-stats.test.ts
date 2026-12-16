import {afterEach, expect, mock, spyOn, test} from "bun:test"
import logger from "../server/utils/logger"

mock.module("#shared/utils/ai-providers", () => import("../shared/utils/ai-providers.ts"))

const globals = globalThis as typeof globalThis & Record<string, unknown>
const names = [
    "defineEventHandler",
    "requireAdmin",
    "useDb",
    "useRuntimeConfig",
    "useCollections",
    "getAppSettings",
    "embeddingStatus",
    "MANUAL_NEXT_SYNC",
    "getVectorMode",
    "providerEnabled",
    "providerVerified",
    "isMailConfigured",
    "configuredSignInProviders",
    "parseServiceAccountKey"
] as const
const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)

afterEach(() => {
    for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globals, name, descriptor)
        else Reflect.deleteProperty(globals, name)
    }
})

const cursor = (rows: unknown[]) => ({toArray: async () => rows, sort: () => cursor(rows), limit: () => cursor(rows)})

function setup(usage: () => Promise<unknown[]>) {
    const collection = {aggregate: () => cursor([]), estimatedDocumentCount: async () => 0}
    Object.assign(globals, {
        defineEventHandler: (handler: unknown) => handler,
        requireAdmin: async () => ({}),
        useDb: async () => ({databaseName: "test", stats: async () => ({}), collection: () => collection, command: async () => ({})}),
        useRuntimeConfig: () => ({googleDrive: {}, oauth: {}, public: {}}),
        useCollections: async () => ({
            projects: {find: () => cursor([{_id: "p", title: "Project"}])},
            sources: {aggregate: () => cursor([{_id: "idle", n: 2}]), find: () => cursor([])},
            messages: {aggregate: () => ({toArray: usage})}
        }),
        getAppSettings: async () => ({embeddingModel: "openai:embed", embeddingDimensions: 1, aiProviders: {}}),
        embeddingStatus: async () => ({model: "openai:embed", total: 0, current: 0}),
        MANUAL_NEXT_SYNC: new Date(8.64e15),
        getVectorMode: () => "fallback",
        providerEnabled: () => false,
        providerVerified: () => false,
        isMailConfigured: () => false,
        configuredSignInProviders: () => ({google: false, microsoft: false}),
        parseServiceAccountKey: () => ({client_email: ""})
    })
}

test("returns model usage with no error flag when the usage query succeeds", async () => {
    setup(async () => [{_id: "openai:chat", calls: 3, failures: 0, promptTokens: 1, completionTokens: 1, cost: 0, costReports: 0, purposes: []}])
    const {default: handler} = await import("../server/api/system/stats.get")
    const stats: any = await (handler as any)({})
    expect(stats.usageError).toBe(false)
    expect(stats.usageByModel).toEqual([{model: "openai:chat", calls: 3, failures: 0, promptTokens: 1, completionTokens: 1, cost: 0, costReports: 0, purposes: []}])
})

test("a failed usage query keeps the other diagnostics and flags usage as unavailable", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => logger)
    setup(async () => Promise.reject(new Error("$unionWith failed")))
    try {
        const {default: handler} = await import("../server/api/system/stats.get")
        const stats: any = await (handler as any)({})
        expect(stats.usageError).toBe(true)
        expect(stats.usageByModel).toEqual([])
        expect(stats.scheduler.idle).toBe(2)
        expect(stats.perProject).toHaveLength(1)
        expect(warn).toHaveBeenCalledWith("System.stats", "Could not aggregate model usage", "$unionWith failed")
    } finally {
        warn.mockRestore()
    }
})
