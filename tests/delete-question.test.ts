import {afterAll, afterEach, beforeEach, describe, expect, jest, setSystemTime, test} from "bun:test"
import type {ChatSession, Project, User} from "../shared/types"
import {requireProjectAccess} from "../server/utils/auth"
import {purgeOldQuestions} from "../server/utils/chat-retention"
import {claimHumanHandling, deleteQuestion, dismissQuestion, draftAnswerFromChat, finishPendingDeletions, reopenQuestion, replyToQuestion, sendDueAnswerEmails} from "../server/utils/questions"
import {cleanFaqText, finishSession, learnFaqFromSession} from "../server/utils/session-learning"
import {fakeCollection} from "./fake-collection"

const globals = globalThis as typeof globalThis & Record<string, any>
const names = [
    "defineEventHandler",
    "createError",
    "getRouterParam",
    "requireProjectAccess",
    "useCollections",
    "deleteQuestion",
    "newId",
    "getAppSettings",
    "sessionEnded",
    "hasAiProvider",
    "cleanFaqText",
    "indexFaq",
    "sendMail",
    "escapeHtml",
    "publicUrl",
    "acquireLock",
    "releaseLock",
    "chatCompletion",
    "projectModel"
]
const original = names.map((name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
const minute = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n))
const answeredAt = minute(0)
const author = {name: "Sam", via: "admin"} as const

let db: Record<"projects" | "questions" | "sessions" | "messages" | "faqs", any>
let mails: string[] = []
/** Runs inside the next read of a project: the first await of a reply, and the last one of the email worker */
let onProjectRead: (() => Promise<unknown>) | undefined
let onMail: (() => Promise<unknown>) | undefined
let onIndex: (() => Promise<unknown>) | undefined

const get = (id: string) => db.questions.findOne({_id: id})
const session = (id: string) => db.sessions.findOne({_id: id}) as Promise<ChatSession>
/** Longer than a reply or email can hold its question without renewing it */
const outlastHold = () => setSystemTime(new Date(Date.now() + 10 * 60_000))

/** Makes the next matching write fail, like a lost connection. */
function failOnce(collection: any, method: string, when: (update: any) => boolean = () => true) {
    const run = collection[method].bind(collection)
    collection[method] = async (filter: unknown, update: unknown, ...rest: unknown[]) => {
        if (!when(update)) return run(filter, update, ...rest)
        collection[method] = run
        throw new Error("write failed")
    }
}

beforeEach(async () => {
    setSystemTime()
    mails = []
    onProjectRead = onMail = onIndex = undefined
    db = {projects: fakeCollection(), questions: fakeCollection(), sessions: fakeCollection(), messages: fakeCollection(), faqs: fakeCollection()}
    const base = {projectId: "p1", question: "How do I export?", visitorName: "Visitor", visitorEmail: "visitor@example.test", reason: "user_request", userSpecific: false, createdAt: minute(1)}
    for (const _id of ["p1", "p2"]) await db.projects.insertOne({_id, title: "Test"})
    for (const [_id, unansweredCount] of Object.entries({s1: 1, s2: 2, s3: 1})) await db.sessions.insertOne({_id, unansweredCount, messageCount: 0, humanHandledAt: minute(2)})
    for (const q of [
        {_id: "open", sessionId: "s1", status: "open"},
        {_id: "open-too", sessionId: "s2", status: "open"},
        {_id: "open-last", sessionId: "s2", status: "open"},
        {_id: "answered", sessionId: "s1", status: "answered", answer: "Use Export.", answeredAt, faqId: "faq"},
        {_id: "dismissed", sessionId: "s1", status: "dismissed"},
        {_id: "other", projectId: "p2", sessionId: "s3", status: "open"}
    ])
        await db.questions.insertOne({...base, ...q})
    const findProject = db.projects.findOne.bind(db.projects)
    db.projects.findOne = async (filter: unknown) => {
        const hook = onProjectRead
        onProjectRead = undefined
        await hook?.()
        return findProject(filter)
    }
    let ids = 0
    Object.assign(globals, {
        defineEventHandler: (handler: unknown) => handler,
        createError: (error: object) => Object.assign(new Error(), error),
        getRouterParam: (event: {params: Record<string, string>}, name: string) => event.params[name],
        requireProjectAccess,
        deleteQuestion,
        useCollections: async () => db,
        newId: () => `id${++ids}`,
        getAppSettings: async () => ({answerEmailDelayMinutes: 0}),
        sessionEnded: async () => false,
        hasAiProvider: async () => false,
        cleanFaqText,
        indexFaq: async () => onIndex?.(),
        sendMail: async ({to}: {to: string}) => {
            await onMail?.()
            mails.push(to)
            return true
        },
        escapeHtml: (value: string) => value,
        publicUrl: () => "https://example.test/chat",
        acquireLock: async () => true,
        releaseLock: async () => {}
    })
})

