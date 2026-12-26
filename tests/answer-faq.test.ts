import {afterAll, beforeEach, describe, expect, setSystemTime, test} from "bun:test"
import type {ChatSession, Project, Question, User} from "../shared/types"
import {canAccessProject, hasProjectPermission, requireProjectAccess} from "../server/utils/auth"
import {assertSessionNotEnded, commitSessionMessage, publicChatMessage} from "../server/utils/chat-public"
import {registerMcpQuestionTools} from "../server/utils/mcp/questions"
import {registerMcpSessionTools} from "../server/utils/mcp/sessions"
import {addAnswerToFaq, claimHumanHandling, createQuestion, deleteQuestion, dismissQuestion, replyToQuestion, visitorInChat} from "../server/utils/questions"
import {deleteFaq} from "../server/utils/faq-index"
import {cleanFaqText, learnFaqFromSession} from "../server/utils/session-learning"
import {translateReplyInBackground} from "../server/utils/translation"
import {ANSWER_CHANGED_CODE, USER_SPECIFIC_CODE} from "../shared/utils/answer-faq"
import {fakeCollection} from "./fake-collection"

const globals = globalThis as typeof globalThis & Record<string, any>
const names = [
    "defineEventHandler",
    "createError",
    "getRouterParam",
    "getQuery",
    "readZodBody",
    "setResponseStatus",
    "requireProjectAccess",
    "canAccessProject",
    "hasProjectPermission",
    "useCollections",
    "addAnswerToFaq",
    "replyToQuestion",
    "commitSessionMessage",
    "assertSessionNotEnded",
    "claimHumanHandling",
    "translateReplyInBackground",
    "visitorInChat",
    "newId",
    "getAppSettings",
    "sessionEnded",
    "hasAiProvider",
    "projectModel",
    "chatCompletion",
    "cleanFaqText",
    "indexFaq",
    "deleteFaq",
    "acquireLock",
    "releaseLock",
    "notifyProject",
    "sendEscalationWebhook"
]
const original = names.map((name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
const minute = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n))
const replier: Partial<User> = {_id: "u1", role: "assistant", name: "Sam", email: "sam@example.test", projects: [{projectId: "p1", permissions: ["questions:reply"]}]}
const author = {name: "Sam", via: "admin"} as const

const ENGLISH = "Use the export page."
const ITALIAN = "Usa la pagina di esportazione."

let db: Record<"projects" | "questions" | "sessions" | "messages" | "faqs" | "chunks", any>
let indexed: string[]
/** Answers in the vector index, by FAQ entry */
let index: Map<string, string>
let onIndex: (() => Promise<unknown>) | undefined
/** The answer shown when it was added */
const reviewed = {answeredAt: minute(5)}
const get = (id: string) => db.questions.findOne({_id: id})
const event = (params: Record<string, string>, user: Partial<User>, extra: object = {}) => ({params: {id: "p1", ...params}, context: {user}, ...extra}) as any
/** Lets the background translations finish. */
const settle = () => Bun.sleep(10)

