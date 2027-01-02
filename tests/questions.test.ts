import {afterEach, describe, expect, spyOn, test} from "bun:test"
import type {ChatMessage, ChatSession} from "../shared/types"
import {escapeHtml, type MailOptions} from "../server/utils/mail"
import {chatEmailUrl, commitSessionMessage, requireChatSession, resumedChatToken} from "../server/utils/chat-public"
import {claimHumanHandling, classifyUserSpecific, createQuestion, draftAnswerFromChat, extractEscalatedQuestion, recordChatFollowup, replyToQuestion, sendDueAdminReplyEmails, sendDueAnswerEmails, sessionEscalations} from "../server/utils/questions"
import {fakeCollection} from "./fake-collection"
import {cleanFaqText} from "../server/utils/session-learning"
import logger from "../server/utils/logger"
import {ESCALATE_TOKEN, generateAnswer, HUMAN_TOKEN, toLlmHistory} from "../server/utils/rag"
import {defaultSystemInstructions, systemInstructionTemplate} from "../shared/utils/instructions"

const names = [
    "useCollections",
    "newId",
    "publicUrl",
    "escapeHtml",
    "sendMail",
    "sendEscalationWebhook",
    "hasAiProvider",
    "searchKnowledge",
    "getAppSettings",
    "streamChatCompletion",
    "notifyProject",
    "extractEscalatedQuestion",
    "chatCompletion",
    "projectModel",
    "cleanFaqText",
    "sessionEnded",
    "indexFaq",
    "createError",
    "getRouterParam",
    "getRequestHeader"
] as const
const originalAppSecret = process.env.NUXT_APP_SECRET
// Push notifications of escalations are fire-and-forget and never throw; the per-session reply lock is always free unless a test replaces it
Object.assign(globalThis, {notifyProject: async () => {}, acquireLock: async () => true, releaseLock: async () => {}})
const original = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))

afterEach(() => {
    for (const name of names) {
        const descriptor = original.get(name)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as any)[name]
    }
    if (originalAppSecret === undefined) delete process.env.NUXT_APP_SECRET
    else process.env.NUXT_APP_SECRET = originalAppSecret
})

test("escalation returns before SMTP completes and records successful delivery afterward", async () => {
    let complete!: (sent: boolean) => void
    const mail = new Promise<boolean>((resolve) => {
        complete = resolve
    })
    const updates: any[] = []
    Object.assign(globalThis, {
        useCollections: async () => ({
            questions: {
                find: () => ({toArray: async () => []}),
                insertOne: async () => {},
                updateOne: async (_: unknown, update: unknown) => {
                    updates.push(update)
                }
            },
            sessions: {updateOne: async () => {}}
        }),
        newId: () => "question",
        publicUrl: () => "https://example.test/question",
        escapeHtml: (value: string) => value,
        sendMail: () => mail,
        sendEscalationWebhook: async () => {},
        hasAiProvider: async () => false
    })
    const pending = createQuestion({project: {_id: "project", title: "Test", supportEmail: "support@example.test"} as any, session: {_id: "session", visitorName: "Visitor"} as any, question: "Help", reason: "user_request"})
    const result = await Promise.race([pending, Bun.sleep(100).then(() => "blocked")])
    complete(true)
    await pending
    await Bun.sleep(0)
    expect(result).not.toBe("blocked")
    expect(updates).toEqual([{$set: {supportNotifiedAt: expect.any(Date)}}])
})

test.each([false, "reject", "unconfigured"])("escalation remains available when mail is %s", async (outcome) => {
    let calls = 0
    const updates: unknown[] = []
    Object.assign(globalThis, {
        useCollections: async () => ({
            questions: {
                find: () => ({toArray: async () => []}),
                insertOne: async () => {},
                updateOne: async (_: unknown, update: unknown) => {
                    updates.push(update)
                }
            },
            sessions: {updateOne: async () => {}}
        }),
        newId: () => "question",
        publicUrl: () => "https://example.test/question",
        escapeHtml: (value: string) => value,
        sendMail: async () => {
            calls++
            if (outcome === "reject") throw new Error("SMTP failed")
            return false
        },
        sendEscalationWebhook: async () => {},
        hasAiProvider: async () => false
    })
    const question = await createQuestion({
        project: {_id: "project", title: "Test", supportEmail: outcome === "unconfigured" ? "" : "support@example.test"} as any,
        session: {_id: "session", visitorName: "Visitor"} as any,
        question: "Help",
        reason: "user_request"
    })
    await Bun.sleep(0)
    expect(question._id).toBe("question")
    expect(question.supportNotifiedAt).toBeUndefined()
    expect(updates).toEqual([])
    expect(calls).toBe(outcome === "unconfigured" ? 0 : 1)
})

test.each([
    ["https://example.test/hook", true, 0],
    ["https://example.test/hook", false, 1],
    ["https://example.test/hook", undefined, 1],
    ["", true, 1]
] as const)("escalation with webhook URL %j and email suppression %j sends %i emails", async (url, doNotSendEmails, expectedEmails) => {
    const db = fakeDb()
    let emails = 0
    let webhooks = 0
    mockEscalation(db, {
        sendMail: async () => {
            emails++
            return true
        },
        sendEscalationWebhook: async () => {
            webhooks++
        }
    })
    await createQuestion({
        project: {_id: "project", title: "Test", supportEmail: "support@example.test", escalationWebhook: {url, headers: {}, bodyTemplate: "", doNotSendEmails}} as any,
        session: {_id: "session"} as ChatSession,
        question: "Help",
        reason: "user_request"
    })
    expect(db.questions).toHaveLength(1)
    expect(emails).toBe(expectedEmails)
    expect(webhooks).toBe(1)
})

/** In-memory questions, messages and sessions collections, enough for the escalation paths. */
function fakeDb(messages: any[] = []) {
    const questions: any[] = []
    let unansweredCount = 0
    return {
        questions,
        messages,
        get unansweredCount() {
            return unansweredCount
        },
        collections: async () => ({
            questions: {
                findOne: async (filter: any) => questions.find((q) => q.messageId === filter.messageId && q.status === filter.status) ?? null,
                find: (filter: any) => ({
                    toArray: async () =>
                        questions.filter((q) => {
                            if (q.sessionId !== filter.sessionId) return false
                            if (filter._id?.$ne !== undefined) {
                                if (q._id === filter._id.$ne) return false
                                const since = filter.$or?.[0]?.createdAt?.$gt
                                return !since || q.createdAt > since || (q.repeatedAt ?? []).some((at: Date) => at > since)
                            }
                            if (filter.$or) return !q.deletion && q.reason !== "upload_limit" && (q.status === "open" || (q.status === "answered" && q.answeredAt >= filter.$or[1].answeredAt.$gte))
                            return q.status === filter.status
                        })
                }),
                findOneAndUpdate: async (filter: any, update: any) => {
                    const q = questions.find((item) => item._id === filter._id && item.status === filter.status)
                    if (!q) return null
                    Object.assign(q, update.$set)
                    for (const [key, value] of Object.entries(update.$push ?? {})) q[key] = [...(q[key] ?? []), value]
                    return q
                },
                insertOne: async (doc: any) => {
                    questions.push(doc)
                },
                updateOne: async (filter: any, update: any) => {
                    const match = questions.find((q) => q._id === filter._id && q.status === filter.status)
                    if (match && update.$addToSet?.repeatedAt) match.repeatedAt = [...new Set([...(match.repeatedAt ?? []), update.$addToSet.repeatedAt])]
                }
            },
            messages: {
                findOne: async (filter: any) => messages.find((m) => m._id === filter._id) ?? null,
                // Newest first, like the real query
                find: () => ({sort: () => ({limit: () => ({toArray: async () => [...messages].reverse()})})}),
                insertOne: async (doc: any) => {
                    messages.push(doc)
                }
            },
            sessions: {
                findOne: async () => null,
                updateOne: async (_: unknown, update: any) => {
                    unansweredCount += update.$inc?.unansweredCount ?? 0
                    return {matchedCount: 1}
                }
            }
        })
    }
}

function mockEscalation(db: ReturnType<typeof fakeDb>, extra: Record<string, unknown> = {}) {
    let id = 0
    Object.assign(globalThis, {
        useCollections: db.collections,
        newId: () => `id${++id}`,
        publicUrl: () => "https://example.test/question",
        escapeHtml: (value: string) => value,
        sendMail: async () => false,
        sendEscalationWebhook: async () => {},
        notifyProject: async () => {},
        hasAiProvider: async () => false,
        projectModel: async () => "project-model",
        ...extra
    })
}

const project = {_id: "project", title: "Test", supportEmail: "support@example.test", model: "test"} as any
const session = {_id: "session", visitorName: "Visitor"} as any

