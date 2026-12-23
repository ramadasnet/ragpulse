import {afterAll, beforeEach, describe, expect, test} from "bun:test"
import type {Project, Question, User} from "../shared/types"
import {requireProjectAccess} from "../server/utils/auth"
import {deleteQuestion} from "../server/utils/questions"
import {learnFaqFromSession} from "../server/utils/session-learning"

const globals = globalThis as typeof globalThis & Record<string, unknown>
const names = ["defineEventHandler", "createError", "getRouterParam", "requireProjectAccess", "useCollections", "deleteQuestion"]
const original = names.map((name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
const answeredAt = new Date(Date.UTC(2026, 0, 1))

let questions: Partial<Question>[] = []
let sessionUpdates: unknown[] = []

beforeEach(() => {
    questions = [
        {_id: "open", projectId: "p1", sessionId: "s1", status: "open"},
        {_id: "open-too", projectId: "p1", sessionId: "s2", status: "open"},
        {_id: "open-last", projectId: "p1", sessionId: "s2", status: "open"},
        {_id: "answered", projectId: "p1", sessionId: "s1", status: "answered", answeredAt, faqId: "faq"},
        {_id: "dismissed", projectId: "p1", sessionId: "s1", status: "dismissed"},
        {_id: "dismissed-answered", projectId: "p1", sessionId: "s1", status: "dismissed", answeredAt},
        {_id: "other", projectId: "p2", sessionId: "s3", status: "open"}
    ]
    sessionUpdates = []
    const matches = (filter: object) => (q: Partial<Question>) => Object.entries(filter).every(([key, value]) => q[key as keyof Question] === value)
    Object.assign(globals, {
        defineEventHandler: (handler: unknown) => handler,
        createError: (error: object) => Object.assign(new Error(), error),
        getRouterParam: (event: {params: Record<string, string>}, name: string) => event.params[name],
        requireProjectAccess,
        deleteQuestion,
        // Only these collections and operations exist: deleting messages, sessions or FAQ entries would fail
        useCollections: async () => ({
            projects: {findOne: async ({_id}: {_id: string}) => ({_id})},
            questions: {
                findOne: async (filter: object) => questions.find(matches(filter)) ?? null,
                findOneAndDelete: async (filter: object) => {
                    const index = questions.findIndex(matches(filter))
                    return index < 0 ? null : questions.splice(index, 1)[0]
                },
                countDocuments: async (filter: object) => questions.filter(matches(filter)).length
            },
            sessions: {updateOne: async (filter: object, update: object) => sessionUpdates.push({...filter, ...update})}
        })
    })
})

afterAll(() => {
    for (const [name, descriptor] of original) {
        if (descriptor) Object.defineProperty(globals, name, descriptor)
        else delete globals[name]
    }
})

describe("deleting an escalated question", () => {
    const remove = async (qid: string, user: Partial<User>, id = "p1") => {
        const {default: handler} = await import("../server/api/projects/[id]/questions/[qid]/index.delete")
        return handler({params: {id, qid}, context: {user}} as unknown as Parameters<typeof handler>[0])
    }
    const replier: Partial<User> = {role: "assistant", email: "sam@example.test", projects: [{projectId: "p1", permissions: ["questions:reply"]}]}

    test("is refused without the escalated questions permission, or for a question of another project", async () => {
        const before = [...questions]
        const reader: Partial<User> = {role: "assistant", projects: [{projectId: "p1", permissions: ["sessions:read", "sources:manage"]}]}
        await expect(remove("open", reader)).rejects.toMatchObject({statusCode: 403})
        await expect(remove("other", replier, "p2")).rejects.toMatchObject({statusCode: 403})
        await expect(remove("other", replier)).rejects.toMatchObject({statusCode: 404})
        expect(questions).toEqual(before)
        expect(sessionUpdates).toEqual([])
    })

    test("an open question is no longer counted, and the last one gives the chat back to the assistant", async () => {
        expect(await remove("open-too", replier)).toEqual({ok: true})
        expect(sessionUpdates).toEqual([{_id: "s2", $inc: {unansweredCount: -1}}])
        await remove("open-last", replier)
        expect(sessionUpdates.slice(1)).toEqual([
            {_id: "s2", $inc: {unansweredCount: -1}},
            {_id: "s2", $unset: {humanHandledAt: "", humanHandledBy: ""}}
        ])
        await expect(remove("open-last", replier)).rejects.toMatchObject({statusCode: 404})
        expect(sessionUpdates).toHaveLength(3)
    })

    test("a resolved question leaves the unanswered count and a takeover alone", async () => {
        await remove("dismissed", replier)
        expect(sessionUpdates).toEqual([])
        await remove("answered", replier)
        expect(sessionUpdates).toEqual([{_id: "s1", $max: {deletedAnswerAt: answeredAt}}])
        await remove("dismissed-answered", replier)
        expect(sessionUpdates).toEqual([
            {_id: "s1", $max: {deletedAnswerAt: answeredAt}},
            {_id: "s1", $max: {deletedAnswerAt: answeredAt}}
        ])
    })

    test("its answer is not learned again when the conversation is finished", async () => {
        const messages = [{role: "agent", content: "Use the reset link.", createdAt: answeredAt}]
        Object.assign(globals, {
            useCollections: async () => ({
                messages: {find: () => ({sort: () => ({limit: () => ({toArray: async () => [...messages]})})})},
                questions: {findOne: async () => null}
            })
        })
        const result = await learnFaqFromSession({_id: "p1"} as Project, {_id: "s1", deletedAnswerAt: answeredAt} as Parameters<typeof learnFaqFromSession>[1])
        expect(result).toEqual({skipped: "the answered questions of this conversation are already in the FAQ"})
    })
})