afterAll(() => {
    setSystemTime()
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
        const reader: Partial<User> = {role: "assistant", projects: [{projectId: "p1", permissions: ["sessions:read", "sources:manage"]}]}
        await expect(remove("open", reader)).rejects.toMatchObject({statusCode: 403})
        await expect(remove("other", replier, "p2")).rejects.toMatchObject({statusCode: 403})
        await expect(remove("other", replier)).rejects.toMatchObject({statusCode: 404})
        expect(await db.questions.countDocuments({})).toBe(6)
        expect(await session("s3")).toMatchObject({unansweredCount: 1})
    })

    test("an open question is no longer counted, and the last one gives the chat back to the assistant", async () => {
        expect(await remove("open-too", replier)).toEqual({ok: true})
        expect(await session("s2")).toMatchObject({unansweredCount: 1, humanHandledAt: minute(2)})
        await remove("open-last", replier)
        const after = await session("s2")
        expect(after.unansweredCount).toBe(0)
        expect(after.humanHandledAt).toBeUndefined()
        await expect(remove("open-last", replier)).rejects.toMatchObject({statusCode: 404})
        expect((await session("s2")).unansweredCount).toBe(0)
    })

    test("a resolved question leaves the unanswered count and a takeover alone", async () => {
        await remove("dismissed", replier)
        expect((await session("s1")).deletedAnswerAt).toBeUndefined()
        await remove("answered", replier)
        expect(await session("s1")).toMatchObject({unansweredCount: 1, humanHandledAt: minute(2), deletedAnswerAt: answeredAt})
        expect(await get("answered")).toBeNull()
    })

    test("its answer is not learned again when the conversation is finished", async () => {
        await db.messages.insertOne({_id: "m", sessionId: "s2", role: "agent", content: "Use the reset link.", createdAt: answeredAt})
        const result = await learnFaqFromSession({_id: "p1"} as Project, {_id: "s2", deletedAnswerAt: answeredAt} as ChatSession)
        expect(result).toEqual({skipped: "the answered questions of this conversation are already in the FAQ"})
    })

    test("its answer is not learned again while the conversation is being finished", async () => {
        await db.messages.insertOne({_id: "m", sessionId: "s1", role: "agent", content: "Use Export.", createdAt: answeredAt})
        let learned = 0
        globals.hasAiProvider = async () => true
        globals.projectModel = async () => "model"
        globals.chatCompletion = async () => {
            learned++
            return {content: `{"skip": "test"}`}
        }
        const skipped = {skipped: "the answered questions of this conversation are already in the FAQ"}
        const learn = () => learnFaqFromSession({_id: "p1"} as Project, {_id: "s1"} as ChatSession)

        // Marked as deleted, but not recorded in the conversation yet
        failOnce(db.sessions, "updateOne")
        await expect(deleteQuestion("answered", "admin")).rejects.toThrow("write failed")
        expect(await learn()).toEqual(skipped)
        // Deleted after the conversation was read
        await finishPendingDeletions()
        expect(await learn()).toEqual(skipped)

        // Deleted right after the deleted answers were read
        await db.questions.insertOne({_id: "later", projectId: "p1", sessionId: "s1", status: "answered", answeredAt: minute(5), createdAt: minute(4)})
        await db.messages.insertOne({_id: "m5", sessionId: "s1", role: "agent", content: "Use Import.", createdAt: minute(5)})
        const findSession = db.sessions.findOne.bind(db.sessions)
        db.sessions.findOne = async (filter: unknown, options?: {projection?: {deletedAnswerAt?: 1}}) => {
            const found = await findSession(filter)
            if (options?.projection?.deletedAnswerAt) {
                db.sessions.findOne = findSession
                await deleteQuestion("later", "admin")
            }
            return found
        }
        const result = await finishSession({session: {_id: "s1", projectId: "p1"} as ChatSession, finished: true, author})
        expect(result.learned).toEqual(skipped)
        expect(await get("later")).toBeNull()
        expect(learned).toBe(0)
    })

    test("a dismissed question deleted before reopen claims it returns 404 instead of reporting reopened", async () => {
        const runUpdate = db.questions.updateOne.bind(db.questions)
        db.questions.updateOne = async (filter: unknown, update: unknown) => {
            db.questions.updateOne = runUpdate
            await deleteQuestion("dismissed", "admin")
            return runUpdate(filter, update)
        }
        await expect(reopenQuestion("dismissed", "admin")).rejects.toMatchObject({statusCode: 404})
        expect((await session("s1")).unansweredCount).toBe(1)
    })
})