beforeEach(async () => {
    indexed = []
    index = new Map()
    const locks = new Map<string, string>()
    onIndex = undefined
    db = {projects: fakeCollection(), questions: fakeCollection(), sessions: fakeCollection(), messages: fakeCollection(), faqs: fakeCollection(), chunks: fakeCollection()}
    for (const _id of ["p1", "p2"]) await db.projects.insertOne({_id, title: "Test"})
    await db.sessions.insertOne({_id: "s1", projectId: "p1", unansweredCount: 1, messageCount: 0, lastMessageAt: minute(3)})
    const base = {projectId: "p1", sessionId: "s1", question: "How do I export?", visitorName: "Jane", reason: "user_request", createdAt: minute(1)}
    for (const q of [
        {_id: "open", status: "open"},
        {_id: "answered", status: "answered", answer: `Hi Jane! ${ENGLISH}`, answeredAt: minute(5)},
        {_id: "in-faq", status: "answered", answer: "Yes.", answeredAt: minute(5), faqId: "faq"},
        {_id: "dismissed", status: "dismissed", answer: "No.", answeredAt: minute(5)},
        {_id: "dismissed-in-faq", status: "dismissed", answer: "No.", answeredAt: minute(5), faqId: "faq2"},
        {_id: "other", projectId: "p2", status: "answered", answer: "Yes.", answeredAt: minute(5), faqId: "faq3"}
    ])
        await db.questions.insertOne({...base, ...q})
    let ids = 0
    Object.assign(globals, {
        defineEventHandler: (handler: unknown) => handler,
        createError: (error: object) => Object.assign(new Error(), error),
        getRouterParam: (e: any, name: string) => e.params[name],
        getQuery: (e: any) => e.query,
        readZodBody: async (e: any, schema: {parse: (body: unknown) => unknown}) => schema.parse(e.body),
        setResponseStatus: () => {},
        requireProjectAccess,
        canAccessProject,
        hasProjectPermission,
        useCollections: async () => db,
        addAnswerToFaq,
        replyToQuestion,
        commitSessionMessage,
        assertSessionNotEnded,
        claimHumanHandling,
        translateReplyInBackground,
        visitorInChat,
        newId: () => `id${++ids}`,
        getAppSettings: async () => ({answerEmailDelayMinutes: 0, autoTranslate: false, defaultLanguage: "en", translationModel: "translation"}),
        sessionEnded: async () => false,
        hasAiProvider: async () => true,
        cleanFaqText,
        deleteFaq,
        indexFaq: async (faq: {_id: string; answer: string}) => {
            await onIndex?.()
            indexed.push(faq._id)
            index.set(faq._id, faq.answer)
        },
        acquireLock: async (name: string, owner: string) => {
            if (locks.has(name) && locks.get(name) !== owner) return false
            locks.set(name, owner)
            return true
        },
        releaseLock: async (name: string, owner: string) => void (locks.get(name) === owner && locks.delete(name)),
        notifyProject: async () => {},
        sendEscalationWebhook: async () => {}
    })
})

afterAll(() => {
    for (const [name, descriptor] of original) {
        if (descriptor) Object.defineProperty(globals, name, descriptor)
        else delete globals[name]
    }
})

