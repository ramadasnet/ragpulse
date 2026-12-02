import {afterEach, describe, expect, test} from "bun:test"
import {getSmtpSettings} from "../server/utils/mail"

const defaults = {host: "smtp.mx.cloudflare.net", port: 465, secure: "", user: "api_token", pass: "", from: "RAGPulse <support@example.com>"}

function settingsWith(smtp: Partial<typeof defaults>) {
    Object.assign(globalThis, {useRuntimeConfig: () => ({smtp: {...defaults, ...smtp}, public: {appName: "RAGPulse"}})})
    return getSmtpSettings()
}

describe("SMTP settings", () => {
    afterEach(() => {
        delete process.env.CLOUDFLARE_API_TOKEN
        delete (globalThis as Record<string, unknown>).useRuntimeConfig
    })

    test("the default Cloudflare server uses CLOUDFLARE_API_TOKEN without a password", () => {
        process.env.CLOUDFLARE_API_TOKEN = "cf-token"
        expect(settingsWith({}).pass).toBe("cf-token")
        expect(settingsWith({secure: "true", host: ""}).pass).toBe("cf-token")
    })

    test("a password setting wins over CLOUDFLARE_API_TOKEN", () => {
        process.env.CLOUDFLARE_API_TOKEN = "cf-token"
        expect(settingsWith({pass: "smtp-token"}).pass).toBe("smtp-token")
    })

    test("a changed host, port, TLS mode or user never gets CLOUDFLARE_API_TOKEN", () => {
        process.env.CLOUDFLARE_API_TOKEN = "cf-token"
        expect(settingsWith({host: "smtp.example.com"}).pass).toBe("")
        expect(settingsWith({port: 587}).pass).toBe("")
        expect(settingsWith({secure: "false"}).pass).toBe("")
        expect(settingsWith({user: "me@example.com"}).pass).toBe("")
    })
})
