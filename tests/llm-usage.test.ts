import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from "bun:test"
import type {AiCall} from "../server/utils/db"
import logger from "../server/utils/logger"
import {aiUsageCutoff, aiUsageRetentionDays, purgeOldAiCalls} from "../server/utils/ai-usage-retention"

mock.module("#shared/utils/ai-providers", () => import("../shared/utils/ai-providers.ts"))
const {chatCompletion, createEmbeddings, recordAiCall, streamChatCompletion} = await import("../server/utils/llm")

const globals = ["fetch", "useRuntimeConfig", "getAppSettings", "useCollections", "createError", "embeddingKey"] as const
const savedGlobals = globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const calls: AiCall[] = []
const fetchMock = mock<(url: string, init?: RequestInit) => Promise<Response>>()
const settings = {
    aiProviders: {openrouter: {apiKey: "test"}, openai: {apiKey: "test"}},
    fallbackModel: "openai:fallback",
    embeddingModel: "openai:embed"
}

beforeEach(() => {
    calls.length = 0
    fetchMock.mockReset()
    Object.assign(globalThis, {
        fetch: fetchMock,
        useRuntimeConfig: () => ({openrouter: {}, public: {}}),
        getAppSettings: async () => settings,
        useCollections: async () => ({aiCalls: {insertOne: async (call: AiCall) => calls.push(call)}}),
        createError: (opts: {statusCode: number}) => Object.assign(new Error("Request failed"), opts),
        embeddingKey: () => "openai:embed#1"
    })
})

afterEach(() => {
    for (const [name, descriptor] of savedGlobals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
    }
})

test("records explicit and unprefixed ids for the same provider model under one key", async () => {
    fetchMock.mockImplementation(async () => Response.json({choices: [{message: {content: "yes"}}]}))
    const opts = {messages: [], log: {action: "Chat.translate", context: []}}
    await chatCompletion({...opts, model: "vendor/model"})
    await chatCompletion({...opts, model: "openrouter:vendor/model"})

    expect(fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body)).model])).toEqual([
        ["https://openrouter.ai/api/v1/chat/completions", "vendor/model"],
        ["https://openrouter.ai/api/v1/chat/completions", "vendor/model"]
    ])
    expect(calls.map(({model}) => model)).toEqual(["openrouter:vendor/model", "openrouter:vendor/model"])
})

test("records a decision call, reasoning retry, and fallback separately", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, {status: 400}))
    fetchMock.mockResolvedValueOnce(Response.json({}, {status: 500}))
    fetchMock.mockResolvedValueOnce(Response.json({choices: [{message: {content: "yes"}}], usage: {prompt_tokens: 5, completion_tokens: 2, cost: 0}}))
    const result = await chatCompletion({
        model: "openrouter:jev",
        messages: [{role: "user", content: "not stored"}],
        noReasoning: true,
        projectId: "p",
        log: {action: "Questions.classify", context: []}
    })
    expect(result.content).toBe("yes")
    expect(calls.map(({model, success}) => [model, success])).toEqual([
        ["openrouter:jev", false],
        ["openrouter:jev", false],
        ["openai:fallback", true]
    ])
    expect(calls.every((call) => call.purpose === "Questions.classify" && call.projectId === "p" && call.createdAt instanceof Date)).toBe(true)
    expect(calls[2]?.usage).toEqual({promptTokens: 5, completionTokens: 2, cost: 0})
})

test("records a request aborted in flight but not the retry with its expired signal", async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(async (_url, init) => {
        init?.signal?.throwIfAborted()
        controller.abort()
        init?.signal?.throwIfAborted()
        throw new Error("Expected the request to be aborted")
    })
    const opts = {messages: [], signal: controller.signal, log: {action: "Questions.dedupe", context: []}}
    // The question comparison retries with the project model on the same signal.
    const retry = chatCompletion({...opts, model: "openrouter:decision"}).catch(() => chatCompletion({...opts, model: "openai:chat"}))
    await expect(retry).rejects.toMatchObject({name: "AbortError"})

    expect(calls.map(({model, success}) => [model, success])).toEqual([["openrouter:decision", false]])
    expect(fetchMock).toHaveBeenCalledTimes(1)
})