describe("adding an answered question to the FAQ later", () => {
    const add = async (qid: string, user = replier, id = "p1", body: object = {}) => {
        const {default: handler} = await import("../server/api/projects/[id]/questions/[qid]/faq.post")
        return handler(event({id, qid}, user, {body: {answeredAt: minute(5).toISOString(), ...body}}))
    }

    test("is refused without the escalated questions permission, or for a question of another project", async () => {
        const reader: Partial<User> = {role: "assistant", projects: [{projectId: "p1", permissions: ["sessions:read", "sources:manage"]}]}
        await expect(add("answered", reader)).rejects.toMatchObject({statusCode: 403})
        await expect(add("other", replier, "p2")).rejects.toMatchObject({statusCode: 403})
        await expect(add("other")).rejects.toMatchObject({statusCode: 404})
        expect(await db.faqs.countDocuments({})).toBe(0)
    })

    test("creates the entry without personal data, indexes it and links it to the question", async () => {
        const result = await add("answered")
        expect(await db.faqs.find({}).toArray()).toEqual([expect.objectContaining({_id: result.faq._id, projectId: "p1", sessionId: "s1", question: "How do I export?", answer: `Hi the visitor! ${ENGLISH}`})])
        expect(result.question).toMatchObject({_id: "answered", faqId: result.faq._id})
        expect(await get("answered")).toMatchObject({status: "answered", faqId: result.faq._id, sending: []})
        expect(indexed).toEqual([result.faq._id])
    })

    test.each([
        ["open", 409],
        ["dismissed", 409],
        ["in-faq", 409],
        ["missing", 404]
    ])("refuses a question that is %s", async (qid, statusCode) => {
        await expect(add(qid)).rejects.toMatchObject({statusCode})
        expect(await db.faqs.countDocuments({})).toBe(0)
    })

    test("adds one entry for requests and replies running at the same time", async () => {
        const results = await Promise.allSettled([add("answered"), add("answered"), replyToQuestion({questionId: "answered", answer: "Use Export.", author, addToFaq: true, notifyVisitor: false})])
        expect(results.filter((r) => r.status === "fulfilled" && r.value.faq)).toHaveLength(1)
        expect(await db.faqs.countDocuments({})).toBe(1)
        expect((await get("answered")).faqId).toBe((await db.faqs.findOne({}))._id)
        expect(indexed).toHaveLength(1)
        await expect(add("answered")).rejects.toMatchObject({statusCode: 409, statusMessage: expect.stringContaining("already")})
    })

    test("the question can't be deleted meanwhile, and one dismissed meanwhile gets no entry", async () => {
        onIndex = () => expect(deleteQuestion("answered", "admin")).rejects.toMatchObject({statusCode: 409})
        await add("answered")
        await db.questions.updateOne({_id: "answered"}, {$unset: {faqId: ""}})
        await db.faqs.deleteMany({})
        const insert = db.faqs.insertOne
        db.faqs.insertOne = async (doc: object) => {
            await insert(doc)
            await dismissQuestion("answered", "admin")
        }
        await expect(add("answered")).rejects.toMatchObject({statusCode: 409})
        expect(await db.faqs.countDocuments({})).toBe(0)
        expect((await get("answered")).faqId).toBeUndefined()
    })

    test("a fallback FAQ inserted after the learned entry is deleted is cleaned up if linking fails", async () => {
        await db.faqs.insertOne({_id: "learned", projectId: "p1", question: "How to export?", answer: "Learned.", createdAt: minute(4), updatedAt: minute(4)})
        await db.sessions.updateOne({_id: "s1"}, {$set: {learnedFaqId: "learned"}})
        const update = db.faqs.updateOne
        db.faqs.updateOne = async (filter: object, change: object) => {
            await db.faqs.deleteOne({_id: "learned"})
            return update(filter, change)
        }
        const insert = db.faqs.insertOne
        db.faqs.insertOne = async (doc: object) => {
            await insert(doc)
            await dismissQuestion("answered", "admin")
        }
        await expect(add("answered")).rejects.toMatchObject({statusCode: 409})
        expect(await db.faqs.countDocuments({})).toBe(0)
        expect((await get("answered")).faqId).toBeUndefined()
    })

    test.each([
        ["before the answer is reused", 4, 1],
        ["after the answer covers later replies and is kept", 6, 2]
    ])("an entry learned from the conversation %s", async (_, learnedAt, entries) => {
        await db.faqs.insertOne({_id: "learned", projectId: "p1", question: "How to export?", answer: "Learned.", createdAt: minute(learnedAt), updatedAt: minute(learnedAt)})
        await db.sessions.updateOne({_id: "s1"}, {$set: {learnedFaqId: "learned"}})
        const {faq} = await add("answered")
        expect(faq._id === "learned").toBe(entries === 1)
        expect(await db.faqs.countDocuments({})).toBe(entries)
        expect((await db.faqs.findOne({_id: "learned"})).answer === "Learned.").toBe(entries === 2)
        expect((await db.sessions.findOne({_id: "s1"})).learnedFaqId).toBe(entries === 1 ? undefined : "learned")
    })

    test("a failed write leaves the question to be added again, and a failed index is reported", async () => {
        const insert = db.faqs.insertOne
        db.faqs.insertOne = async () => {
            throw new Error("write failed")
        }
        await expect(add("answered")).rejects.toThrow("write failed")
        expect(await get("answered")).toMatchObject({sending: []})
        db.faqs.insertOne = insert
        onIndex = async () => {
            throw new Error("no embeddings")
        }
        expect(await add("answered")).toMatchObject({indexError: "no embeddings", question: {faqId: expect.any(String)}})
    })

    test.each([{answeredAt: undefined}, {answeredAt: null}, {answeredAt: "yesterday"}, {answeredAt: {$gt: ""}}, {allowUserSpecific: "yes"}])("refuses the body %p", async (body) => {
        await expect(add("answered", replier, "p1", body)).rejects.toThrow()
        expect(await db.faqs.countDocuments({})).toBe(0)
    })

    describe("when the question is user specific", () => {
        const unconfirmed = {statusCode: 409, data: {code: USER_SPECIFIC_CODE}}
        const expectNothingAdded = async (qid = "answered") => {
            expect(await db.faqs.countDocuments({})).toBe(0)
            const question = await get(qid)
            expect(question.faqId).toBeUndefined()
            expect(question.sending).toEqual(question.sending && [])
        }

        test("is refused until it is confirmed", async () => {
            await db.questions.updateOne({_id: "answered"}, {$set: {userSpecific: true}})
            await expect(add("answered")).rejects.toMatchObject(unconfirmed)
            await expect(add("answered", replier, "p1", {allowUserSpecific: false})).rejects.toMatchObject(unconfirmed)
            await expectNothingAdded()
            expect((await add("answered", replier, "p1", {allowUserSpecific: true})).question.faqId).toBeString()
        })

        test.each([true, false, undefined])("waits for a classification running on another server that decides %p", async (userSpecific) => {
            await db.questions.updateOne({_id: "answered"}, {$set: {classifyingAt: new Date()}})
            const adding = add("answered").then(
                () => "added",
                (err: any) => err.data?.code
            )
            await Bun.sleep(20)
            expect(await db.faqs.countDocuments({})).toBe(0)
            await db.questions.updateOne({_id: "answered"}, {...(userSpecific === undefined ? {} : {$set: {userSpecific}}), $unset: {classifyingAt: ""}})
            expect(await adding).toBe(userSpecific ? USER_SPECIFIC_CODE : "added")
            if (userSpecific) await expectNothingAdded()
        })

        test("a classification that never finished is not waited for", async () => {
            await db.questions.updateOne({_id: "answered"}, {$set: {classifyingAt: minute(1)}})
            expect((await add("answered")).question.faqId).toBeString()
        })

        test("waits for the classification of a question a bot answered right away", async () => {
            let decide!: () => void
            const decided = new Promise<void>((resolve) => (decide = resolve))
            globals.projectModel = async () => "model"
            globals.chatCompletion = async ({log}: any) => {
                if (log.action !== "Questions.classify") return {content: "0"}
                await decided
                return {content: `{"userSpecific": true}`}
            }
            const project = await db.projects.findOne({_id: "p1"})
            const {_id} = await createQuestion({project, session: await db.sessions.findOne({_id: "s1"}), question: "Why was I charged twice?", reason: "user_request"})
            await replyToQuestion({questionId: _id, answer: "Refunded.", author, addToFaq: false, notifyVisitor: false})
            const adding = add(_id, replier, "p1", {answeredAt: (await get(_id)).answeredAt.toISOString()}).catch((err: unknown) => err)
            await Bun.sleep(20)
            decide()
            expect(await adding).toMatchObject(unconfirmed)
            await expectNothingAdded(_id)
        })
    })

    describe("when a follow-up replaces the reviewed answer", () => {
        const changed = {statusCode: 409, data: {code: ANSWER_CHANGED_CODE}}
        const followUp = () => replyToQuestion({questionId: "answered", answer: "Use the new page.", author, addToFaq: false, notifyVisitor: false})
        const translateAfter = async (task: () => Promise<unknown>) => {
            await db.projects.updateOne({_id: "p1"}, {$set: {autoTranslate: true}})
            let done: Promise<unknown> | undefined
            globals.chatCompletion = async ({messages}: any) => {
                await (done ??= task())
                return {content: messages[1].content}
            }
        }

        test("before the request is handled, it is refused until the new one is reviewed", async () => {
            await followUp()
            await expect(add("answered")).rejects.toMatchObject(changed)
            expect(await db.faqs.countDocuments({})).toBe(0)
            const {faq} = await add("answered", replier, "p1", {answeredAt: (await get("answered")).answeredAt.toISOString()})
            expect(faq.answer).toBe("Use the new page.")
        })

        test("while the entry is translated, nothing is added or left behind", async () => {
            await translateAfter(followUp)
            await expect(add("answered")).rejects.toMatchObject(changed)
            expect(await db.faqs.countDocuments({})).toBe(0)
            const question = await get("answered")
            expect(question).toMatchObject({answer: "Use the new page.", sending: []})
            expect(question.faqId).toBeUndefined()
        })

        test("while the entry is translated, the one learned from the conversation is kept", async () => {
            await db.faqs.insertOne({_id: "learned", projectId: "p1", question: "How to export?", answer: "Learned.", createdAt: minute(4), updatedAt: minute(4)})
            await db.sessions.updateOne({_id: "s1"}, {$set: {learnedFaqId: "learned"}})
            await translateAfter(followUp)
            await expect(add("answered")).rejects.toMatchObject(changed)
            expect(await db.faqs.find({}).toArray()).toEqual([expect.objectContaining({_id: "learned", answer: "Learned."})])
            expect((await db.sessions.findOne({_id: "s1"})).learnedFaqId).toBe("learned")
            expect((await get("answered")).faqId).toBeUndefined()
        })

        test("a follow-up added to the FAQ itself still is", async () => {
            const {faq} = await replyToQuestion({questionId: "answered", answer: "Use the new page.", author, addToFaq: true, notifyVisitor: false})
            expect(faq?.answer).toBe("Use the new page.")
            expect((await get("answered")).faqId).toBe(faq?._id)
        })
    })

    test("a question whose entry was deleted can be added again", async () => {
        await db.questions.updateOne({_id: "in-faq"}, {$unset: {faqId: ""}})
        expect((await add("in-faq")).question.faqId).toBeString()
    })
})

