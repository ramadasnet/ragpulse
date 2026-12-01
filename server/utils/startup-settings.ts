// Loads the settings once at process startup with SetMeUp: settings.json (production defaults), settings.<APP_ENV or NODE_ENV>.json,
// then Infisical secrets named like the environment variables (RAG_smtp_pass, CLOUDFLARE_API_TOKEN), then RAG_ environment variables.
// Runs from server/preload.ts, outside the Nitro bundle, so it must not depend on Nitro or Nuxt.
// Nuxt reads its runtime config from NUXT_ variables, so every resolved setting is handed over as one of those,
// replacing any NUXT_ variable that was set directly.
import path from "node:path"
import setmeup, {type InfisicalOptions} from "setmeup"

const envPrefix = "RAG_"
const infisicalPrefix = `${envPrefix}INFISICAL_`

type Env = Record<string, string | undefined>

/** Infisical Universal Auth connection from the RAG_INFISICAL_ variables, undefined without a client ID. */
function infisicalConnection(env: Env): InfisicalOptions | undefined {
    const {RAG_INFISICAL_CLIENT_ID: clientId, RAG_INFISICAL_CLIENT_SECRET: clientSecret, RAG_INFISICAL_PROJECT_ID: projectId} = env
    if (!clientId) return undefined
    if (!clientSecret || !projectId) {
        throw new Error("RAG_INFISICAL_CLIENT_SECRET and RAG_INFISICAL_PROJECT_ID are required when RAG_INFISICAL_CLIENT_ID is set")
    }
    return {
        clientId,
        clientSecret,
        projectId,
        environment: env.RAG_INFISICAL_ENVIRONMENT || "prod",
        secretPath: env.RAG_INFISICAL_SECRET_PATH || "/",
        siteUrl: env.RAG_INFISICAL_SITE_URL || "https://app.infisical.com"
    }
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
 * Loads the settings into process.env as NUXT_ variables. The RAG_INFISICAL_ variables are removed from the environment,
 * and empty RAG_ variables are ignored so they don't hide Infisical values. Other Infisical secrets are ignored,
 * except CLOUDFLARE_API_TOKEN, which is set in the environment when it is not set there already.
 * @param dir Folder of the settings files.
 */
export async function loadStartupSettings(dir = process.cwd()): Promise<void> {
    const env = process.env
    const connection = infisicalConnection(env)
    for (const [key, value] of Object.entries(env)) {
        if (key.startsWith(infisicalPrefix) || (key.startsWith(envPrefix) && !value)) delete env[key]
    }
    const instance = setmeup.newInstance()
    const appEnv = env.APP_ENV || env.NODE_ENV || "development"
    instance.load([path.join(dir, "settings.json"), path.join(dir, `settings.${appEnv}.json`)])
    if (connection) {
        // SetMeUp nests the secret keys by underscore: RAG_smtp_pass is vault.RAG.smtp.pass
        const vault = (await setmeup.newInstance().loadFromInfisical(connection)) ?? {}
        const {INFISICAL, ...settings} = vault.RAG ?? {}
        instance.loadJson(settings)
        const cloudflareToken = vault.CLOUDFLARE?.API?.TOKEN
        if (cloudflareToken && !env.CLOUDFLARE_API_TOKEN) env.CLOUDFLARE_API_TOKEN = String(cloudflareToken)
    }
    instance.loadFromEnv(envPrefix)
    Object.assign(env, runtimeConfigEnv(instance.settings))
}
