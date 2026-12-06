import {expect, test} from "bun:test"
import {shallowRef} from "vue"

test("the resume plugin removes the credential before the router can read the initial or updated URL", async () => {
    const proof = "a".repeat(64)
    const hash = `ragpulse=demo.session.${proof}`
    const location = new URL(`https://chat.example.com/chat/demo?embed=1#${hash}`)
    const window = new EventTarget()
    const globals = {defineNuxtPlugin: (plugin: unknown) => plugin, shallowRef, window, location, history: {replaceState: (_: unknown, __: string, url: string) => (location.href = url)}}
    const descriptors = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
    Object.assign(globalThis, globals)
    try {
        const {default: plugin} = await import("../app/plugins/chat-resume.client")
        const {chatResume} = (plugin as any).setup().provide
        expect((plugin as any).order).toBeLessThan(-20)
        expect(location.href).toBe("https://chat.example.com/chat/demo?embed=1")
        expect(chatResume.value).toEqual({projectId: "demo", sessionId: "session", token: `resume_${proof}`})

        let routerHash: string | undefined
        window.addEventListener("popstate", () => (routerHash = location.hash))
        location.hash = `help&${hash}`
        window.dispatchEvent(new Event("popstate"))
        expect(routerHash).toBe("#help")
    } finally {
        for (const [key, descriptor] of descriptors) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor)
            else Reflect.deleteProperty(globalThis, key)
        }
    }
})