describe("an entry learned from the conversation that several answers could reuse", () => {
    const LEARNED = "Learned."
    const reply = (questionId = "answered") => replyToQuestion({questionId, answer: "Use Export.", author, addToFaq: true, notifyVisitor: false})
    const entry = async (qid: string) => db.faqs.findOne({_id: (await get(qid)).faqId})
    /** Every entry is indexed with what is stored in it, and linked to one question at most. */
    const expectConsistent = async () => {
        const faqs = await db.faqs.find({}).toArray()
        expect(Object.fromEntries(index)).toEqual(Object.fromEntries(faqs.map((f: {_id: string; answer: string}) => [f._id, f.answer])))
        for (const {_id} of faqs) expect(await db.questions.countDocuments({faqId: _id})).toBeLessThanOrEqual(1)
    }
    /** Runs `task` right after the learned entry is read, before it is reused. */
    const afterLearnedRead = (task: () => Promise<unknown>) => {
        const find = db.faqs.findOne
        db.faqs.findOne = async (filter: object) => {
            db.faqs.findOne = find
            const found = await find(filter)
            await task()
            return found
        }
    }

    beforeEach(async () => {
        await db.questions.insertOne({_id: "second", projectId: "p1", sessionId: "s1", question: "How do I import?", visitorName: "Jane", status: "answered", answer: "Use Import.", answeredAt: minute(5), createdAt: minute(1)})
        await db.faqs.insertOne({_id: "learned", projectId: "p1", question: "How to export?", answer: LEARNED, createdAt: minute(4), updatedAt: minute(4)})
        await db.sessions.updateOne({_id: "s1"}, {$set: {learnedFaqId: "learned"}})
        index.set("learned", LEARNED)
    })

    test("a reply that got it first isn't overwritten by a slower request for the same question", async () => {
        afterLearnedRead(reply)
        await expect(addAnswerToFaq("answered", "admin", reviewed)).rejects.toMatchObject({statusCode: 409})
        expect(await entry("answered")).toMatchObject({_id: "learned", answer: "Use Export."})
        expect(await db.faqs.countDocuments({})).toBe(1)
        await expectConsistent()
    })

    test.each(["one after the other", "at the same time"])("two questions of the conversation get an entry each, added %s", async (order) => {
        const second = () => addAnswerToFaq("second", "admin", reviewed)
        if (order === "at the same time") await Promise.all([addAnswerToFaq("answered", "admin", reviewed), second()])
        else {
            afterLearnedRead(second)
            await addAnswerToFaq("answered", "admin", reviewed)
        }
        expect((await entry("answered")).answer).toContain(ENGLISH)
        expect((await entry("second")).answer).toBe("Use Import.")
        expect(await db.faqs.countDocuments({})).toBe(2)
        expect((await db.sessions.findOne({_id: "s1"})).learnedFaqId).toBeUndefined()
        await expectConsistent()
    })

    test("learning again and a reply taking it over leave what was stored last in the index", async () => {
        await db.messages.insertOne({_id: "m1", sessionId: "s1", role: "agent", content: "Use the menu.", createdAt: minute(8)})
        globals.projectModel = async () => "model"
        globals.chatCompletion = async () => ({content: `{"question": "How to export?", "answer": "Use the menu."}`})
        let replying: Promise<unknown> | undefined
        onIndex = async () => {
            if (replying) return
            replying = reply()
            await Bun.sleep(20)
        }
        await learnFaqFromSession({_id: "p1"} as Project, (await db.sessions.findOne({_id: "s1"})) as ChatSession)
        await replying
        expect(await entry("answered")).toMatchObject({_id: "learned", answer: "Use Export."})
        await expectConsistent()
    })

    test("a failure after it was linked gives it back, so it can be added again", async () => {
        const update = db.faqs.updateOne
        db.faqs.updateOne = async () => {
            throw new Error("write failed")
        }
        await expect(addAnswerToFaq("answered", "admin", reviewed)).rejects.toThrow("write failed")
        expect(await get("answered")).toMatchObject({sending: []})
        expect((await get("answered")).faqId).toBeUndefined()
        expect((await db.sessions.findOne({_id: "s1"})).learnedFaqId).toBe("learned")
        await expectConsistent()
        db.faqs.updateOne = update
        expect((await addAnswerToFaq("answered", "admin", reviewed)).faq._id).toBe("learned")
        await expectConsistent()
    })

    test("a server that stopped after linking it leaves a valid entry no other question or learning takes", async () => {
        await db.questions.updateOne({_id: "answered"}, {$set: {faqId: "learned"}})
        expect((await addAnswerToFaq("second", "admin", reviewed)).faq._id).not.toBe("learned")
        expect(await entry("answered")).toMatchObject({_id: "learned", answer: LEARNED})
        await expectConsistent()
    })

    test("an answer gets its own entry while it stays busy", async () => {
        globals.acquireLock = async () => {
            setSystemTime(new Date(Date.now() + 11_000))
            return false
        }
        try {
            expect((await addAnswerToFaq("answered", "admin", reviewed)).faq._id).not.toBe("learned")
        } finally {
            setSystemTime()
        }
        expect((await db.sessions.findOne({_id: "s1"})).learnedFaqId).toBe("learned")
        await expectConsistent()
    })
})

