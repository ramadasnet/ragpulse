import {expect, test} from "bun:test"
import {detectVisitorCountry} from "../server/utils/visitor-country"

test("prefers a normalized Cloudflare country over the visitor IP", async () => {
    expect(await detectVisitorCountry(" pt ", "8.8.8.8")).toBe("PT")
})

test.each([undefined, "", "XX", "T1", "ZZ", "XK", "PT, US"])("falls back to the visitor IP for country header %s", async (header) => {
    expect(await detectVisitorCountry(header, "8.8.8.8")).toBe("US")
})

test.each(["2001:4860:4860::8888", "::ffff:8.8.8.8"])("looks up the country of %s", async (ip) => {
    expect(await detectVisitorCountry(undefined, ip)).toBe("US")
})

test.each(["unknown", "127.0.0.1", "192.168.1.1", "::1", "fd00::1", "::ffff:10.0.0.1", "fe80::1%eth0.100", "2001:4860:4860::8888%eth0-1"])("leaves country unset for %s", async (ip) => {
    expect(await detectVisitorCountry(undefined, ip)).toBeUndefined()
})