test("links only the successful answer stream to the saved message", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({}, {status: 500}))
    fetchMock.mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\ndata: {"usage":{"prompt_tokens":4,"completion_tokens":1}}\ndata: [DONE]\n'))
    const events = []
    for await (const event of streamChatCompletion({
        model: "openrouter:chat",
        messages: [],
        messageId: "answer",
        log: {action: "Chat.answer", context: []}
    }))
        events.push(event)

    expect(events.map(({type}) => type)).toEqual(["model", "delta", "usage"])
    expect(calls.map(({model, messageId, success}) => [model, messageId, success])).toEqual([
        ["openrouter:chat", undefined, false],
        ["openai:fallback", "answer", true]
    ])
    expect(calls[1]?.usage?.promptTokens).toBe(4)
})

test("counts embedding retries and keeps provider-reported usage per batch", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, {status: 429, headers: {"Retry-After": "0"}}))
    fetchMock.mockResolvedValueOnce(Response.json({data: Array.from({length: 64}, (_, index) => ({index, embedding: [1]})), usage: {total_tokens: 64}}))
    fetchMock.mockResolvedValueOnce(Response.json({data: [{index: 0, embedding: [1]}]}))
    const result = await createEmbeddings(Array(65).fill("test"), {purpose: "Ingest.embed", projectId: "p"})

    expect(result.tokens).toBe(64)
    expect(result.embeddings).toHaveLength(65)
    expect(calls.map(({success, usage}) => [success, usage?.promptTokens])).toEqual([
        [false, undefined],
        [true, 64],
        [true, undefined]
    ])
})

test("a stalled usage write is abandoned after the timeout and logged, not thrown", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => logger)
    Object.assign(globalThis, {useCollections: async () => ({aiCalls: {insertOne: () => new Promise(() => {})}})})
    try {
        const startedAt = Date.now()
        await expect(recordAiCall({model: "openai:chat", purpose: "Chat.answer", success: true}, 20)).resolves.toBeUndefined()
        expect(Date.now() - startedAt).toBeLessThan(1000)
        expect(warn).toHaveBeenCalledWith("AI.usage", "Could not record request", "Chat.answer", "openai:chat", "Timed out after 20 ms")
    } finally {
        warn.mockRestore()
    }
})

test("a failed usage write is logged, not thrown", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => logger)
    Object.assign(globalThis, {useCollections: async () => ({aiCalls: {insertOne: async () => Promise.reject(new Error("write failed"))}})})
    try {
        await expect(recordAiCall({model: "openai:chat", purpose: "Chat.answer", success: false})).resolves.toBeUndefined()
        expect(warn).toHaveBeenCalledWith("AI.usage", "Could not record request", "Chat.answer", "openai:chat", "write failed")
    } finally {
        warn.mockRestore()
    }
})

describe("AI usage retention", () => {
    const now = new Date("2026-06-01T00:00:00Z")
    const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 3600 * 1000)

    function aiCalls(docs: Array<Pick<AiCall, "purpose" | "createdAt">>) {
        return {
            docs,
            deleteMany: async (filter: any) => {
                const before = docs.length
                docs.splice(0, docs.length, ...docs.filter((d) => !(d.createdAt < filter.createdAt.$lt)))
                return {deletedCount: before - docs.length}
            }
        }
    }

    test("parses the retention period", () => {
        expect(aiUsageRetentionDays(undefined)).toBe(180)
        expect(aiUsageRetentionDays("")).toBe(180)
        expect(aiUsageRetentionDays("abc")).toBe(180)
        expect(aiUsageRetentionDays(-5)).toBe(180)
        expect(aiUsageRetentionDays("30")).toBe(30)
        expect(aiUsageRetentionDays(0)).toBe(0)
    })

    test("deletes call records older than the retention period", async () => {
        const c = aiCalls([
            {purpose: "old", createdAt: daysAgo(200)},
            {purpose: "edge", createdAt: daysAgo(180)},
            {purpose: "recent", createdAt: daysAgo(1)}
        ])
        expect(await purgeOldAiCalls({aiCalls: c} as any, 180, now)).toBe(1)
        expect(c.docs.map((d) => d.purpose)).toEqual(["edge", "recent"])
    })

    test("keeps every call record when disabled", async () => {
        const c = aiCalls([{purpose: "old", createdAt: daysAgo(5000)}])
        expect(await purgeOldAiCalls({aiCalls: c} as any, 0, now)).toBe(0)
        expect(aiUsageCutoff(0, now)).toBeUndefined()
        expect(c.docs).toHaveLength(1)
    })
})