describe("the inbox list by id", () => {
    const list = async (query: object, user = replier): Promise<Question[]> => {
        const {default: handler} = await import("../server/api/projects/[id]/questions/index.get")
        return handler(event({}, user, {query}))
    }

    test("returns the current state of the questions of the project, whatever their status, without deleted ones", async () => {
        await db.questions.insertOne({_id: "deleted", projectId: "p1", sessionId: "s1", deletion: {wasOpen: false, at: minute(6)}, createdAt: minute(1)})
        const questions = await list({status: "open", ids: "answered,dismissed,deleted,other,missing"})
        expect(questions.map((q) => [q._id, q.status]).sort()).toEqual([
            ["answered", "answered"],
            ["dismissed", "dismissed"]
        ])
        expect(await list({ids: ""})).toEqual([])
    })

    test("is refused without the permission, for too many ids or for invalid ones", async () => {
        const reader: Partial<User> = {role: "assistant", projects: [{projectId: "p1", permissions: ["sessions:read"]}]}
        await expect(list({ids: "answered"}, reader)).rejects.toMatchObject({statusCode: 403})
        await expect(list({ids: Array.from({length: 201}, (_, i) => `q${i}`).join(",")})).rejects.toMatchObject({statusCode: 400})
        await expect(list({ids: "answered,$ne"})).rejects.toMatchObject({statusCode: 400})
        await expect(list({ids: {$ne: ""}})).rejects.toMatchObject({statusCode: 400})
    })
})