describe("deleting a question while it is answered", () => {
    const reply = (questionId = "open") => replyToQuestion({questionId, answer: "Use Export.", author})
    const nothingSent = async () => {
        expect(mails).toEqual([])
        expect(await db.messages.countDocuments({})).toBe(0)
        expect(await db.faqs.countDocuments({})).toBe(0)
    }

    test.each(["open", "answered"])("a question deleted before the reply claims it (%s) gets no message, email or FAQ entry", async (id) => {
        onProjectRead = () => deleteQuestion(id, "admin")
        await expect(reply(id)).rejects.toMatchObject({statusCode: 409})
        await nothingSent()
        expect((await session("s1")).unansweredCount).toBe(id === "open" ? 0 : 1)
        expect(await get(id)).toBeNull()
    })

    test("deletion is refused until the reply finished", async () => {
        const refused: unknown[] = []
        const tryDelete = () => deleteQuestion("open", "admin").catch((err) => refused.push(err.statusCode))
        onMail = tryDelete
        onIndex = tryDelete
        const result = await reply()
        expect(refused).toEqual([409, 409])
        expect(result).toMatchObject({email: "sent", question: {status: "answered"}})
        expect(await get("open")).toMatchObject({status: "answered", faqId: result.faq!._id, sending: []})
        expect((await session("s1")).unansweredCount).toBe(0)
        await deleteQuestion("open", "admin")
        expect(await get("open")).toBeNull()
        expect((await session("s1")).unansweredCount).toBe(0)
    })

    test("a failed reply does not keep the question from being deleted", async () => {
        failOnce(db.messages, "insertOne")
        await expect(reply()).rejects.toThrow("write failed")
        expect(await get("open")).toMatchObject({status: "open", sending: []})
        await deleteQuestion("open", "admin")
        expect((await session("s1")).unansweredCount).toBe(0)
    })

    test("a crashed reply blocks deletion only until its hold expires", async () => {
        await db.questions.updateOne({_id: "open"}, {$push: {sending: {id: "crashed", until: new Date(Date.now() + 60_000)}}})
        await expect(deleteQuestion("open", "admin")).rejects.toMatchObject({statusCode: 409})
        outlastHold()
        await deleteQuestion("open", "admin")
        expect(await get("open")).toBeNull()
    })

    test("a reply that outlasts its hold sends nothing more once the question is deleted", async () => {
        globals.getAppSettings = async () => {
            outlastHold()
            await deleteQuestion("open", "admin").catch(() => {})
            return {answerEmailDelayMinutes: 0}
        }
        await expect(reply()).rejects.toMatchObject({statusCode: 409})
        expect(mails).toEqual([])
        expect(await db.faqs.countDocuments({})).toBe(0)
        const after = await session("s1")
        expect(after.unansweredCount).toBe(0)
        expect(after.humanHandledAt).toBeUndefined()
    })

    test("rolling back a reply never counts a deleted question as open again", async () => {
        db.messages.insertOne = async () => {
            outlastHold()
            await deleteQuestion("open", "admin")
            throw new Error("write failed")
        }
        await expect(reply()).rejects.toThrow("write failed")
        const after = await session("s1")
        expect(after.unansweredCount).toBe(0)
        expect(after.humanHandledAt).toBeUndefined()
        expect(await get("open")).toBeNull()
    })

    /** Runs `change` after the reply placed its hold, before it does anything else. */
    const whileReplying = (change: () => Promise<unknown>) => {
        globals.sessionEnded = async () => {
            await change()
            return false
        }
    }
    const deleteAfterHold = (id: string) => async () => {
        outlastHold()
        await deleteQuestion(id, "admin")
    }
    const saveOnly = {answer: "Use Import.", author, postToChat: false, notifyVisitor: false, addToFaq: false}

    test.each(["open", "answered"])("a reply that stalls past its hold before posting (%s) posts nothing once the question is deleted", async (id) => {
        whileReplying(deleteAfterHold(id))
        await expect(reply(id)).rejects.toMatchObject({statusCode: 409, statusMessage: expect.stringContaining("deleted")})
        await nothingSent()
        expect((await session("s1")).unansweredCount).toBe(id === "open" ? 0 : 1)
        expect(await get(id)).toBeNull()
    })

    test.each(["open", "answered"])("an answer that is only saved (%s) is not reported as saved once the question is deleted", async (id) => {
        whileReplying(deleteAfterHold(id))
        await expect(replyToQuestion({...saveOnly, questionId: id})).rejects.toMatchObject({statusCode: 409, statusMessage: expect.stringContaining("deleted")})
        expect((await session("s1")).unansweredCount).toBe(id === "open" ? 0 : 1)
    })

    test("a question dismissed or reopened during the reply keeps its status and what was already delivered", async () => {
        onIndex = () => dismissQuestion("open", "admin")
        const result = await reply()
        expect(result).toMatchObject({email: "sent", message: {content: "Use Export."}})
        expect(await get("open")).toMatchObject({status: "dismissed", answer: "Use Export."})
        expect(await db.messages.countDocuments({})).toBe(1)
        // The answer was stored before the question was dismissed and reopened
        whileReplying(async () => {
            await dismissQuestion("open-too", "admin")
            await reopenQuestion("open-too", "admin")
        })
        await replyToQuestion({...saveOnly, questionId: "open-too"})
        expect(await get("open-too")).toMatchObject({status: "open", answer: "Use Import."})
        expect((await session("s2")).unansweredCount).toBe(2)
    })

    test("a follow-up that could not be saved because the question was dismissed is not reported as saved or deleted", async () => {
        whileReplying(() => dismissQuestion("answered", "admin"))
        await expect(replyToQuestion({...saveOnly, questionId: "answered"})).rejects.toMatchObject({statusCode: 409, statusMessage: expect.stringContaining("changed")})
        expect(await get("answered")).toMatchObject({status: "dismissed", answer: "Use Export."})
    })
})

