// Loads the settings once at process startup with SetMeUp: settings.json (production defaults), settings.<APP_ENV or NODE_ENV>.json,
// then Infisical secrets named like the environment variables without the RAG_ prefix (smtp_pass, CLOUDFLARE_API_TOKEN), then RAG_ environment variables.
// Runs from server/preload.ts, outside the Nitro bundle, so it must not depend on Nitro or Nuxt.
// Nuxt reads its runtime config from NUXT_ variables, so every resolved setting is handed over as one of those,
// replacing any NUXT_ variable that was set directly.
import path from "node:path"
import setmeup, {type InfisicalOptions} from "setmeup"

const envPrefix = "RAG_"
const infisicalPrefix = `${envPrefix}infisical_`

type InfisicalSettings = Partial<Record<"clientId" | "clientSecret" | "projectId" | "environment" | "secretPath" | "siteUrl", unknown>>

/** Infisical Universal Auth connection from the infisical settings, undefined without a client ID. */
function infisicalConnection(settings: InfisicalSettings = {}): InfisicalOptions | undefined {
    const [clientId, clientSecret, projectId, environment, secretPath, siteUrl] = (["clientId", "clientSecret", "projectId", "environment", "secretPath", "siteUrl"] as const).map((key) => String(settings[key] ?? "").trim())
    if (!clientId) return undefined
    if (!clientSecret || !projectId) {
        throw new Error("RAG_infisical_clientSecret and RAG_infisical_projectId are required when RAG_infisical_clientId is set")
    }
    return {clientId, clientSecret, projectId, environment: environment || "prod", secretPath: secretPath || "/", siteUrl: siteUrl || "https://app.infisical.com"}
}

/** The NUXT_ variables Nitro reads for the settings: smtp.pass = NUXT_SMTP_PASS, mongodbUri = NUXT_MONGODB_URI. */
export function runtimeConfigEnv(settings: Record<string, unknown>, prefix = "NUXT"): Record<string, string> {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(settings)) {
        const name = `${prefix}_${key.replace(/([a-z\d])([A-Z])/g, "$1_$2").toUpperCase()}`
        if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(env, runtimeConfigEnv(value as Record<string, unknown>, name))
        else env[name] = Array.isArray(value) ? JSON.stringify(value) : String(value ?? "")
    }
    return env
}

/**
 * Loads the settings into process.env as NUXT_ variables. The Infisical connection comes from the infisical settings,
 * which are not handed over, and the RAG_infisical_ variables are removed from the environment;
 * and empty RAG_ variables are ignored so they don't hide Infisical values. Infisical secrets are ignored unless their
 * top-level setting is in the settings files, except CLOUDFLARE_API_TOKEN, which is set in the environment when it is not set there already.
 * @param dir Folder of the settings files.
 */
export async function loadStartupSettings(dir = process.cwd()): Promise<void> {
    const env = process.env
    for (const [key, value] of Object.entries(env)) {
        if (key.startsWith(envPrefix) && !value) delete env[key]
    }
    const instance = setmeup.newInstance()
    const appEnv = env.APP_ENV || env.NODE_ENV || "development"
    instance.load([path.join(dir, "settings.json"), path.join(dir, `settings.${appEnv}.json`)])
    // Taken before the RAG_ variables are loaded, so they can't widen what Infisical may set
    const fileKeys = new Set(Object.keys(instance.settings))
    instance.loadFromEnv(envPrefix)
    const connection = infisicalConnection(instance.settings.infisical)
    for (const key of Object.keys(env)) {
        if (key.startsWith(infisicalPrefix)) delete env[key]
    }
    if (connection) {
        // Secret keys have no prefix and SetMeUp nests them by underscore: smtp_pass is vault.smtp.pass
        const {infisical, CLOUDFLARE, ...vault} = (await setmeup.newInstance().loadFromInfisical(connection)) ?? {}
        instance.loadJson(Object.fromEntries(Object.entries(vault).filter(([key]) => fileKeys.has(key))))
        const cloudflareToken = CLOUDFLARE?.API?.TOKEN
        if (cloudflareToken && !env.CLOUDFLARE_API_TOKEN) env.CLOUDFLARE_API_TOKEN = String(cloudflareToken)
        instance.loadFromEnv(envPrefix)
    }
    const {infisical, ...settings} = instance.settings
    Object.assign(env, runtimeConfigEnv(settings))
}
