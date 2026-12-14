import {expect, test} from "bun:test"
import {configuredSignInProviders} from "../server/utils/auth"
import {adminSignInHealth, signInProviderNames} from "../shared/utils/sign-in"

test.each([
    [true, true, "Google or Microsoft"],
    [true, false, "Google"],
    [false, true, "Microsoft"],
    [false, false, ""]
] as const)("invite copy only names configured providers (Google: %s, Microsoft: %s)", (google, microsoft, expected) => {
    const providers = configuredSignInProviders({
        google: {clientId: "test-id", clientSecret: google ? "test-secret" : "", redirectURL: ""},
        microsoft: {clientId: microsoft ? "test-id" : "", clientSecret: "test-secret", redirectURL: "", tenant: "common"}
    })
    expect(providers).toEqual({google, microsoft})
    expect(signInProviderNames(providers)).toBe(expected)
})

test("no provider names appear if OAuth settings or availability data are missing", () => {
    expect(signInProviderNames(configuredSignInProviders())).toBe("")
    expect(signInProviderNames(null)).toBe("")
})

test.each([
    [true, true, true, "Configured via Google and Microsoft."],
    [true, false, true, "Configured via Google."],
    [false, true, true, "Configured via Microsoft."]
] as const)("admin sign-in health is OK when any provider is configured (Google: %s, Microsoft: %s)", (google, microsoft, ok, hint) => {
    expect(adminSignInHealth({google, microsoft})).toEqual({ok, level: "ok", hint})
})

test("admin sign-in health is an error when neither Google nor Microsoft is configured", () => {
    for (const providers of [{google: false, microsoft: false}, null, undefined]) {
        const health = adminSignInHealth(providers)
        expect(health.ok).toBe(false)
        expect(health.level).toBe("err")
        expect(health.hint).toContain("No OAuth sign-in provider is configured.")
        expect(health.hint).toContain("RAG_oauth_google_clientId")
        expect(health.hint).toContain("RAG_oauth_microsoft_clientId")
    }
})