describe("deleting a question while a slow mail server takes its answer", () => {
    /** Sends for 10 minutes, with one failed renewal, then tries to delete the question. */
    const slowMail = (id: string, refused: unknown[]) => async () => {
        failOnce(db.questions, "updateOne", (update) => !!update.$set?.["sending.$.until"])
        for (let i = 0; i < 60; i++) {
            jest.advanceTimersByTime(10_000)
            for (let tick = 0; tick < 5; tick++) await Promise.resolve()
        }
        await deleteQuestion(id, "admin").catch((err) => refused.push(err.statusCode))
    }
    beforeEach(() => void jest.useFakeTimers())
    afterEach(() => void jest.useRealTimers())

    test("a reply keeps its hold until the email is sent", async () => {
        const refused: unknown[] = []
        onMail = slowMail("open", refused)
        expect(await replyToQuestion({questionId: "open", answer: "Use Export.", author})).toMatchObject({email: "sent"})
        expect(refused).toEqual([409])
        expect(jest.getTimerCount()).toBe(0)
        await deleteQuestion("open", "admin")
    })

    test.each(["sent", "failed", "crashed"])("the worker keeps its hold until the email is %s, and not longer", async (outcome) => {
        await db.questions.updateOne({_id: "answered"}, {$set: {visitorEmailDueAt: minute(1)}})
        const refused: unknown[] = []
        const send = slowMail("answered", refused)
        globals.sendMail = async () => {
            await send()
            if (outcome === "crashed") throw new Error("mail failed")
            return outcome === "sent"
        }
        const run = sendDueAnswerEmails(1)
        if (outcome === "crashed") await expect(run).rejects.toThrow("mail failed")
        else expect(await run).toMatchObject({[outcome]: 1})
        expect(refused).toEqual([409])
        expect(jest.getTimerCount()).toBe(0)
        await deleteQuestion("answered", "admin")
    })
})