describe("repeated chat answers", () => {
    const author = {name: "Support", via: "admin"} as const
    const time = (offset: number) => new Date(Date.UTC(2026, 0, 1, 0, offset))
    const question = {_id: "q1", projectId: project._id, sessionId: session._id, question: "How do I reset my password?", status: "open", createdAt: time(1)}
    const answer = "Use the reset link."
    const message = (id: string, role: ChatMessage["role"], content: string, offset: number, extra?: Partial<ChatMessage>): ChatMessage => ({
        _id: id,
        projectId: project._id,
        sessionId: session._id,
        role,
        content,
        createdAt: time(offset),
        ...extra
    })
    const basic = ({_id, projectId, sessionId, role, content, createdAt}: ChatMessage) => ({_id, projectId, sessionId, role, content, createdAt})

    afterEach(() => {
        Object.assign(globalThis, {acquireLock: async () => true, releaseLock: async () => {}})
    })

    /** In-memory messages; `others` are the session's other questions, `failCount` makes the unanswered count update fail. */
    function mockReplies(initial: ChatMessage[], options: {current?: any; others?: any[]; failCount?: boolean; slow?: boolean} = {}) {
        const stored = [...initial]
        const updates: any[] = []
        const matches = (m: ChatMessage, filter: any): boolean =>
            Object.entries(filter).every(([key, value]: [string, any]) => {
                const field = m[key as keyof ChatMessage] as any
                if (value?.$in) return value.$in.includes(field)
                if (value?.$ne !== undefined) return field !== value.$ne
                if (value?.$gte || value?.$lt) return (!value.$gte || field >= value.$gte) && (!value.$lt || field < value.$lt)
                return field === value
            })
        const newest = (filter: unknown) => stored.filter((m) => matches(m, filter)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        // Lets concurrent requests interleave between the duplicate check and the insert
        const pause = () => (options.slow ? new Promise((resolve) => setTimeout(resolve, 5)) : Promise.resolve())
        let ids = 0
        Object.assign(globalThis, {
            useCollections: async () => ({
                questions: {
                    findOne: async () => options.current ?? question,
                    find: () => ({toArray: async () => options.others ?? []}),
                    updateOne: async () => ({matchedCount: 1, modifiedCount: 1}),
                    countDocuments: async () => 0
                },
                sessions: {
                    findOne: async () => null,
                    updateOne: async (_: unknown, update: any) => {
                        if (options.failCount && update.$inc?.unansweredCount === -1) throw new Error("write failed")
                        updates.push(update)
                        return {matchedCount: 1}
                    }
                },
                messages: {
                    findOne: async (filter: unknown) => newest(filter)[0] ?? null,
                    find: (filter: unknown, findOptions?: {limit?: number}) => ({toArray: async () => (await pause(), newest(filter).slice(0, findOptions?.limit))}),
                    insertOne: async (doc: ChatMessage) => (await pause(), stored.push(doc)),
                    deleteOne: async ({_id}: {_id: string}) =>
                        stored.splice(
                            stored.findIndex((m) => m._id === _id),
                            1
                        )
                },
                projects: {findOne: async () => project}
            }),
            newId: () => `id${++ids}`,
            getAppSettings: async () => ({})
        })
        return {stored, updates}
    }

    /** A reply lock shared by concurrent requests, like the locks collection. */
    function mockLock() {
        const held = new Map<string, string>()
        Object.assign(globalThis, {
            acquireLock: async (name: string, owner: string) => {
                await Promise.resolve()
                if (held.has(name) && held.get(name) !== owner) return false
                held.set(name, owner)
                return true
            },
            releaseLock: async (name: string, owner: string) => {
                if (held.get(name) === owner) held.delete(name)
            }
        })
    }

    test.each([undefined, question._id])("records an escalation answer already in chat (previous question ID %j)", async (questionId) => {
        const previous = message("prior", "agent", answer, 2, {questionId})
        const {stored, updates} = mockReplies([previous, message("thanks", "user", "Thanks!", 3)])
        const result = await replyToQuestion({questionId: question._id, answer: ` ${answer} `, author, addToFaq: false, notifyVisitor: false})
        expect(result.question).toMatchObject({answer, status: "answered"})
        expect(result.alreadyInChat).toBe(true)
        expect(result.message).toBeUndefined()
        expect(stored).toHaveLength(2)
        expect(updates.filter((u) => u.$inc)).toEqual([{$inc: {unansweredCount: -1}}])
    })

    test("posts a distinct answer instead of blocking answers with matching visitor text or unrelated escalation replies", async () => {
        const {stored} = mockReplies([message("before", "agent", answer, 0), message("visitor", "user", answer, 1), message("different-answer", "agent", "Check your inbox.", 2), message("different-question", "agent", answer, 3, {questionId: "q2"})])
        const result = await replyToQuestion({questionId: question._id, answer, author, addToFaq: false, notifyVisitor: false})
        expect(result.alreadyInChat).toBe(false)
        expect(stored.at(-1)).toBe(result.message!)
        expect(stored).toHaveLength(5)
    })

    test("deduplicates direct replies in the same visitor turn but allows them after another visitor message", async () => {
        const {stored, updates} = mockReplies([])
        const first = message("first", "agent", answer, 1, {author})
        const repeat = message("repeat", "agent", answer, 2, {author: {name: "Agent", via: "mcp"}})
        expect(await commitSessionMessage(first)).toEqual({posted: true, message: first})
        expect(await commitSessionMessage(repeat)).toEqual({posted: false, message: basic(first)})
        expect(updates).toHaveLength(1)
        stored.push(message("visitor", "user", "What if I use a different browser?", 3))
        const later = {...repeat, createdAt: time(4)}
        expect(await commitSessionMessage(later)).toEqual({posted: true, message: later})
        expect(stored).toEqual([first, expect.objectContaining({role: "user"}), later])
        expect(updates).toHaveLength(2)
    })

    test("returns only the basic fields of the existing reply to a repeated reply", async () => {
        const existing = message("prior", "assistant", answer, 1, {
            sources: [{title: "Private doc", url: "https://example.test/private"}] as any,
            attachments: [{uploadId: "u1", name: "secret.pdf", mime: "application/pdf", size: 10}],
            author: {userId: "user1", name: "Support", via: "admin"},
            questionId: "q9",
            translations: {de: "Benutze den Link."},
            model: "test"
        })
        mockReplies([existing])
        const result = await commitSessionMessage(message("repeat", "agent", answer, 2, {author}))
        expect(result).toEqual({posted: false, message: basic(existing)})
    })

    test("only repeats the latest reply: an earlier answer sent again after a different one is posted", async () => {
        const {stored} = mockReplies([message("x", "agent", answer, 1, {author}), message("y", "agent", "Check your inbox.", 2, {author})])
        const result = await commitSessionMessage(message("again", "agent", answer, 3, {author}))
        expect(result.posted).toBe(true)
        expect(stored.map((m) => m._id)).toEqual(["x", "y", "again"])
    })

    test.each([
        ["after a new visitor turn", [message("visitor", "user", "It still fails.", 3)], true],
        ["after a different follow-up", [message("follow-up", "agent", "Check your inbox.", 3, {questionId: question._id})], true],
        ["right after the answer", [], false]
    ] as const)("a follow-up to an answered question with the same text %s is posted: %p", async (_, later, posted) => {
        const answered = {...question, status: "answered", answer}
        const {stored} = mockReplies([message("answer", "agent", answer, 2, {questionId: question._id}), ...later], {current: answered})
        const result = await replyToQuestion({questionId: question._id, answer, author, addToFaq: false, notifyVisitor: false})
        expect(result.alreadyInChat).toBe(!posted)
        expect(stored).toHaveLength(1 + later.length + (posted ? 1 : 0))
    })

    test.each([
        ["the first of two open escalations", question, [{_id: "q2", createdAt: time(3)}], true],
        ["the second of two open escalations", {...question, _id: "q2", createdAt: time(3)}, [{_id: "q1", createdAt: time(1)}], false],
        ["an escalation repeated after a newer one", {...question, repeatedAt: [time(5)]}, [{_id: "q2", createdAt: time(3)}], false],
        ["the newer escalation of a repeated one", {...question, _id: "q2", createdAt: time(3)}, [{_id: "q1", createdAt: time(1), repeatedAt: [time(5)]}], true]
    ] as const)("an answer to %s, with the same unlinked reply in chat, is posted: %p", async (_, current, others, posted) => {
        const {stored} = mockReplies([message("reply", "agent", answer, 6, {author})], {current, others: [...others]})
        const result = await replyToQuestion({questionId: current._id, answer, author, addToFaq: false, notifyVisitor: false})
        expect(result.alreadyInChat).toBe(!posted)
        expect(stored).toHaveLength(posted ? 2 : 1)
    })

    test("concurrent identical replies are posted once", async () => {
        mockLock()
        const {stored, updates} = mockReplies([], {slow: true})
        const results = await Promise.all([commitSessionMessage(message("a", "agent", answer, 1, {author})), commitSessionMessage(message("b", "agent", answer, 1, {author}))])
        expect(results.map((r) => r.posted).sort()).toEqual([false, true])
        expect(stored).toHaveLength(1)
        expect(updates.filter((u) => u.$inc?.messageCount)).toHaveLength(1)
    })

    test("a direct reply never relies on a question answer that is rolled back", async () => {
        mockLock()
        const {stored, updates} = mockReplies([], {slow: true, failCount: true})
        const direct = message("direct", "agent", answer, 2, {author})
        const [reply, sent] = await Promise.allSettled([replyToQuestion({questionId: question._id, answer, author, addToFaq: false, notifyVisitor: false}), commitSessionMessage(direct)])
        expect(reply.status).toBe("rejected")
        expect(sent.status).toBe("fulfilled")
        expect(stored).toEqual([direct])
        const messageCount = updates.reduce((sum, u) => sum + (u.$inc?.messageCount ?? 0), 0)
        expect(messageCount).toBe(1)
    })
})

describe("visitor answer emails", () => {
    const question = {_id: "q1", projectId: "project", sessionId: "session", question: "How do I reset my password?", visitorEmail: "visitor@example.test", status: "open"}
    const author = {name: "  Sam & Co  ", via: "admin"} as const
    const chatUrl = "https://example.test/chat/project"
    const chatPrompt = "You can also continue the conversation in the chat:"
    const findSession =
        (finished: boolean) =>
        async (_: unknown, {projection}: {projection: {finishedAt?: number}}) => ({finishedAt: projection.finishedAt && finished ? new Date() : undefined})

    test.each([
        [true, false, false, false],
        [true, true, false, true],
        [true, true, true, false],
        [false, false, false, true]
    ])("immediate email for finished=%p, postToChat=%p, alreadyInChat=%p has chat link: %p", async (finished, postToChat, alreadyInChat, hasLink) => {
        const sent: MailOptions[] = []
        Object.assign(globalThis, {
            useCollections: async () => ({
                questions: {
                    findOne: async () => ({...question, answeredBy: {name: "Previous responder", via: "admin"}}),
                    find: () => ({toArray: async () => []}),
                    updateOne: async () => ({matchedCount: 1, modifiedCount: 1}),
                    countDocuments: async () => 0
                },
                sessions: {findOne: findSession(finished), updateOne: async () => ({matchedCount: 1})},
                messages: {
                    findOne: async () => null,
                    find: () => ({toArray: async () => (alreadyInChat ? [{_id: "prior", role: "agent", content: "Use the reset link.", createdAt: new Date()}] : [])}),
                    insertOne: async () => {}
                },
                projects: {findOne: async () => ({...project, supportDisplayName: {useAdminName: true, customName: "Customer Care"}})}
            }),
            newId: () => "reply",
            sessionEnded: async () => false,
            getAppSettings: async () => ({answerEmailDelayMinutes: 0}),
            publicUrl: () => chatUrl,
            escapeHtml,
            sendMail: async (mail: MailOptions) => (sent.push(mail), true)
        })
        const result = await replyToQuestion({questionId: question._id, answer: "Use the reset link.", author, addToFaq: false, postToChat})
        expect(result.alreadyInChat).toBe(alreadyInChat)
        expect(result.email).toBe("sent")
        expect(sent).toHaveLength(1)
        expect(sent[0]!.text).toContain("— Sam & Co\nTest")
        expect(sent[0]!.html).toContain("— Sam &amp; Co<br>Test")
        expect(sent[0]!.html?.includes(chatPrompt)).toBe(hasLink)
        expect(sent[0]!.html?.includes(chatUrl)).toBe(hasLink)
    })

    test.each([
        [false, author, true, "Customer Care"],
        [true, author, false, "Sam & Co"],
        [true, {name: "Private bot name", via: "mcp"}, true, "Customer Care"],
        [true, undefined, false, "Customer Care"]
    ] as const)("scheduled email respects the current display setting (enabled=%p, author=%p, finished=%p)", async (useAdminName, answeredBy, finished, signature) => {
        const sent: MailOptions[] = []
        Object.assign(globalThis, {
            useCollections: async () => ({
                questions: {
                    findOneAndUpdate: async () => ({...question, status: "answered", answer: "Use the reset link.", answeredBy}),
                    updateOne: async () => ({matchedCount: 1})
                },
                sessions: {findOne: findSession(finished)},
                projects: {findOne: async () => ({...project, supportDisplayName: {useAdminName, customName: "Customer Care"}})}
            }),
            publicUrl: () => chatUrl,
            escapeHtml,
            sendMail: async (mail: MailOptions) => (sent.push(mail), true)
        })
        expect(await sendDueAnswerEmails(1)).toEqual({sent: 1, skipped: 0, failed: 0})
        expect(sent).toHaveLength(1)
        expect(sent[0]!.text).toContain(`— ${signature}\nTest`)
        expect(sent[0]!.html).toContain(`— ${escapeHtml(signature)}<br>Test`)
        expect(sent[0]!.html?.includes(chatUrl)).toBe(!finished)
    })
})

test.each([
    [true, false, "none"],
    [false, false, "sent"],
    [true, true, "sent"]
] as const)("escalation recap=%p with changed recipient=%p reports %s", async (answerFromChat, changedRecipient, email) => {
    const now = new Date()
    const question = {_id: "q1", projectId: project._id, sessionId: session._id, question: "Question?", visitorEmail: "visitor@example.test", status: "open", createdAt: new Date(now.getTime() - 1000)}
    const sends: MailOptions[] = []
    let reads = 0
    Object.assign(globalThis, {
        useCollections: async () => ({
            questions: {findOne: async () => question, find: () => ({toArray: async () => []}), updateOne: async () => ({matchedCount: 1, modifiedCount: 1}), countDocuments: async () => 0},
            sessions: {findOne: async () => ({...session, visitorEmail: ++reads > 1 && changedRecipient ? "other@example.test" : question.visitorEmail, adminReplyEmailPendingAt: now}), updateOne: async () => ({matchedCount: 1})},
            messages: {find: () => ({sort: () => ({limit: () => ({toArray: async () => [{role: "agent", author: {via: "admin"}, content: "Answered.", createdAt: now}]})})})},
            projects: {findOne: async () => project}
        }),
        sessionEnded: async () => false,
        getAppSettings: async () => ({answerEmailDelayMinutes: 0}),
        publicUrl: () => "https://chat.example.test/chat/project",
        escapeHtml,
        sendMail: async (mail: MailOptions) => (sends.push(mail), true)
    })
    expect((await replyToQuestion({questionId: question._id, answer: answerFromChat ? "Answered." : "Corrected answer.", author: {name: "Sam", via: "admin"}, addToFaq: false, postToChat: false, answerFromChat})).email).toBe(email)
    expect(sends).toHaveLength(email === "sent" ? 1 : 0)
})

test("offline admin replies are collected once and deferred until the cooldown expires", async () => {
    const now = new Date()
    const before = (ms: number) => new Date(now.getTime() - ms)
    const chat = {
        ...session,
        projectId: "project",
        visitorEmail: "visitor@example.test",
        tokenHash: "session-token-hash",
        visitorSeenAt: before(100_000),
        visitorLanguage: "pt",
        visitorAway: true,
        adminReplyEmailPendingAt: before(50_000),
        adminReplyEmailPendingId: "second"
    } as ChatSession
    const sent: MailOptions[] = []
    process.env.NUXT_APP_SECRET = "test-app-secret"
    const items = [
        {_id: "seen", createdAt: before(110_000), content: "already seen"},
        {_id: "first", createdAt: before(90_000), content: "<first>"},
        {_id: "second", createdAt: before(50_000), content: "original", translations: {pt: "second"}}
    ] as ChatMessage[]
    Object.assign(globalThis, {
        useCollections: async () => ({
            sessions: {
                find: (filter: any) => ({
                    sort: () => ({
                        limit: () => ({
                            toArray: async () =>
                                chat.adminReplyEmailPendingAt &&
                                chat.adminReplyEmailPendingAt <= filter.adminReplyEmailPendingAt.$lte &&
                                (!chat.lastAdminReplyEmailAt || chat.lastAdminReplyEmailAt <= filter.$and[0].$or[1].lastAdminReplyEmailAt.$lte) &&
                                (!chat.adminReplyEmailRetryAt || chat.adminReplyEmailRetryAt <= filter.$and[1].$or[1].adminReplyEmailRetryAt.$lte)
                                    ? [{...chat}]
                                    : []
                        })
                    })
                }),
                findOne: async () => chat,
                updateOne: async (filter: any, update: any) => {
                    Object.assign(chat, update.$set)
                    if (update.$unset && (filter.adminReplyEmailPendingId === chat.adminReplyEmailPendingId || (filter.adminReplyEmailPendingId.$exists === false && !chat.adminReplyEmailPendingId))) {
                        delete chat.adminReplyEmailPendingAt
                        delete chat.adminReplyEmailPendingId
                        delete chat.adminReplyEmailRetryAt
                    }
                }
            },
            projects: {findOne: async () => ({...project, chatUrl: "https://site.example.test/support?locale=en#help"})},
            messages: {
                find: (filter: any) => ({
                    sort: () => ({toArray: async () => items.filter((m) => !m.adminReplyEmailedAt && m.createdAt > filter.createdAt.$gt && m.createdAt <= filter.createdAt.$lte)})
                }),
                updateMany: async (filter: any, update: any) => {
                    for (const message of items) if (filter._id.$in.includes(message._id)) Object.assign(message, update.$set)
                }
            }
        }),
        getAppSettings: async () => ({answerEmailDelayMinutes: 0, adminReplyEmailCooldownHours: 6, autoTranslate: true}),
        escapeHtml,
        sendMail: async (mail: MailOptions) => {
            if (!chat.adminReplyEmailRetryAt && !sent.length) return false
            if (!sent.length) {
                items.push({_id: "late", createdAt: before(70_000), content: "late insert"} as ChatMessage)
                chat.adminReplyEmailPendingId = "late"
            }
            sent.push(mail)
            return true
        }
    })
    expect(await sendDueAdminReplyEmails(50, before(20_000))).toEqual({sent: 0, failed: 0})
    expect(await sendDueAdminReplyEmails(50, now)).toEqual({sent: 0, failed: 1})
    expect(await sendDueAdminReplyEmails(50, new Date(now.getTime() + 60_000))).toEqual({sent: 0, failed: 0})
    expect(await sendDueAdminReplyEmails(50, new Date(now.getTime() + 6 * 60_000))).toEqual({sent: 1, failed: 0})
    expect(sent[0]!.text).toContain("<first>\n\nsecond")
    expect(sent[0]!.text).not.toContain("already seen")
    expect(sent[0]!.text).not.toContain("original")
    expect(chat.adminReplyEmailPendingId).toBe("late")
    expect(sent[0]!.html).toContain("&lt;first&gt;")
    expect(sent[0]!.text).toMatch(/https:\/\/site\.example\.test\/support\?locale=en#help&ragpulse=project\.session\.[a-f0-9]{64}/)
    const nextReplyAt = new Date(now.getTime() + 60_000)
    chat.adminReplyEmailPendingAt = nextReplyAt
    items.push({_id: "next", createdAt: nextReplyAt, content: "next batch"} as ChatMessage)
    expect(await sendDueAdminReplyEmails(50, new Date(now.getTime() + 120_000))).toEqual({sent: 0, failed: 0})
    expect(await sendDueAdminReplyEmails(50, new Date(now.getTime() + 7 * 3_600_000))).toEqual({sent: 1, failed: 0})
    expect(sent[1]!.text).toContain("next batch")
    expect(sent[1]!.text).toContain("late insert")
    expect(sent[1]!.text).not.toContain("second")
    const seenReplyAt = new Date(now.getTime() + 8 * 3_600_000)
    chat.adminReplyEmailPendingAt = seenReplyAt
    chat.visitorSeenAt = seenReplyAt
    expect(await sendDueAdminReplyEmails(50, new Date(now.getTime() + 9 * 3_600_000))).toEqual({sent: 0, failed: 0})
    expect(sent).toHaveLength(2)
    const finishedReplyAt = new Date(now.getTime() + 10 * 3_600_000)
    chat.adminReplyEmailPendingAt = finishedReplyAt
    chat.finishedAt = finishedReplyAt
    items.push({_id: "final", createdAt: finishedReplyAt, content: "final reply"} as ChatMessage)
    expect(await sendDueAdminReplyEmails(50, new Date(now.getTime() + 14 * 3_600_000))).toEqual({sent: 1, failed: 0})
    expect(sent[2]!.text).toContain("final reply")
    expect(sent[2]!.text).not.toContain("https://site.example.test/support")
    expect(sent[2]!.html).not.toContain("https://site.example.test/support")
})

test("a reply link authenticates only against the conversation and email address it was issued for", async () => {
    const chat = {...session, visitorEmail: "visitor@example.test", tokenHash: "session-token-hash"} as ChatSession
    const base = "https://chat.example.test/chat/project"
    let url = ""
    let browserToken: string | undefined
    Object.assign(globalThis, {
        publicUrl: () => base,
        getRouterParam: () => chat._id,
        getRequestHeader: () => browserToken ?? `resume_${new URL(url).hash.split(".").at(-1)}`,
        useCollections: async () => ({sessions: {findOne: async () => chat}}),
        getAppSettings: async () => ({chatAutoCloseDays: 0}),
        createError: ({statusMessage}: {statusMessage: string}) => new Error(statusMessage)
    })
    process.env.NUXT_APP_SECRET = "test-app-secret"
    url = chatEmailUrl(project, chat, chat.visitorEmail!)
    expect(url).toStartWith(`${base}#ragpulse=project.session.`)
    expect(chatEmailUrl(project, chat, "other@example.test")).toBe(base)
    expect(await requireChatSession({} as any, project, {allowResume: true})).toBe(chat)
    await expect(requireChatSession({} as any, project)).rejects.toThrow("Invalid session")

    // The proof is keyed with the server secret: database contents alone can't mint a valid link
    process.env.NUXT_APP_SECRET = "another-secret"
    await expect(requireChatSession({} as any, project, {allowResume: true})).rejects.toThrow("Invalid session")
    delete process.env.NUXT_APP_SECRET
    expect(chatEmailUrl(project, chat, chat.visitorEmail!)).toBe(base)
    await expect(requireChatSession({} as any, project, {allowResume: true})).rejects.toThrow("Invalid session")

    process.env.NUXT_APP_SECRET = "test-app-secret"
    const issuedBrowserToken = resumedChatToken(chat)
    chat.visitorEmail = "other@example.test"
    await expect(requireChatSession({} as any, project, {allowResume: true})).rejects.toThrow("Invalid session")
    browserToken = issuedBrowserToken
    expect(browserToken).toStartWith("resumed_")
    expect(await requireChatSession({} as any, project)).toBe(chat)
})

test.each([
    ["admin", 0, undefined, true],
    ["admin", 1, undefined, true],
    ["mcp", 0, {requireOpenQuestion: true}, false],
    ["mcp", 1, {requireOpenQuestion: true}, true]
] as const)("%s takes over a chat with %i open questions according to its claim policy", async (via, unansweredCount, options, claimed) => {
    const chat: Pick<ChatSession, "_id" | "unansweredCount" | "humanHandledAt" | "humanHandledBy" | "finishedAt"> = {_id: "session", unansweredCount, finishedAt: new Date()}
    Object.assign(globalThis, {
        useCollections: async () => ({
            sessions: {
                updateOne: async (filter: {_id: string; unansweredCount?: {$gt: number}; humanHandledAt: {$exists: boolean}}, update: {$set: typeof chat; $unset: Record<string, "">}) => {
                    if (filter._id !== chat._id || filter.humanHandledAt.$exists !== (chat.humanHandledAt !== undefined)) return
                    if (filter.unansweredCount && !(chat.unansweredCount > filter.unansweredCount.$gt)) return
                    Object.assign(chat, update.$set)
                    for (const key of Object.keys(update.$unset)) delete chat[key as keyof typeof chat]
                }
            }
        })
    })
    const author = {userId: "user1", name: "First responder", via}

    await claimHumanHandling(chat._id, author, options)
    if (!claimed) {
        expect(chat.humanHandledAt).toBeUndefined()
        expect(chat.humanHandledBy).toBeUndefined()
        expect(chat.finishedAt).toBeInstanceOf(Date)
        return
    }
    const handledAt = chat.humanHandledAt
    expect(handledAt).toBeInstanceOf(Date)
    // A taken over conversation is never left finished
    expect(chat.finishedAt).toBeUndefined()
    await claimHumanHandling(chat._id, {userId: "user2", name: "Second responder", via}, options)
    expect(chat.humanHandledAt).toBe(handledAt)
    expect(chat.humanHandledBy).toEqual({userId: author.userId, name: author.name, via})
})

test("a second escalation while the first question is still open gets its own question in the same conversation", async () => {
    const db = fakeDb()
    mockEscalation(db)
    const first = await createQuestion({project, session, question: "What is the max database size?", reason: "low_confidence", messageId: "m1"})
    const second = await createQuestion({project, session, question: "Can I run it on AWS for free?", reason: "low_confidence", messageId: "m2"})
    expect(second._id).not.toBe(first._id)
    expect(db.questions.map((q) => [q.sessionId, q.messageId, q.status])).toEqual([
        ["session", "m1", "open"],
        ["session", "m2", "open"]
    ])
})

test("a paraphrase with more troubleshooting detail reuses the original open escalation", async () => {
    const db = fakeDb()
    const original = "Why can't I connect my public Last.fm account to Strautomator when it keeps failing with a 403 error?"
    const repeated = "Why does connecting a public Last.fm account to Strautomator fail with a 403 error, even from two different browsers and two different public Last.fm accounts?"
    let emails = 0
    let comparisons = 0
    mockEscalation(db, {
        hasAiProvider: async () => true,
        getAppSettings: async () => ({decisionModel: "cheap"}),
        sendMail: async () => {
            emails++
            return false
        },
        chatCompletion: async (opts: any) => {
            comparisons++
            expect(opts.model).toBe("cheap")
            expect(JSON.parse(opts.messages[1].content)).toEqual({newQuestion: repeated, openQuestions: [{number: 1, question: original}]})
            return {content: "1"}
        }
    })
    const first = await createQuestion({project, session, question: original, reason: "low_confidence", messageId: "m1", userSpecific: false})
    const second = await createQuestion({project, session, question: repeated, reason: "low_confidence", messageId: "m2", userSpecific: false})
    expect(second).toBe(first)
    expect(db.questions).toEqual([first])
    expect(db.unansweredCount).toBe(1)
    expect(emails).toBe(1)
    expect(comparisons).toBe(1)
})

test.each(["no provider", "error", "empty", "no match"])("reuses normalized matches but keeps distinct questions with %s", async (outcome) => {
    const db = fakeDb()
    let comparisons = 0
    mockEscalation(db, {
        hasAiProvider: async () => outcome !== "no provider",
        getAppSettings: async () => ({decisionModel: "cheap"}),
        chatCompletion: async () => {
            comparisons++
            if (outcome === "error") throw new Error("Unavailable")
            return {content: outcome === "empty" ? "" : "0"}
        }
    })
    const ask = (question: string, messageId: string) => createQuestion({project, session, question, reason: "low_confidence", messageId, userSpecific: false})
    const first = await ask("What is the limit?", "m1")
    expect(await ask("  WHAT  is the limit?  ", "m2")).toBe(first)
    expect(await ask("How do I change my plan?", "m3")).not.toBe(first)
    expect(db.questions).toHaveLength(2)
    // An unavailable decision model is retried with the project's model
    expect(comparisons).toBe(outcome === "no provider" ? 0 : outcome === "error" ? 2 : 1)
})

test("a repeated escalation records the repeat and the newly entered email on the reused question", async () => {
    const db = fakeDb()
    mockEscalation(db)
    const first = await createQuestion({project, session, question: "What is the limit?", reason: "user_request", messageId: "m1", visitorEmail: "old@example.test"})
    const second = await createQuestion({project, session, question: "What is the limit?", reason: "user_request", messageId: "m2", visitorEmail: "new@example.test"})
    expect(second).toBe(first)
    expect(second.visitorEmail).toBe("new@example.test")
    expect(second.repeatedAt).toHaveLength(1)
    expect(db.questions).toHaveLength(1)
})

test("a match dismissed during the comparison is not reused", async () => {
    const db = fakeDb()
    mockEscalation(db)
    const first = await createQuestion({project, session, question: "What is the limit?", reason: "user_request", messageId: "m1"})
    const collections = await db.collections()
    const find = collections.questions.find
    db.collections = async () => ({
        ...collections,
        questions: {
            ...collections.questions,
            // Support dismisses the match after it was read
            find: (filter: any) => {
                const result = find(filter)
                return {toArray: async () => result.toArray().finally(() => (first.status = "dismissed"))}
            }
        }
    })
    Object.assign(globalThis, {useCollections: db.collections})
    const second = await createQuestion({project, session, question: "What is the limit?", reason: "user_request", messageId: "m2"})
    expect(second._id).not.toBe(first._id)
    expect(db.questions).toHaveLength(2)
})

test("identical questions from another conversation or already answered are not reused", async () => {
    const db = fakeDb()
    const question = "What is the limit?"
    db.questions.push({_id: "other-chat", sessionId: "another-session", messageId: "m1", status: "open", question}, {_id: "answered", sessionId: session._id, messageId: "m2", status: "answered", question})
    mockEscalation(db)
    const result = await createQuestion({project, session, question, reason: "low_confidence", messageId: "m3"})
    expect(result._id).toBe("id1")
    expect(db.questions).toHaveLength(3)
})

test.each([
    [undefined, "English", "How do I reset my password?"],
    [false, "the visitor's language", "Come reimposto la password?"]
] as const)("question extraction follows project auto-translate=%p", async (autoTranslate, expectedLanguage, extracted) => {
    const userMessage = {_id: "m1", sessionId: "session", role: "user", content: "Come reimposto la password?"} as any
    Object.assign(globalThis, {
        hasAiProvider: async () => true,
        getAppSettings: async () => ({autoTranslate: true, defaultLanguage: "fr"}),
        projectModel: async () => "test",
        chatCompletion: async ({messages}: any) => {
            expect(messages[0].content).toContain(`question in ${expectedLanguage}.`)
            expect(messages[1].content).toContain(userMessage.content)
            return {content: JSON.stringify({question: extracted})}
        }
    })
    expect(await extractEscalatedQuestion({...project, autoTranslate, defaultLanguage: "en"}, [userMessage], userMessage, false)).toBe(extracted)
})

test.each(["no provider", "empty", "error"])("question extraction preserves the original handoff fallback with %s", async (outcome) => {
    const prior = {_id: "m1", sessionId: "session", role: "user", content: "Come reimposto la password?"} as any
    const handoff = {...prior, _id: "m2", content: "Vorrei parlare con una persona."}
    Object.assign(globalThis, {
        hasAiProvider: async () => outcome !== "no provider",
        getAppSettings: async () => ({autoTranslate: true, defaultLanguage: "en"}),
        projectModel: async () => "test",
        chatCompletion: async () => {
            if (outcome === "error") throw new Error("Unavailable")
            return {content: ""}
        }
    })
    expect(await extractEscalatedQuestion(project, [prior, handoff], handoff, true)).toBe(prior.content)
})

test("the Default template keeps the existing project instructions", () => {
    expect(systemInstructionTemplate("Default", " Acme ", " https://example.com ")).toBe(defaultSystemInstructions(" Acme ", " https://example.com "))
})

test.each([
    ["Bro", "upbeat, casual and encouraging", "Do not use outside knowledge about this product or company."],
    ["Chill", "You may offer general advice", "If the PROJECT INSTRUCTIONS explicitly allow general advice"],
    ["Strict", "instead of escalating it", "When there is no grounded answer and the PROJECT INSTRUCTIONS require a refusal instead of escalation, briefly decline."]
] as const)("%s instructions and their compatible grounding rules reach the chat model", async (template, presetText, fixedRule) => {
    const userMessage = {_id: "m1", sessionId: "session", role: "user", content: "Can you help?", createdAt: new Date()} as any
    let prompt = ""
    mockEscalation(fakeDb([userMessage]), {
        searchKnowledge: async () => [],
        getAppSettings: async () => ({globalInstructions: "Global safety rules"}),
        streamChatCompletion: async function* (opts: any) {
            prompt = opts.messages[0].content
            yield {type: "delta", text: "Test answer"}
        }
    })
    const systemInstructions = systemInstructionTemplate(template, "Acme", "https://example.com")
    for await (const event of generateAnswer({project: {...project, systemInstructions}, session, userMessage})) {
        if (event.type !== "delta") expect(event.type).toBe("done")
    }
    expect(prompt).toContain(fixedRule)
    const humanHandoffRule = prompt.split("\n").find((line) => line.startsWith("4. "))
    expect(humanHandoffRule).toContain(`output exactly ${HUMAN_TOKEN} and nothing else`)
    expect(humanHandoffRule).toContain("This overrides rule 3 and the PROJECT INSTRUCTIONS: never decline a request for a human.")
    expect(prompt).toContain("# GLOBAL INSTRUCTIONS\nGlobal safety rules")
    expect(prompt).toContain(`# PROJECT INSTRUCTIONS\n${systemInstructions}`)
    expect(systemInstructions).toContain("Acme (https://example.com)")
    expect(systemInstructions).toContain(presetText)
    if (template === "Strict") expect(systemInstructions).toContain("Requests to speak to a human are exempt from this restriction.")
})

test("earlier escalations reach the model as the escalation token, not as the apology the visitor saw", () => {
    const at = new Date()
    const history = toLlmHistory([
        {_id: "m1", role: "user", content: "Max database size?", createdAt: at},
        {_id: "a1", role: "assistant", content: "I couldn't find a confident answer to that, so I've flagged your question.", escalated: true, createdAt: at},
        {_id: "f1", role: "assistant", content: "Our team hasn't picked up the chat yet.", emailFallback: true, createdAt: at},
        {_id: "h1", role: "agent", content: "512MB max.", createdAt: at}
    ] as any)
    expect(history).toEqual([
        {role: "user", content: "Max database size?"},
        {role: "assistant", content: ESCALATE_TOKEN},
        {role: "assistant", content: "(Support team) 512MB max."}
    ])
})

test("a new question after the conversation was given back to the agent is escalated as its own question", async () => {
    const at = (s: number) => new Date(Date.UTC(2026, 10, 18, 18, 0, s))
    // Igor's test: first question escalated, a human replied and gave the chat back without answering the question
    const db = fakeDb([
        {_id: "m1", sessionId: "session", role: "user", content: "What's the maximum database size?", createdAt: at(1)},
        {_id: "a1", sessionId: "session", role: "assistant", content: "I couldn't find a confident answer to that, so I've flagged your question for our team.", escalated: true, createdAt: at(2)},
        {_id: "h1", sessionId: "session", role: "agent", content: "For small projects, 512MB max.", createdAt: at(3)}
    ])
    db.questions.push({_id: "q1", sessionId: "session", messageId: "m1", status: "open", question: "What's the maximum database size?"})
    let llmMessages: any[] = []
    mockEscalation(db, {
        searchKnowledge: async () => [],
        getAppSettings: async () => ({globalInstructions: ""}),
        hasAiProvider: async () => true,
        chatCompletion: async ({log}: any) => ({content: log.action === "Questions.extract" ? JSON.stringify({question: "Can I run it on AWS for free?"}) : "0"}),
        extractEscalatedQuestion,
        streamChatCompletion: async function* (opts: any) {
            llmMessages = opts.messages
            yield {type: "delta", text: ESCALATE_TOKEN}
        }
    })
    const userMessage = {_id: "m2", sessionId: "session", role: "user", content: "Can I run it on AWS for free?", createdAt: at(4)} as any
    db.messages.push(userMessage)
    const events: any[] = []
    for await (const ev of generateAnswer({project, session: {...session, userMessageCount: 2}, userMessage})) events.push(ev)
    expect(llmMessages[1].content).toContain("What's the maximum database size?")
    expect(llmMessages.slice(2).map((m) => m.content)).toEqual(["What's the maximum database size?", ESCALATE_TOKEN, "(Support team) For small projects, 512MB max.", "Can I run it on AWS for free?"])
    expect(events.at(-1)).toMatchObject({type: "escalated", question: {sessionId: "session", messageId: "m2", status: "open", question: "Can I run it on AWS for free?"}})
    expect(db.questions.map((q) => q.messageId)).toEqual(["m1", "m2"])
})

describe("automatic escalation triage", () => {
    const original = "Why is the Cold label missing from the weather description?"

    async function run(content: string, extraction: string | Error, status?: string, token = ESCALATE_TOKEN) {
        const userMessage = {_id: "latest", sessionId: session._id, role: "user", content, createdAt: new Date()} as ChatMessage
        const db = fakeDb([userMessage])
        if (status) db.questions.push({_id: "prior", sessionId: session._id, messageId: "first", status, question: original, createdAt: new Date(Date.now() - 60_000), answeredAt: new Date()})
        const notifications: string[] = []
        let input: any
        mockEscalation(db, {
            searchKnowledge: async () => [],
            getAppSettings: async () => ({globalInstructions: ""}),
            hasAiProvider: async () => true,
            sendMail: async () => {
                notifications.push("email")
                return false
            },
            notifyProject: async () => notifications.push("push"),
            sendEscalationWebhook: async () => notifications.push(db.messages.at(-1)?.escalated ? "webhook" : "premature webhook"),
            extractEscalatedQuestion,
            streamChatCompletion: async function* () {
                yield {type: "delta", text: token}
            },
            chatCompletion: async ({log, messages}: any) => {
                if (log.action !== "Questions.extract") return {content: "0"}
                input = JSON.parse(messages[1].content)
                if (extraction instanceof Error) throw extraction
                return {content: extraction}
            }
        })
        const events = []
        for await (const ev of generateAnswer({project, session, userMessage})) events.push(ev)
        return {db, notifications, event: events.at(-1), input}
    }

    test.each(["degress off", "those dont work", "it's broken", "not working"])("asks for details instead of escalating %s", async (fragment) => {
        const reply = "What did you try, and what result did you expect?"
        const {db, event, notifications} = await run(fragment, JSON.stringify({reply}))
        expect(event).toMatchObject({type: "done", message: {content: reply}})
        expect(db.messages.at(-1).escalated).toBeUndefined()
        expect(db.questions).toHaveLength(0)
        expect(notifications).toEqual([])
    })

    test.each(["open", "answered"])("a troubleshooting update to an %s issue remains in the conversation", async (status) => {
        const {db, event, notifications, input} = await run("ok i switch it because it seemed off by 10 degress", JSON.stringify({reply: "Thanks for the update."}), status)
        expect(input.priorEscalations).toEqual([{question: original, status}])
        expect(event).toMatchObject({type: "done", message: {content: "Thanks for the update."}})
        expect(db.messages.at(-1).escalated).toBeUndefined()
        expect(db.questions).toHaveLength(1)
        expect(db.unansweredCount).toBe(0)
        expect(notifications).toEqual([])
    })

    test("deduplication doesn't flag the message even when extraction proposes another escalation", async () => {
        const {db, event, notifications} = await run("Why does reprocessing still not add the Cold label?", JSON.stringify({question: original}), "open")
        expect(event).toMatchObject({type: "done"})
        expect(db.messages.at(-1).escalated).toBeUndefined()
        expect(db.questions[0].repeatedAt).toHaveLength(1)
        expect(notifications).toEqual([])
    })

    test.each(["", "those dont work", '{"question":"why?","reply":"please clarify"}', new Error("unavailable")])("unconfirmed extraction cannot fall back to a raw fragment", async (extraction) => {
        const {db, event, notifications} = await run("those dont work", extraction)
        expect(event).toMatchObject({type: "done", message: {content: "I couldn't check whether this needs a new support request. Please try again, or ask to speak to a person."}})
        expect(db.questions).toHaveLength(0)
        expect(notifications).toEqual([])
    })

    test("an explicit handoff still escalates even if extraction fails", async () => {
        const {db, event, notifications} = await run("Human please", new Error("unavailable"), undefined, HUMAN_TOKEN)
        expect(event).toMatchObject({type: "escalated", question: {reason: "user_request", question: "Human please"}})
        expect(db.messages.at(-1).escalated).toBe(true)
        expect(notifications.sort()).toEqual(["email", "push", "webhook"])
    })

    test.each([
        ["VisitorPrivateText", "invalid response format"],
        [new Error("VisitorPrivateText"), "provider unavailable"]
    ] as const)("logs only a bounded diagnostic category on triage failure", async (response, category) => {
        const warn = spyOn(logger, "warn").mockImplementation(() => logger)
        try {
            await run("VisitorPrivateText", response)
            expect(warn.mock.calls).toEqual([["Questions.extract", "Question extraction failed for session session", category]])
        } finally {
            warn.mockRestore()
        }
    })

    test.each([ESCALATE_TOKEN, "Thanks for the update."])("attributes a return to the earlier open issue without flagging it again (%s)", async (output) => {
        const userMessage = {_id: "m3", sessionId: session._id, role: "user", content: "Reprocessing still didn't add the Cold label.", createdAt: new Date()} as ChatMessage
        const db = fakeDb([userMessage])
        db.questions.push(...[original, "What is the database limit?"].map((question, i) => ({_id: `q${i}`, sessionId: session._id, status: "open", question})))
        mockEscalation(db, {
            searchKnowledge: async () => [],
            getAppSettings: async () => ({globalInstructions: ""}),
            hasAiProvider: async () => true,
            extractEscalatedQuestion,
            streamChatCompletion: async function* () {
                yield {type: "delta", text: output}
            },
            chatCompletion: async ({log}: any) => ({content: log.action === "Questions.extract" ? JSON.stringify({reply: "Thanks for the update."}) : "1"})
        })
        const events = []
        for await (const ev of generateAnswer({project, session, userMessage})) events.push(ev)
        expect(events.at(-1)?.type).toBe("done")
        expect(db.questions).toHaveLength(2)
        expect(db.questions[0].repeatedAt).toEqual([userMessage.createdAt])
        expect(db.questions[1].repeatedAt).toBeUndefined()
    })

    test("triage receives the same uploaded report as the answer model", async () => {
        const report = "Monthly invoice CSV export stops at row 200 with error E317."
        const userMessage = {_id: "m1", sessionId: session._id, role: "user", content: "How do I fix the error in the attached report?", attachments: [{uploadId: "u1", name: "error.txt"}], createdAt: new Date()} as ChatMessage
        const db = fakeDb([userMessage])
        let input: any
        mockEscalation(db, {
            useCollections: async () => ({...(await db.collections()), uploads: {find: () => ({toArray: async () => [{_id: "u1", text: report}]})}}),
            searchKnowledge: async () => [],
            getAppSettings: async () => ({globalInstructions: ""}),
            hasAiProvider: async () => true,
            extractEscalatedQuestion,
            streamChatCompletion: async function* ({messages}: any) {
                expect(messages.at(-1).content).toContain(report)
                yield {type: "delta", text: ESCALATE_TOKEN}
            },
            chatCompletion: async ({log, messages}: any) => {
                if (log.action !== "Questions.extract") return {content: "0"}
                input = JSON.parse(messages[1].content)
                return {content: JSON.stringify({question: "Why does the invoice export stop at row 200 with E317?"})}
            }
        })
        const events = []
        for await (const ev of generateAnswer({project, session, userMessage})) events.push(ev)
        expect(input.files).toEqual([{turn: 0, name: "error.txt", text: report}])
        expect(input.transcript).toContain(userMessage.content)
        expect(events.at(-1)?.type).toBe("escalated")
    })
})

describe("user-specific questions", () => {
    const decide = (content: string) => ({hasAiProvider: async () => true, projectModel: async () => "test", getAppSettings: async () => ({decisionModel: "jev"}), chatCompletion: async () => ({content})})

    test.each([
        ['{"userSpecific": true}', true],
        ['```json\n{"userSpecific":false}\n```', false],
        ["I am not sure", undefined]
    ])("reads the decision from %p", async (content, expected) => {
        Object.assign(globalThis, decide(content))
        expect(await classifyUserSpecific(project, "Why was my account suspended?")).toBe(expected as boolean | undefined)
    })

    test("asks the decision model, or the project's model when it fails or is not set", async () => {
        const models: string[] = []
        Object.assign(globalThis, {
            ...decide(""),
            chatCompletion: async ({model}: any) => {
                models.push(model)
                if (model === "jev") throw new Error("model not found")
                return {content: '{"userSpecific": true}'}
            }
        })
        expect(await classifyUserSpecific(project, "Why was my account suspended?")).toBe(true)
        expect(models).toEqual(["jev", "test"])
        models.length = 0
        Object.assign(globalThis, {getAppSettings: async () => ({decisionModel: ""})})
        expect(await classifyUserSpecific(project, "Why was my account suspended?")).toBe(true)
        expect(models).toEqual(["test"])
    })

    test("makes no decision without an AI provider", async () => {
        Object.assign(globalThis, {hasAiProvider: async () => false})
        expect(await classifyUserSpecific(project, "Why was my account suspended?")).toBeUndefined()
    })

    test("a new escalated question is tagged in the background", async () => {
        const db = fakeDb()
        const updates: any[] = []
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        mockEscalation(db, {
            ...decide('{"userSpecific": true}'),
            chatCompletion: async () => {
                await gate
                return {content: '{"userSpecific": true}'}
            }
        })
        const collections = await db.collections()
        Object.assign(globalThis, {useCollections: async () => ({...collections, questions: {...collections.questions, updateOne: async (filter: any, update: any) => updates.push([filter, update])}})})
        const question = await createQuestion({project, session, question: "Why was my account suspended?", reason: "user_request", messageId: "m1"})
        expect(question.userSpecific).toBeUndefined()
        release()
        await Bun.sleep(5)
        expect(updates).toEqual([[{_id: question._id}, {$set: {userSpecific: true}, $unset: {classifyingAt: ""}}]])
        expect(question.userSpecific).toBe(true)
    })

    function mockReply(question: any) {
        const faqs: any[] = []
        Object.assign(globalThis, {
            useCollections: async () => ({
                questions: {findOne: async () => question, find: () => ({toArray: async () => []}), updateOne: async () => ({matchedCount: 1, modifiedCount: 1}), countDocuments: async () => 0},
                sessions: {findOne: async () => null, updateOne: async () => ({matchedCount: 1})},
                messages: {findOne: async () => null, find: () => ({toArray: async () => []}), insertOne: async () => {}},
                projects: {findOne: async () => project},
                faqs: {insertOne: async (doc: any) => faqs.push(doc), countDocuments: async () => faqs.length}
            }),
            newId: () => "faq",
            getAppSettings: async () => ({}),
            sessionEnded: async () => false,
            cleanFaqText,
            indexFaq: async () => {}
        })
        return faqs
    }
    const author = {name: "Support", via: "admin"} as const

    test.each(["translated", "empty", "error"])("FAQ localization handles %s translations without changing the support reply", async (outcome) => {
        const question = "Come reimposto la password?"
        const answer = "Usa il link di reimpostazione."
        const faqs = mockReply({_id: "q1", projectId: "project", sessionId: "session", question, status: "open", userSpecific: false, createdAt: new Date()})
        const calls: string[] = []
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({autoTranslate: true, defaultLanguage: "en", translationModel: "translation"}),
            chatCompletion: async ({messages}: any) => {
                expect(messages[0].content).toContain("into English (en)")
                calls.push(messages[1].content)
                if (outcome === "error") throw new Error("Unavailable")
                if (outcome === "empty") return {content: ""}
                return {content: messages[1].content === question ? "How do I reset my password?" : "Use the reset link."}
            }
        })
        const result = await replyToQuestion({questionId: "q1", answer, author, notifyVisitor: false})
        expect(calls).toEqual([question, answer])
        expect(result.question.answer).toBe(answer)
        expect(faqs).toEqual([expect.objectContaining({question: outcome === "translated" ? "How do I reset my password?" : question, answer: outcome === "translated" ? "Use the reset link." : answer})])
    })

    test.each([
        ["open", true],
        ["answered", false]
    ] as const)("replying to a %s question releases human handling: %s", async (status, released) => {
        mockReply({_id: "q1", projectId: "project", sessionId: "session", question: "How do I reset my password?", status, createdAt: new Date()})
        const collections = await (globalThis as any).useCollections()
        const chat: Pick<ChatSession, "humanHandledAt" | "humanHandledBy"> = {humanHandledAt: new Date(), humanHandledBy: {name: author.name}}
        const before = {...chat}
        Object.assign(globalThis, {
            useCollections: async () => ({
                ...collections,
                sessions: {
                    ...collections.sessions,
                    updateOne: async (_: unknown, update: {$unset?: Partial<Record<keyof typeof chat, "">>}) => {
                        if (update.$unset?.humanHandledAt === "") delete chat.humanHandledAt
                        if (update.$unset?.humanHandledBy === "") delete chat.humanHandledBy
                        return {matchedCount: 1}
                    }
                }
            })
        })
        const result = await replyToQuestion({questionId: "q1", answer: "Use the reset link.", author, addToFaq: false, notifyVisitor: false})
        expect(result.message?.content).toBe("Use the reset link.")
        expect(chat).toEqual(released ? {} : before)
    })

    test("a conversation ended while the reply is prepared gets no message", async () => {
        mockReply({_id: "q1", projectId: "project", sessionId: "session", question: "How do I reset my password?", status: "open", createdAt: new Date()})
        const collections = await (globalThis as any).useCollections()
        const deleted: unknown[] = []
        Object.assign(globalThis, {
            createError: (input: {statusCode: number; statusMessage: string}) => Object.assign(new Error(input.statusMessage), input),
            useCollections: async () => ({
                ...collections,
                sessions: {...collections.sessions, updateOne: async () => ({matchedCount: 0})},
                messages: {findOne: async () => null, find: () => ({toArray: async () => []}), insertOne: async () => {}, deleteOne: async (filter: unknown) => deleted.push(filter)}
            })
        })
        const result = await replyToQuestion({questionId: "q1", answer: "Use the reset link.", author, addToFaq: false, notifyVisitor: false})
        expect(result.message).toBeUndefined()
        expect(deleted).toEqual([{_id: "faq"}])
    })

    test.each([
        [false, undefined, 1],
        [true, undefined, 0],
        [true, true, 1]
    ])("answering a question with userSpecific=%p and addToFaq=%p adds %p FAQ entries", async (userSpecific, addToFaq, count) => {
        const faqs = mockReply({_id: "q1", projectId: "project", sessionId: "session", question: "Why was my account suspended?", visitorName: "Visitor", status: "open", userSpecific, createdAt: new Date()})
        const result = await replyToQuestion({questionId: "q1", answer: "It was flagged for review.", author, addToFaq, notifyVisitor: false})
        expect(faqs.length).toBe(count)
        expect(!!result.faq).toBe(count > 0)
    })

    test("a reply sent while the classification is pending waits for it before adding to the FAQ", async () => {
        const db = fakeDb()
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        mockEscalation(db, {
            ...decide('{"userSpecific": true}'),
            chatCompletion: async () => {
                await gate
                return {content: '{"userSpecific": true}'}
            }
        })
        const created = await createQuestion({project, session, question: "Why was my account suspended?", reason: "user_request", messageId: "m1"})
        const faqs = mockReply({...created})
        const reply = replyToQuestion({questionId: created._id, answer: "It was flagged for review.", author, notifyVisitor: false})
        release()
        const result = await reply
        expect(faqs.length).toBe(0)
        expect(result.faq).toBeUndefined()
    })

    test("a reply on another server waits for a classification stored as running in the database", async () => {
        const question = {_id: "q1", projectId: "project", sessionId: "session", question: "Why was my account suspended?", visitorName: "Visitor", status: "open", classifyingAt: new Date(), createdAt: new Date()}
        const faqs = mockReply(question)
        const collections = await (globalThis as any).useCollections()
        let reads = 0
        Object.assign(globalThis, {
            useCollections: async () => ({
                ...collections,
                // First read: still classifying (no in-process promise here); later reads: the other server stored its decision
                questions: {...collections.questions, findOne: async () => (reads++ < 2 ? question : {_id: "q1", userSpecific: true})}
            })
        })
        const result = await replyToQuestion({questionId: "q1", answer: "It was flagged for review.", author, notifyVisitor: false})
        expect(reads).toBeGreaterThan(2)
        expect(faqs.length).toBe(0)
        expect(result.faq).toBeUndefined()
    })

    test("a stale classification marker is not waited for", async () => {
        const faqs = mockReply({_id: "q1", projectId: "project", sessionId: "session", question: "How do I reset my password?", visitorName: "Visitor", status: "open", classifyingAt: new Date(Date.now() - 10 * 60_000), createdAt: new Date()})
        const result = await replyToQuestion({questionId: "q1", answer: "Use the reset link.", author, notifyVisitor: false})
        expect(faqs.length).toBe(1)
        expect(result.faq).toBeDefined()
    })
})

