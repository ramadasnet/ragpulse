import {expect, test} from "bun:test"

test("a streaming presence poll refreshes a visible visitor without loading messages or marking an ended session", async () => {
    const globals = globalThis as typeof globalThis & Record<string, unknown>
    const session: {_id: string; endedAt?: Date} = {_id: "session"}
    const sightings: string[] = []
    const overrides = {
        defineEventHandler: (handler: unknown) => handler,
        requireChatProject: () => ({_id: "project"}),
        enforceRateLimit: () => {},
        requireChatSession: () => session,
        getQuery: () => ({visible: "1", presenceOnly: "1"}),
        setResponseHeader: (_event: unknown, key: string, value: string) => {
            expect([key, value]).toEqual(["Cache-Control", "no-store"])
        },
        markVisitorSeen: (id: string) => sightings.push(id),
        sendNoContent: (_event: unknown, status: number) => status,
        useCollections: () => {
            throw new Error("A presence-only poll should not read the transcript")
        },
        maybePostEmailFallback: () => {
            throw new Error("A presence-only poll should not post messages")
        }
    }
    const original = Object.keys(overrides).map((key) => [key, Object.getOwnPropertyDescriptor(globals, key)] as const)
    try {
        Object.assign(globals, overrides)
        const {default: poll} = await import("../server/api/chat/[projectId]/sessions/[sid]/index.get")
        const event = {} as Parameters<typeof poll>[0]
        expect(await poll(event)).toBe(204)
        expect(sightings).toEqual(["session"])

        session.endedAt = new Date()
        expect(await poll(event)).toBe(204)
        expect(sightings).toEqual(["session"])
    } finally {
        for (const [key, descriptor] of original) {
            if (descriptor) Object.defineProperty(globals, key, descriptor)
            else delete globals[key]
        }
    }
})