describe("cleaning up old questions while they change", () => {
    const now = minute(60 * 24 * 10)
    const purge = () => purgeOldQuestions(db as any, 5, now)
    /** Runs `change` right before the cleanup deletes anything. */
    const beforeDeleting = (change: () => Promise<unknown>) => {
        const run = db.questions.deleteMany.bind(db.questions)
        db.questions.deleteMany = async (filter: unknown) => {
            await change()
            return run(filter)
        }
    }
    const open = (sessionId: string) => db.questions.countDocuments({sessionId, status: "open"})

    test("a question deleted by the team meanwhile is counted once", async () => {
        await db.questions.updateOne({_id: "open-last"}, {$set: {createdAt: now}})
        beforeDeleting(() => deleteQuestion("open-too", "admin"))
        await purge()
        expect(await session("s2")).toMatchObject({unansweredCount: 1, humanHandledAt: minute(2)})
        expect(await open("s2")).toBe(1)
    })

    test("a deletion that is not finished yet is counted once", async () => {
        await db.questions.updateOne({_id: "open-last"}, {$set: {createdAt: now}})
        beforeDeleting(async () => {
            failOnce(db.sessions, "updateOne")
            await deleteQuestion("open-too", "admin").catch(() => {})
        })
        await purge()
        await finishPendingDeletions()
        expect((await session("s2")).unansweredCount).toBe(1)
    })

    test.each([
        ["answered", () => replyToQuestion({questionId: "open", answer: "Use Export.", author})],
        ["dismissed", () => dismissQuestion("open", "admin")],
        ["reopened", () => reopenQuestion("dismissed", "admin")]
    ] as const)("a question %s meanwhile leaves the right count", async (_, change) => {
        await db.questions.insertOne({_id: "recent", projectId: "p1", sessionId: "s1", status: "open", createdAt: now})
        await db.sessions.updateOne({_id: "s1"}, {$inc: {unansweredCount: 1}})
        beforeDeleting(change)
        await purge()
        expect((await session("s1")).unansweredCount).toBe(1)
        expect(await db.questions.find({sessionId: "s1"}).toArray()).toMatchObject([{_id: "recent"}])
    })

    test("old questions are all deleted, and their chats given back to the assistant", async () => {
        expect(await purge()).toBe(6)
        for (const id of ["s1", "s2", "s3"]) {
            const after = await session(id)
            expect(after.unansweredCount).toBe(0)
            expect(after.humanHandledAt).toBeUndefined()
        }
    })

    test("a question that is being answered is left for the next run", async () => {
        onMail = purge
        expect(await replyToQuestion({questionId: "open", answer: "Use Export.", author})).toMatchObject({email: "sent"})
        expect(await get("open")).toMatchObject({status: "answered"})
        await purge()
        expect(await get("open")).toBeNull()
        expect((await session("s1")).unansweredCount).toBe(0)
    })
})

describe("deleting a question while its answer is emailed", () => {
    beforeEach(() => db.questions.updateOne({_id: "answered"}, {$set: {visitorEmailDueAt: minute(1)}}))

    test("a pending email is not sent after the deletion", async () => {
        await deleteQuestion("answered", "admin")
        expect(await sendDueAnswerEmails()).toEqual({sent: 0, skipped: 0, failed: 0})
        expect(mails).toEqual([])
    })

    test("deletion is refused once the worker is sending the email", async () => {
        const refused: unknown[] = []
        const tryDelete = () => deleteQuestion("answered", "admin").catch((err) => refused.push(err.statusCode))
        onProjectRead = tryDelete
        onMail = tryDelete
        expect(await sendDueAnswerEmails()).toEqual({sent: 1, skipped: 0, failed: 0})
        expect(refused).toEqual([409, 409])
        expect(await get("answered")).toMatchObject({visitorNotifiedAt: expect.any(Date), sending: []})
        await deleteQuestion("answered", "admin")
        expect(await get("answered")).toBeNull()
    })

    test("a worker that outlasts its hold does not email a deleted question", async () => {
        onProjectRead = async () => {
            outlastHold()
            await deleteQuestion("answered", "admin")
        }
        expect(await sendDueAnswerEmails()).toEqual({sent: 0, skipped: 1, failed: 0})
        expect(mails).toEqual([])
    })

    test("a failed email is retried by the next run", async () => {
        globals.sendMail = async () => false
        expect(await sendDueAnswerEmails(1)).toEqual({sent: 0, skipped: 0, failed: 1})
        expect(await get("answered")).toMatchObject({visitorEmailDueAt: minute(1), sending: []})
    })
})