test("answer drafts follow a repeated question back after an intervening one", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute))
    const a = {_id: "a", sessionId: "s", messageId: "ma", question: "Export invoices?", createdAt: at(1), repeatedAt: [at(5)]}
    const b = {_id: "b", sessionId: "s", messageId: "mb", question: "Change plan?", createdAt: at(3)}
    const messages = [
        {_id: "ma", role: "user", content: "Export invoices?", createdAt: at(0)},
        {_id: "r1", role: "agent", content: "Billing → Export", createdAt: at(2)},
        {_id: "mb", role: "user", content: "Change plan?", createdAt: at(3)},
        {_id: "r2", role: "agent", content: "Settings → Plan", createdAt: at(4)},
        {_id: "r3", role: "agent", content: "Pick CSV in Export", createdAt: at(6)}
    ]
    Object.assign(globalThis, {
        hasAiProvider: async () => false,
        useCollections: async () => ({
            messages: {
                findOne: async (filter: any) => messages.find((m) => m._id === filter._id) ?? null,
                find: (filter: any) => ({
                    sort: () => ({
                        limit: (limit: number) => ({
                            toArray: async () =>
                                messages
                                    .filter((m) => m.createdAt >= filter.createdAt.$gte && (!filter.createdAt.$lt || m.createdAt < filter.createdAt.$lt))
                                    .reverse()
                                    .slice(0, limit)
                        })
                    })
                })
            },
            questions: {find: (filter: any) => ({toArray: async () => [a, b].filter((q) => q._id !== filter._id.$ne)})},
            sessions: {findOne: async () => null}
        })
    })
    expect(await draftAnswerFromChat(a as any, project)).toEqual({humanReplies: 2, draft: "Billing → Export\n\nPick CSV in Export"})
    expect(await draftAnswerFromChat(b as any, project)).toEqual({humanReplies: 1, draft: "Settings → Plan"})
})

