import {afterEach, beforeEach, describe, expect, spyOn, test} from "bun:test"
import {fileURLToPath} from "node:url"
import {loadNuxtConfig} from "@nuxt/kit"
import {loadStartupSettings, runtimeConfigEnv} from "../server/utils/startup-settings"

const root = fileURLToPath(new URL("../", import.meta.url))
const infisical = {RAG_infisical_clientId: "client-id", RAG_infisical_clientSecret: "client-secret", RAG_infisical_projectId: "project-id"}

function secret(secretKey: string, secretValue: string) {
    return {secretKey, secretValue}
}

describe("startup settings", () => {
    let fetchSpy: ReturnType<typeof spyOn>
    let env: NodeJS.ProcessEnv

    beforeEach(() => {
        env = process.env
        process.env = {}
        fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"))
    })

    afterEach(() => {
        process.env = env
        fetchSpy.mockRestore()
    })

    test("names the variables the way Nitro reads the runtime config", async () => {
        const config = await loadNuxtConfig({cwd: root, dotenv: false})
        const {appTarget, session, ...settings} = config.runtimeConfig as Record<string, unknown>
        const names = Object.keys(runtimeConfigEnv(settings))

        expect(names).toContain("NUXT_MONGODB_URI")
        expect(names).toContain("NUXT_SMTP_PASS")
        expect(names).toContain("NUXT_APP_SECRET")
        expect(names).toContain("NUXT_UPLOADS_R2_ACCESS_KEY_ID")
        expect(names).toContain("NUXT_OAUTH_GOOGLE_REDIRECT_URL")
        expect(names).toContain("NUXT_OPENCODE_GO_API_KEY")
        expect(names).toContain("NUXT_PUBLIC_ADMIN_URL")
    })

    test("loads settings.json and RAG_ variables, replacing NUXT_ variables", async () => {
        Object.assign(process.env, {RAG_smtp_pass: "token", RAG_public_adminUrl: "https://portal.example.com", RAG_sync_tickSeconds: "30", RAG_mongodb_uri: "", NUXT_SMTP_PASS: "old"})

        await loadStartupSettings(root)

        expect(process.env.NUXT_SMTP_PASS).toBe("token")
        expect(process.env.NUXT_SMTP_HOST).toBe("smtp.mx.cloudflare.net")
        expect(process.env.NUXT_PUBLIC_ADMIN_URL).toBe("https://portal.example.com")
        expect(process.env.NUXT_SYNC_TICK_SECONDS).toBe("30")
        expect(process.env.NUXT_MONGODB_URI).toBe("mongodb://127.0.0.1:27017/ragpulse?directConnection=true")
        expect(fetchSpy).not.toHaveBeenCalled()
    })

    test("production uses settings.json only, development adds settings.development.json", async () => {
        process.env.NODE_ENV = "production"
        await loadStartupSettings(root)
        expect(process.env.NUXT_MONGODB_URI).toBe("")
        expect(process.env.NUXT_LOG_JSON).toBe("true")

        process.env = {}
        await loadStartupSettings(root)
        expect(process.env.NUXT_MONGODB_URI).toBe("mongodb://127.0.0.1:27017/ragpulse?directConnection=true")
        expect(process.env.NUXT_LOG_JSON).toBe("false")
    })

    test("requires the client secret and project ID", async () => {
        process.env.RAG_infisical_clientId = "client-id"
        await expect(loadStartupSettings(root)).rejects.toThrow("RAG_infisical_clientSecret")
        expect(fetchSpy).not.toHaveBeenCalled()
    })

    test("loads Infisical once, below RAG_ variables, and removes the bootstrap variables", async () => {
        fetchSpy.mockResolvedValueOnce(Response.json({accessToken: "access-token"}))
        fetchSpy.mockResolvedValueOnce(
            Response.json({
                secrets: [
                    secret("appSecret", "vault-secret"),
                    secret("mongodb_uri", "mongodb://infisical"),
                    secret("smtp_pass", "vault-token"),
                    secret("infisical_clientSecret", "ignored"),
                    secret("CLOUDFLARE_API_TOKEN", "cf-token"),
                    secret("RAG_appSecret", "ignored"),
                    secret("OTHER_APP_secret", "ignored")
                ],
                imports: [{secrets: [secret("appSecret", "imported"), secret("openrouter_apiKey", "imported")]}]
            })
        )
        Object.assign(process.env, infisical, {RAG_infisical_environment: "staging", RAG_mongodb_uri: "mongodb://local", RAG_smtp_pass: ""})

        await loadStartupSettings(root)

        expect(process.env.NUXT_APP_SECRET).toBe("vault-secret")
        expect(process.env.NUXT_OPENROUTER_API_KEY).toBe("imported")
        expect(process.env.NUXT_MONGODB_URI).toBe("mongodb://local")
        expect(process.env.NUXT_SMTP_PASS).toBe("vault-token")
        expect(process.env.CLOUDFLARE_API_TOKEN).toBe("cf-token")
        expect(Object.values(process.env)).not.toContain("ignored")
        expect(Object.keys(process.env).filter((key) => key.startsWith("RAG_infisical_"))).toEqual([])
        expect(Object.keys(process.env).filter((key) => key.startsWith("NUXT_INFISICAL_"))).toEqual([])
        expect(fetchSpy).toHaveBeenCalledTimes(2)
        const url = new URL(String(fetchSpy.mock.calls[1]![0]))
        expect(url.searchParams.get("environment")).toBe("staging")
        expect(url.searchParams.get("projectId")).toBe("project-id")
    })
})
