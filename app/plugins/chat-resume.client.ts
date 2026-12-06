export default defineNuxtPlugin({
    name: "chat-resume",
    // Strip bearer credentials before Nuxt's pre-order router snapshots or scrolls to the hash.
    order: -21,
    setup() {
        const chatResume = shallowRef<{projectId: string; sessionId: string; token: string}>()
        function readResume() {
            if (!/\/chat\/[\w-]{1,64}\/?$/.test(location.pathname)) return
            const hash = /(?:^#|&)ragpulse=([\w-]{1,64})\.([\w-]{1,64})\.([a-f0-9]{64})$/.exec(location.hash)
            if (!hash) return
            history.replaceState(history.state, "", location.origin + location.pathname + location.search + location.hash.slice(0, hash.index))
            chatResume.value = {projectId: hash[1]!, sessionId: hash[2]!, token: `resume_${hash[3]}`}
        }
        readResume()
        window.addEventListener("popstate", readResume, {capture: true})
        return {provide: {chatResume}}
    }
})
