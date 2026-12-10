import {expect, test} from "bun:test"
import {runInNewContext} from "node:vm"
import {createError} from "h3"
import {chatAvailabilityError} from "../shared/utils/chat-availability"
import {getChatProject, publicChatConfig, publicUploadConfig, requireChatProject} from "../server/utils/chat-public"
import {allowedHostPatterns, frameAncestors} from "../server/utils/domains"

test("a disabled chat keeps its iframe allowlist and config but rejects session requests", async () => {
    const globals = globalThis as typeof globalThis & Record<string, unknown>
    const id = "disabled-embed-fixture"
    const project = {_id: id, title: "Demo", enabled: false, allowedDomains: ["https://allowed.example"], supportEmail: "help@example.test"}
    const headers = new Headers({"X-Frame-Options": "DENY"})
    const stubs = {
        defineEventHandler: (handler: unknown) => handler,
        getRequestPath: () => `/chat/${id}`,
        getRouterParam: () => id,
        getRequestHeader: () => undefined,
        useCollections: async () => ({projects: {findOne: async ({_id}: {_id: string}) => (_id === id ? project : null)}}),
        useRuntimeConfig: () => ({public: {adminUrl: "https://portal.example"}}),
        urlOrigin: (url: string) => new URL(url).origin,
        getAppSettings: async () => ({defaultRateLimit: 10}),
        setResponseHeaders: (_event: unknown, values: Record<string, string>) => {
            for (const [key, value] of Object.entries(values)) headers.set(key, value)
        },
        removeResponseHeader: (_event: unknown, name: string) => headers.delete(name),
        getChatProject,
        createError,
        requireChatProject,
        publicChatConfig,
        publicUploadConfig,
        frameAncestors,
        allowedHostPatterns
    }
    const originals = Object.keys(stubs).map((name) => [name, Object.getOwnPropertyDescriptor(globals, name)] as const)
    try {
        Object.assign(globals, stubs)
        const {default: chatSecurity} = await import("../server/middleware/chat-security")
        const {default: config} = await import("../server/api/chat/[projectId]/config.get")
        const event = {} as Parameters<typeof chatSecurity>[0]
        await chatSecurity(event)
        expect(headers.get("x-frame-options")).toBeNull()
        expect(headers.get("content-security-policy")).toBe("frame-ancestors 'self' https://portal.example https://allowed.example")
        expect(await config(event)).toMatchObject({enabled: false, allowedHosts: ["allowed.example"]})
        expect(headers.get("cache-control")).toBe("no-store")
        await expect(requireChatProject(event)).rejects.toMatchObject({statusCode: 403, statusMessage: "Chat disabled", data: {code: "CHAT_DISABLED"}})
        expect((await config(event)).supportEmail).toBe("help@example.test")
        project.enabled = true
        expect((await config(event)).supportEmail).toBeUndefined()
        project.enabled = false
        project.supportEmail = ""
        expect((await config(event)).supportEmail).toBeUndefined()
    } finally {
        for (const [name, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globals, name, descriptor)
            else delete globals[name]
        }
    }
})

test("an open chat rechecks its config for a disabled or missing project, not other request failures", () => {
    expect(chatAvailabilityError(403, {data: {code: "CHAT_DISABLED"}})).toBe("disabled")
    expect(chatAvailabilityError(404)).toBe("missing")
    expect(chatAvailabilityError(403)).toBeUndefined()
    expect(chatAvailabilityError(401)).toBeUndefined()
    expect(chatAvailabilityError(503)).toBeUndefined()
})