test("replies written for a deleted question are not attributed to an earlier open one", async () => {
    // Asked at 1 (open-too), 3 and 7 (open-last, repeated), and again at 5 (open-too, repeated)
    await db.questions.updateOne({_id: "open-too"}, {$set: {repeatedAt: [minute(5)]}})
    await db.questions.updateOne({_id: "open-last"}, {$set: {createdAt: minute(3), repeatedAt: [minute(7)]}})
    for (const at of [2, 4, 6, 8]) await db.messages.insertOne({_id: `m${at}`, sessionId: "s2", role: "agent", content: `Reply ${at}`, createdAt: minute(at)})
    const draft = async () => draftAnswerFromChat(await get("open-too"), {_id: "p1"} as Project)
    const expected = {humanReplies: 2, draft: "Reply 2\n\nReply 6"}
    expect(await draft()).toEqual(expected)
    // Also while the deletion is not finished
    failOnce(db.sessions, "updateOne")
    await expect(deleteQuestion("open-last", "admin")).rejects.toThrow("write failed")
    expect(await draft()).toEqual(expected)
    await deleteQuestion("open-last", "admin")
    expect(await get("open-last")).toBeNull()
    expect(await draft()).toEqual(expected)
})

describe("a deletion that fails halfway", () => {
    const steps: Array<[string, () => void]> = [
        ["updating the count", () => failOnce(db.sessions, "updateOne", (update) => !!update.$inc)],
        ["giving the chat back", () => failOnce(db.sessions, "updateOne", (update) => !!update.$unset)],
        ["removing the question", () => failOnce(db.questions, "deleteOne")]
    ]
    const finishers: Array<[string, () => Promise<unknown>]> = [
        ["deleting again", () => deleteQuestion("open", "admin")],
        ["the scheduler", finishPendingDeletions]
    ]

    test.each(steps.flatMap(([step, fail]) => finishers.map(([by, finish]) => [step, by, fail, finish] as const)))("%s is finished by %s, counting it once", async (_step, _by, fail, finish) => {
        fail()
        await expect(deleteQuestion("open", "admin")).rejects.toThrow("write failed")
        // Only ids and dates are left, and it can't be answered
        expect(await get("open")).toEqual({_id: "open", projectId: "p1", sessionId: "s1", createdAt: minute(1), deletion: {wasOpen: true, at: expect.any(Date)}})
        await expect(replyToQuestion({questionId: "open", answer: "Use Export.", author})).rejects.toMatchObject({statusCode: 404})
        await finish()
        expect(await get("open")).toBeNull()
        const after = await session("s1")
        expect(after).toMatchObject({unansweredCount: 0, deletedQuestions: [{id: "open", at: [minute(1)]}]})
        expect(after.humanHandledAt).toBeUndefined()
        await expect(deleteQuestion("open", "admin")).rejects.toMatchObject({statusCode: 404})
        expect(await finishPendingDeletions()).toBe(0)
    })
    test.each([
        ["updating the conversation", () => failOnce(db.sessions, "updateOne")],
        ["removing the question", () => failOnce(db.questions, "deleteOne")]
    ])("finishing it after %s failed keeps a takeover that started since", async (_step, fail) => {
        await db.sessions.updateOne({_id: "s1"}, {$unset: {humanHandledAt: ""}})
        fail()
        await expect(deleteQuestion("open", "admin")).rejects.toThrow("write failed")
        const takeover = new Date(Date.now() + 1000)
        await claimHumanHandling("s1", author, {at: takeover})
        expect(await finishPendingDeletions()).toBe(1)
        expect(await session("s1")).toMatchObject({unansweredCount: 0, humanHandledAt: takeover, humanHandledBy: {name: "Sam"}})
        expect(await get("open")).toBeNull()
    })
})