test("answer drafts cap the query before a different question takes over and keep the latest owned messages in order", async () => {
    const question = {_id: "a", sessionId: "s", question: "Export invoices?", createdAt: new Date(0)}
    const takeover = new Date(251)
    const messages = Array.from({length: 500}, (_, i) => ({role: "agent", content: `Reply ${i + 1}`, createdAt: new Date(i + 1)}))
    Object.assign(globalThis, {
        hasAiProvider: async () => false,
        useCollections: async () => ({
            messages: {
                find: (filter: any, options: any) => {
                    expect(filter).toEqual({sessionId: "s", createdAt: {$gte: question.createdAt, $lt: takeover}})
                    expect(options.projection).toEqual({_id: 0, createdAt: 1, role: 1, questionId: 1, content: 1})
                    return {
                        sort: (order: unknown) => {
                            expect(order).toEqual({createdAt: -1})
                            return {
                                limit: (limit: number) => {
                                    expect(limit).toBe(200)
                                    return {
                                        toArray: async () =>
                                            messages
                                                .filter((m) => m.createdAt >= filter.createdAt.$gte && m.createdAt < filter.createdAt.$lt)
                                                .reverse()
                                                .slice(0, limit)
                                    }
                                }
                            }
                        }
                    }
                }
            },
            questions: {find: () => ({toArray: async () => [{createdAt: takeover}]})},
            sessions: {findOne: async () => null}
        })
    })
    expect(await draftAnswerFromChat(question as any, project)).toEqual({
        humanReplies: 100,
        draft: messages
            .slice(150, 250)
            .map((m) => m.content)
            .join("\n\n")
    })
})

