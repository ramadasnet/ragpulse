// Passed to Bun with --preload by the dev, start, landing build and Docker commands, so the settings are loaded before Nuxt reads its runtime config.
// A parent process may have already loaded them and passed them down in the environment
// (`nuxt dev` forks the dev server as a child); the marker makes the preload idempotent.
import {loadStartupSettings} from "./utils/startup-settings"

if (!process.env.RAG_SETTINGS_LOADED) {
    await loadStartupSettings()
    process.env.RAG_SETTINGS_LOADED = "true"
}