test.each([false, true])("the open embed tracks viewport bounds and clears them while zoomed (email link=%p)", async (fromEmail) => {
    const globals = globalThis as typeof globalThis & Record<string, unknown>
    const {defineEventHandler, setResponseHeaders} = globals
    let script: string
    try {
        globals.defineEventHandler = (handler: unknown) => handler
        globals.setResponseHeaders = () => {}
        const {default: handleEmbed} = await import("../server/routes/embed.js.ts")
        script = await handleEmbed({} as Parameters<typeof handleEmbed>[0])
    } finally {
        if (defineEventHandler === undefined) delete globals.defineEventHandler
        else globals.defineEventHandler = defineEventHandler
        if (setResponseHeaders === undefined) delete globals.setResponseHeaders
        else globals.setResponseHeaders = setResponseHeaders
    }

    const viewport = Object.assign(new EventTarget(), {height: 700, offsetTop: 0, scale: 1})
    const frames = new Map<number, () => void>()
    let nextFrameId = 0
    const window = Object.assign(new EventTarget(), {
        visualViewport: viewport,
        requestAnimationFrame(callback: () => void) {
            frames.set(++nextFrameId, callback)
            return nextFrameId
        },
        cancelAnimationFrame(id: number) {
            frames.delete(id)
        }
    }) as EventTarget & {RAGPulse: {open(): void; close(): void}}
    function paint() {
        const callbacks = [...frames.values()]
        frames.clear()
        for (const callback of callbacks) callback()
    }
    const style = new Map<string, string>()
    let frameSrc: string | undefined
    const panel = {
        style: {setProperty: style.set.bind(style), removeProperty: style.delete.bind(style)},
        appendChild(frame: {src: string}) {
            frameSrc = frame.src
        }
    }
    const button = {addEventListener() {}, setAttribute() {}, focus() {}}
    const root = {querySelector: (selector: string) => ({".p": panel, ".l": button, ".w": {classList: {add() {}, remove() {}}}})[selector]}
    const location = new URL("https://www.example.com")
    const token = `ragpulse=demo.known-session.${"a".repeat(64)}`
    const history = {
        replaceState: (_: unknown, __: string, url: string) => {
            location.href = new URL(url, location).href
        }
    }
    if (fromEmail) location.hash = `support&${token}`
    const document = {
        currentScript: {src: "https://chat.example.com/embed.js", getAttribute: (name: string) => (name === "data-project" ? "demo" : null)},
        body: {appendChild() {}},
        createElement: (tag: string) => (tag === "div" ? {attachShadow: () => root, style: {}, setAttribute() {}} : {contentWindow: {postMessage() {}}}),
        addEventListener() {}
    }
    runInNewContext(script, {
        window,
        document,
        location,
        history,
        URL,
        fetch: async () => {
            if (fromEmail) expect(location.hash).toBe("#support")
            return {ok: true, json: async () => ({allowedHosts: [location.hostname]})}
        },
        setTimeout() {}
    })
    if (!fromEmail) window.RAGPulse.open()
    await Bun.sleep(0)
    if (fromEmail) {
        expect(new URL(frameSrc!).hash).toBe(`#${token}`)
        expect(location.hash).toBe("#support")
    }
    expect(style.get("--viewport-height")).toBe("700px")

    viewport.dispatchEvent(new Event("resize"))
    viewport.dispatchEvent(new Event("scroll"))
    paint()
    viewport.height = 420
    viewport.offsetTop = 280
    paint()
    expect(style.get("--viewport-height")).toBe("420px")
    expect(style.get("--viewport-top")).toBe("280px")

    viewport.offsetTop = 260
    window.dispatchEvent(new Event("scroll"))
    paint()
    paint()
    expect(style.get("--viewport-top")).toBe("260px")

    viewport.dispatchEvent(new Event("resize"))
    paint()
    window.RAGPulse.close()
    viewport.height = 700
    viewport.offsetTop = 0
    viewport.dispatchEvent(new Event("resize"))
    window.dispatchEvent(new Event("scroll"))
    expect(frames.size).toBe(0)
    expect(style.get("--viewport-height")).toBe("420px")
    window.RAGPulse.open()
    expect(style.get("--viewport-height")).toBe("700px")
    expect(style.get("--viewport-top")).toBe("0px")

    viewport.scale = 2
    viewport.dispatchEvent(new Event("resize"))
    paint()
    paint()
    expect(style.has("--viewport-height")).toBe(false)
    expect(style.has("--viewport-top")).toBe(false)
})
