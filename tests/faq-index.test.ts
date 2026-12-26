import {afterAll, beforeEach, describe, expect, mock, test} from "bun:test"
import type {User} from "../shared/types"
import {canAccessProject, hasProjectPermission, requireProjectAccess, sha256} from "../server/utils/auth"
import {deleteFaq, faqTextToMarkdown, indexFaq} from "../server/utils/faq-index"
import {registerMcpKnowledgeTools} from "../server/utils/mcp/knowledge"
import {addAnswerToFaq} from "../server/utils/questions"
import {cleanFaqText} from "../server/utils/session-learning"
import {fakeCollection} from "./fake-collection"

for (const name of ["types", "utils/instructions", "utils/webhook"]) mock.module(`#shared/${name}`, () => import(`../shared/${name === "types" ? "types/index" : name}.ts`))
const {deleteProjectCascade} = await import("../server/utils/projects")

describe("faqTextToMarkdown", () => {
    test("keeps plain text and markdown untouched", () => {
        expect(faqTextToMarkdown("How do I pay? Card, PayPal or transfer.")).toBe("How do I pay? Card, PayPal or transfer.")
        expect(faqTextToMarkdown("Use **this** when a < b")).toBe("Use **this** when a < b")
        expect(faqTextToMarkdown("Returns a <promise>")).toBe("Returns a <promise>")
    })

    test("converts HTML fragments to markdown", () => {
        expect(faqTextToMarkdown("<p>Yes, we ship to the <b>EU</b>.</p><ul><li>3–5 days</li></ul>")).toBe("Yes, we ship to the **EU**.\n\n-   3–5 days")
        expect(faqTextToMarkdown('Pay <a href="https://x.dev/pay">online</a> or call us')).toBe("Pay [online](https://x.dev/pay) or call us")
        expect(faqTextToMarkdown("Open <strong>Settings</strong>, then <code>Save</code>")).toBe("Open **Settings**, then `Save`")
    })

    test("leaves tags inside code untouched and converts the rest", () => {
        expect(faqTextToMarkdown("Use `<b>` for bold.")).toBe("Use `<b>` for bold.")
        expect(faqTextToMarkdown("<p>Use <b>x</b> and `<i>y</i>`</p>")).toBe("Use **x** and `<i>y</i>`")
        expect(faqTextToMarkdown("a <style>p{}</style> b <b>c</b>")).toBe("a  b **c**")
    })

    test("decodes entities and drops comments", () => {
        expect(faqTextToMarkdown("Fish &amp; Chips <!-- note -->")).toBe("Fish & Chips")
    })

    test("keeps the original when the conversion would leave nothing", () => {
        const form = "<form><input type='text'></form>"
        expect(faqTextToMarkdown(form)).toBe(form)
    })
})

