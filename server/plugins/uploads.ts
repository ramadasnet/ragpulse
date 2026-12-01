// Discards visitor uploads that are due. Runs on every instance (not only with the scheduler), because files in the
// temp folder can only be deleted by the machine that stores them.
import logger from "../utils/logger"

const SWEEP_INTERVAL_MS = 60_000

export default defineNitroPlugin((nitroApp) => {
    if (import.meta.prerender) return
    let running = false

    async function sweep() {
        if (running) return
        running = true
        try {
            const discarded = await discardDueUploads()
            if (discarded) logger.info("Uploads.discard", `Discarded ${discarded} upload(s)`)
            const swept = await sweepTempUploads()
            if (swept) logger.info("Uploads.discard", `Deleted ${swept} file(s) from the temp folder`)
        } catch (err) {
            logger.error("Uploads.discard", "Discarding uploads failed", err)
        } finally {
            running = false
        }
    }

    const startup = setTimeout(sweep, 5000)
    const interval = setInterval(sweep, SWEEP_INTERVAL_MS)
    nitroApp.hooks.hook("close", () => {
        clearTimeout(startup)
        clearInterval(interval)
    })
})
