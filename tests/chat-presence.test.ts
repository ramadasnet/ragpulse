import {expect, test} from "bun:test"
import type {ChatSession} from "../shared/types"
import {markVisitorSeen, visitorInChat} from "../server/utils/questions"

test("a streaming presence poll refreshes a visible visitor without loading messages or marking an ended session", async () => {
    const globals = globalThis as typeof globalThis & Record<string, unknown>
    const visitorSeenAt = new Date(Date.now() - 60_000)
    const session: Pick<ChatSession, "_id" | "endedAt" | "visitorSeenAt" | "visitorPresentAt" | "visitorAway"> = {_id: "session", visitorSeenAt}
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
        markVisitorSeen,
        sendNoContent: (_event: unknown, status: number) => status,
        useCollections: () => ({
            sessions: {
                updateOne: (filter: {_id: string}, update: {$set: Partial<ChatSession>}) => {
                    sightings.push(filter._id)
                    expect(update.$set).toEqual({visitorPresentAt: expect.any(Date)})
                    Object.assign(session, update.$set)
                }
            },
            get messages() {
                throw new Error("A presence-only poll should not read the transcript")
            }
        }),
        maybePostEmailFallback: () => {
            throw new Error("A presence-only poll should not post messages")
        }
    }
    const original = Object.keys(overrides).map((key) => [key, Object.getOwnPropertyDescriptor(globals, key)] as const)
    try {
        Object.assign(globals, overrides)
        const {default: poll} = await import("../server/api/chat/[projectId]/sessions/[sid]/index.get")
        const event = {} as Parameters<typeof poll>[0]
        expect(visitorInChat(session)).toBe(false)
        expect(await poll(event)).toBe(204)
        expect(sightings).toEqual(["session"])
        expect(visitorInChat(session)).toBe(true)
        expect(session.visitorSeenAt).toBe(visitorSeenAt)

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