describe("the Added to FAQ tab", () => {
    test.each([
        ["faq", ["dismissed-in-faq", "in-faq"]],
        ["answered", ["answered", "in-faq"]],
        ["all", ["answered", "dismissed", "dismissed-in-faq", "in-faq", "open"]]
    ])("%s lists only its questions of the project", async (status, ids) => {
        await db.questions.insertOne({_id: "deleted", projectId: "p1", sessionId: "s1", faqId: "faq", deletion: {wasOpen: false, at: minute(6)}, createdAt: minute(1)})
        const {default: list} = await import("../server/api/projects/[id]/questions/index.get")
        const questions: Question[] = await list(event({}, replier, {query: {status}}))
        expect(questions.map((q) => q._id).sort()).toEqual(ids)
    })
})

describe("translating team and bot replies for the admins", () => {
    let translate: (text: string, language: string) => Promise<string>
    let calls: string[]
    const messages = () => db.messages.find({}).toArray()

    beforeEach(async () => {
        calls = []
        translate = async (_, language) => (language === "English" ? ENGLISH : ITALIAN)
        globals.chatCompletion = async ({messages, projectId, log}: any) => {
            expect([projectId, log.action]).toEqual(["p1", "Chat.translate"])
            const language = /into (\w+) \(/.exec(messages[0].content)![1]!
            calls.push(language)
            return {content: await translate(messages[1].content, language)}
        }
        await db.projects.updateOne({_id: "p1"}, {$set: {autoTranslate: true}})
        await db.sessions.updateOne({_id: "s1"}, {$set: {visitorLanguage: "it", adminLanguage: "en"}})
    })

    const mcp = (user = replier) => {
        const tools: Record<string, (args: object) => Promise<any>> = {}
        const server = {registerTool: (name: string, _: unknown, run: any) => (tools[name] = run)} as any
        const ctx = {user: user as User, token: null}
        registerMcpQuestionTools(server, ctx)
        registerMcpSessionTools(server, ctx)
        return tools
    }
    const replyTo = (args: object = {}) => mcp().reply_to_question!({question_id: "open", answer: ITALIAN, add_to_faq: false, notify_visitor: false, post_to_chat: true, allow_followup: false, ...args})
    const sendMessage = (content = ITALIAN) => mcp().send_session_message!({session_id: "s1", content, claim_handling: false})
    const sendFromDashboard = async (content = ITALIAN) => {
        const {default: post} = await import("../server/api/projects/[id]/sessions/[sid]/messages.post")
        return post(event({sid: "s1"}, replier, {body: {content}}))
    }
    const visitorSees = async () => {
        const [message] = await messages()
        const shown = publicChatMessage(message, {supportDisplayName: undefined} as unknown as Project, undefined, "it", true)
        return shown.translation || shown.content
    }

    test.each([
        ["reply_to_question", replyTo],
        ["send_session_message", sendMessage],
        ["the conversation page", sendFromDashboard]
    ])("a reply in the visitor's language sent with %s gets a default-language translation", async (_, send) => {
        await send()
        await settle()
        expect(await messages()).toEqual([expect.objectContaining({role: "agent", content: ITALIAN, translations: {en: ENGLISH}})])
        expect(await visitorSees()).toBe(ITALIAN)
    })

    test("a reply in the default language is still translated for the visitor only", async () => {
        await sendMessage(ENGLISH)
        await settle()
        expect(await messages()).toEqual([expect.objectContaining({content: ENGLISH, translations: {it: ITALIAN}})])
        expect(await visitorSees()).toBe(ITALIAN)
    })

    test("the question keeps the translation of its current answer, posted to the chat or not", async () => {
        await replyTo({post_to_chat: false})
        await settle()
        expect(await get("open")).toMatchObject({status: "answered", answer: ITALIAN, answerTranslation: {language: "en", text: ENGLISH}})
        expect(await messages()).toEqual([])
        translate = async (text) => text
        await replyTo({answer: "Fine.", allow_followup: true})
        await settle()
        expect(await get("open")).toMatchObject({answer: "Fine."})
        expect((await get("open")).answerTranslation).toBeUndefined()
    })

    test("a slow translation doesn't hold back the answer", async () => {
        let finish!: () => void
        const gate = new Promise<void>((resolve) => (finish = resolve))
        translate = async () => {
            await gate
            return ENGLISH
        }
        expect((await replyTo()).isError).toBeUndefined()
        expect(await get("open")).toMatchObject({status: "answered", answer: ITALIAN})
        expect(await messages()).toHaveLength(1)
        expect((await get("open")).answerTranslation).toBeUndefined()
        finish()
        await settle()
        expect(await get("open")).toMatchObject({answerTranslation: {language: "en", text: ENGLISH}})
    })

    test("a failed translation keeps the answer, sent once", async () => {
        translate = async () => {
            throw new Error("provider down")
        }
        expect((await replyTo()).isError).toBeUndefined()
        await settle()
        const [message, ...others] = await messages()
        expect(others).toEqual([])
        expect(message).toMatchObject({content: ITALIAN})
        expect(message.translations).toBeUndefined()
        expect(await get("open")).toMatchObject({status: "answered", answer: ITALIAN})
    })

    test.each([
        ["the visitor writes in the default language", {visitorLanguage: "en"}],
        ["translation is off for the conversation", {adminLanguage: undefined}]
    ])("nothing is translated when %s", async (_, change) => {
        await db.sessions.updateOne({_id: "s1"}, {$set: change})
        await replyTo()
        await sendMessage("Anything else?")
        await settle()
        expect(calls).toEqual([])
        expect(await messages()).toHaveLength(2)
    })

    test("a token without the permission can't answer", async () => {
        const reader: Partial<User> = {role: "assistant", projects: [{projectId: "p1", permissions: ["sessions:read"]}]}
        const tools = mcp(reader)
        expect((await tools.reply_to_question!({question_id: "open", answer: ITALIAN})).isError).toBe(true)
        expect((await tools.send_session_message!({session_id: "s1", content: ITALIAN})).isError).toBe(true)
        expect(await messages()).toEqual([])
        expect(calls).toEqual([])
    })
})