describe("the search index of FAQ entries", () => {
    const globals = globalThis as typeof globalThis & Record<string, any>
    const stubs = {
        defineEventHandler: (handler: unknown) => handler,
        createError: (error: object) => Object.assign(new Error(), error),
        getRouterParam: (event: any, name: string) => event.params[name],
        readIngestBody: async (event: any) => event.body,
        faqPatchInputSchema: {},
        faqTextToMarkdown,
        requireProjectAccess,
        canAccessProject,
        hasProjectPermission,
        useCollections: async () => db,
        newId: () => crypto.randomUUID(),
        getAppSettings: async () => ({autoTranslate: false, defaultLanguage: "en"}),
        hasAiProvider: async () => false,
        estimateTokens: (text: string) => text.length,
        sha256,
        cleanFaqText,
        deleteFaq,
        indexFaq,
        createEmbeddings: async ([text]: string[]) => {
            await onEmbed?.(text!)
            return {embeddings: [[1]], key: "model#1"}
        }
    }
    const original = Object.keys(stubs).map((name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
    const manager = {_id: "u1", role: "assistant", name: "Sam", email: "sam@example.test", projects: [{projectId: "p1", permissions: ["sources:manage"]}]} as unknown as User
    const answeredAt = new Date()

    let db: Record<string, any>
    /** Runs while a text is embedded */
    let onEmbed: ((text: string) => unknown) | undefined

    const gate = () => {
        let open!: () => void
        const opened = new Promise<void>((resolve) => (open = resolve))
        return {open, opened}
    }
    const mcp = (name: string, args: object) => {
        const tools: Record<string, (args: object) => Promise<any>> = {}
        registerMcpKnowledgeTools({registerTool: (tool: string, _: unknown, run: any) => (tools[tool] = run)} as any, {user: manager, token: null})
        return tools[name]!({project_id: "p1", ...args})
    }
    const rest = async (method: "patch" | "delete", faqId: string, body?: object) => {
        const {default: handler} = method === "patch" ? await import("../server/api/projects/[id]/faqs/[faqId].patch") : await import("../server/api/projects/[id]/faqs/[faqId].delete")
        return handler({params: {id: "p1", faqId}, context: {user: manager}, body} as any)
    }
    const remove = {
        "the admin": (faqId: string) => rest("delete", faqId),
        MCP: async (faqId: string) => {
            const result = await mcp("delete_faq", {faq_id: faqId})
            if (result.isError) throw Object.assign(new Error(result.content[0].text), {statusCode: 404})
        }
    }
    const removers = Object.keys(remove) as Array<keyof typeof remove>
    const save = (answer: string, _id = "faq") => ({_id, projectId: "p1", question: "Q?", answer, createdAt: new Date(), updatedAt: new Date()})
    const index = async () => indexFaq(await db.faqs!.findOne({_id: "faq"}))
    const edit = (answer: string) => rest("patch", "faq", {answer})
    const contents = async () => (await db.chunks.find({}).toArray()).map((c: {content: string}) => c.content.split("A: ")[1])

    beforeEach(async () => {
        onEmbed = undefined
        db = Object.fromEntries(["projects", "questions", "sessions", "faqs", "chunks", "documents", "sources", "messages", "syncRuns", "uploads", "users"].map((name) => [name, fakeCollection()]))
        await db.projects!.insertOne({_id: "p1", title: "Test"})
        await db.sessions!.insertOne({_id: "s1", projectId: "p1"})
        await db.questions!.insertOne({_id: "q1", projectId: "p1", sessionId: "s1", question: "Q?", status: "answered", answer: "One", answeredAt, createdAt: answeredAt})
        Object.assign(globals, stubs)
    })

    afterAll(() => {
        for (const [name, descriptor] of original) {
            if (descriptor) Object.defineProperty(globals, name, descriptor)
            else delete globals[name]
        }
    })

    const add = () => addAnswerToFaq("q1", "admin", {answeredAt})
    const expectNothingLeft = async () => {
        expect(await contents()).toEqual([])
        expect(await db.faqs!.countDocuments({})).toBe(0)
        expect((await db.questions!.findOne({_id: "q1"})).faqId).toBeUndefined()
    }

    describe.each(removers)("an entry deleted by %s", (by) => {
        const removeAdded = async () => remove[by]((await db.faqs!.findOne({}))._id)

        test("while the added answer is embedded is not found anymore", async () => {
            onEmbed = removeAdded
            await expect(add()).rejects.toMatchObject({statusCode: 409})
            await expectNothingLeft()
        })

        test("right before its chunk is saved is not found anymore", async () => {
            const insert = db.chunks!.insertOne
            db.chunks!.insertOne = async (doc: object) => {
                await removeAdded()
                await insert(doc)
            }
            await expect(add()).rejects.toMatchObject({statusCode: 409})
            await expectNothingLeft()
        })

        test("right before it is linked leaves no link to it", async () => {
            const insert = db.faqs!.insertOne
            db.faqs!.insertOne = async (doc: object) => {
                await insert(doc)
                await removeAdded()
            }
            await expect(add()).rejects.toMatchObject({statusCode: 409})
            await expectNothingLeft()
        })

        test("can be deleted again when its chunk could not be removed", async () => {
            const {faq} = await add()
            const deleteMany = db.chunks!.deleteMany
            db.chunks!.deleteMany = async () => {
                throw new Error("write failed")
            }
            await expect(remove[by](faq._id)).rejects.toThrow("write failed")
            db.chunks!.deleteMany = deleteMany
            await remove[by](faq._id)
            await expectNothingLeft()
            await expect(remove[by](faq._id)).rejects.toMatchObject({statusCode: 404})
        })

        test("of another project is refused and stays searchable", async () => {
            await db.faqs!.insertOne({...save("Other"), projectId: "p2"})
            await index()
            await expect(remove[by]("faq")).rejects.toMatchObject({statusCode: 404})
            expect(await contents()).toEqual(["Other"])
        })
    })

    test.each(["first", "last"])("an entry edited while it is embedded is found by its new text, with the older run finishing %s", async (order) => {
        await db.faqs!.insertOne(save("One"))
        const [one, two] = [gate(), gate()]
        onEmbed = (text) => (text.endsWith("One") ? one.opened : two.opened)
        const older = index()
        await Bun.sleep(1)
        const newer = edit("Two")
        await Bun.sleep(1)
        const [a, b] = order === "first" ? [one, two] : [two, one]
        a.open()
        await Bun.sleep(5)
        b.open()
        await Promise.all([older, newer])
        expect(await contents()).toEqual(["Two"])
    })

    test("an older run never removes the chunk of a newer one", async () => {
        await db.faqs!.insertOne(save("One"))
        const insert = db.chunks!.insertOne
        const seen: string[][] = []
        db.chunks!.insertOne = async (doc: {content: string}) => {
            db.chunks!.insertOne = insert
            await insert(doc)
            await edit("Two")
            const {deleteMany} = db.chunks!
            db.chunks!.deleteMany = async (filter: object) => {
                const result = await deleteMany(filter)
                seen.push(await contents())
                return result
            }
        }
        await index()
        expect(await contents()).toEqual(["Two"])
        for (const list of seen) expect(list).toContain("Two")
    })

    test("an edit undone while it is embedded leaves the original text", async () => {
        await db.faqs!.insertOne(save("One"))
        await index()
        onEmbed = async (text) => {
            if (text.endsWith("Two")) await edit("One")
        }
        await edit("Two")
        expect(await contents()).toEqual(["One"])
    })

    test("two runs of the same text leave one chunk", async () => {
        await db.faqs!.insertOne(save("One"))
        await Promise.all([index(), index(), index()])
        expect(await contents()).toEqual(["One"])
    })

    test("an edit that can't be embedded is not found by the old text, and keeps the chunk of a newer edit", async () => {
        await db.faqs!.insertOne(save("One"))
        await index()
        onEmbed = async (text) => {
            if (!text.endsWith("Two")) return
            await edit("Three")
            throw new Error("no embeddings")
        }
        expect(await mcp("update_faq", {faq_id: "faq", answer: "Two"})).toMatchObject({structuredContent: {indexed: false}})
        expect(await contents()).toEqual(["Three"])
        onEmbed = () => Promise.reject(new Error("no embeddings"))
        expect(await edit("Four")).toMatchObject({answer: "Four", indexError: "no embeddings"})
        expect(await contents()).toEqual([])
    })

    test("a project deleted while an entry is embedded leaves no chunk", async () => {
        await db.faqs!.insertOne(save("One"))
        onEmbed = () => deleteProjectCascade("p1")
        await index()
        expect(await contents()).toEqual([])
    })
})