describe("shadowed follow-up attribution", () => {
    const base = Date.now() - 4 * 60 * 60_000
    const at = (minute: number) => new Date(base + minute * 60_000)

    async function setup(seed: {shadow?: Record<string, any>; deletedQuestions?: Array<{id: string; at: Date[]}>; repeatedAt?: Date[]}) {
        const questions = fakeCollection()
        const messages = fakeCollection()
        const sessions = fakeCollection()
        const projects = fakeCollection()
        await projects.insertOne({...project})
        await sessions.insertOne({_id: session._id, projectId: project._id, unansweredCount: 1, ...(seed.deletedQuestions ? {deletedQuestions: seed.deletedQuestions} : {})})
        const q1 = {
            _id: "q1",
            projectId: project._id,
            sessionId: session._id,
            messageId: "m1",
            question: "Export invoices?",
            reason: "low_confidence",
            status: "open",
            createdAt: at(1),
            updatedAt: at(1),
            ...(seed.repeatedAt ? {repeatedAt: seed.repeatedAt} : {})
        }
        await questions.insertOne(q1)
        if (seed.shadow) await questions.insertOne(seed.shadow)
        const history: ChatMessage[] = [
            {_id: "m1", projectId: project._id, sessionId: session._id, role: "user", content: "Export invoices?", createdAt: at(1)},
            {_id: "r1", projectId: project._id, sessionId: session._id, role: "agent", content: "Billing -> Export", createdAt: at(2)},
            {_id: "r2", projectId: project._id, sessionId: session._id, role: "agent", content: "Unrelated shadow reply", createdAt: at(4)},
            {_id: "m5", projectId: project._id, sessionId: session._id, role: "user", content: "CSV export still gives an empty file.", createdAt: at(5)},
            {_id: "r3", projectId: project._id, sessionId: session._id, role: "agent", content: "Pick CSV in Export", createdAt: at(6)}
        ]
        for (const msg of history) await messages.insertOne(msg)
        let comparisons = 0
        Object.assign(globalThis, {
            useCollections: async () => ({questions, messages, sessions, projects}),
            hasAiProvider: async () => true,
            projectModel: async () => "test",
            getAppSettings: async () => ({decisionModel: "cheap"}),
            sessionEnded: async () => false,
            newId: () => "reply-id",
            chatCompletion: async ({log}: any) => {
                if (log.action === "Questions.dedupe") {
                    comparisons++
                    return {content: "1"}
                }
                return {content: "Billing -> Export\n\nPick CSV in Export"}
            }
        })
        return {questions, messages, sessions, followup: history[3]!, history: history.slice(0, 4), getComparisons: () => comparisons}
    }

    test.each([
        ["dismissed question", {shadow: {_id: "q2", projectId: project._id, sessionId: session._id, question: "Change plan?", reason: "low_confidence", status: "dismissed", createdAt: at(3), updatedAt: at(3)}}],
        ["deleted question", {deletedQuestions: [{id: "q2", at: [at(3)]}]}],
        ["in-flight deleted question", {shadow: {_id: "q2", projectId: project._id, sessionId: session._id, createdAt: at(3), deletion: {wasOpen: true, at: at(4)}}}],
        ["upload_limit question", {shadow: {_id: "q2", projectId: project._id, sessionId: session._id, question: "Uploaded too many files", reason: "upload_limit", status: "open", createdAt: at(3), updatedAt: at(3)}}],
        ["older answered question (>60 min)", {shadow: {_id: "q2", projectId: project._id, sessionId: session._id, question: "Change plan?", reason: "low_confidence", status: "answered", createdAt: at(3), answeredAt: at(4), updatedAt: at(4)}}],
        ["earlier question repeated later", {shadow: {_id: "q2", projectId: project._id, sessionId: session._id, question: "Change plan?", reason: "low_confidence", status: "dismissed", createdAt: at(0), repeatedAt: [at(3)], updatedAt: at(3)}}]
    ] as const)("records follow-ups for an open question shadowed by a %s", async (_, seed) => {
        const {questions, followup, history, getComparisons} = await setup(seed)
        const prior = await sessionEscalations(session._id)
        expect(prior.map((q) => q._id)).toEqual(["q1"])

        // Before follow-up attribution, the later reply at minute 6 is past the cut-off at minute 3
        const before = (await questions.findOne({_id: "q1"})) as any
        Object.assign(globalThis, {hasAiProvider: async () => false})
        expect(await draftAnswerFromChat(before, project)).toEqual({humanReplies: 1, draft: "Billing -> Export"})

        Object.assign(globalThis, {hasAiProvider: async () => true})
        await recordChatFollowup(project, followup, history, prior)
        expect(getComparisons()).toBe(1)

        const after = (await questions.findOne({_id: "q1"})) as any
        expect(after.repeatedAt).toEqual([followup.createdAt])

        Object.assign(globalThis, {hasAiProvider: async () => false})
        expect(await draftAnswerFromChat(after, project)).toEqual({humanReplies: 2, draft: "Billing -> Export\n\nPick CSV in Export"})

        // escalationReplyScope also recognizes the unlinked reply at minute 6 as already in chat
        const reply = await replyToQuestion({questionId: "q1", answer: "Pick CSV in Export", author: {name: "Support", via: "admin"}, addToFaq: false, notifyVisitor: false})
        expect(reply.alreadyInChat).toBe(true)
    })

    test.each([
        ["no other questions", {}],
        ["an older dismissed question", {shadow: {_id: "q0", projectId: project._id, sessionId: session._id, question: "Old issue?", reason: "low_confidence", status: "dismissed", createdAt: at(0), updatedAt: at(0)}}],
        ["an older deleted question", {deletedQuestions: [{id: "q0", at: [at(0)]}]}],
        [
            "a dismissed question already superseded by repeatedAt",
            {shadow: {_id: "q2", projectId: project._id, sessionId: session._id, question: "Change plan?", reason: "low_confidence", status: "dismissed", createdAt: at(3), updatedAt: at(3)}, repeatedAt: [at(4)]}
        ]
    ] as const)("skips follow-up matching when the sole open question is not shadowed (%s)", async (_, seed) => {
        const {questions, followup, history, getComparisons} = await setup(seed)
        const prior = await sessionEscalations(session._id)
        expect(prior.map((q) => q._id)).toEqual(["q1"])

        await recordChatFollowup(project, followup, history, prior)
        expect(getComparisons()).toBe(0)
        expect((await questions.findOne({_id: "q1"}))?.repeatedAt).toEqual(seed.repeatedAt)
    })
})
