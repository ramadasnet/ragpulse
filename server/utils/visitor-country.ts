import {isIP} from "node:net"
import {countries} from "countries-list"
import ipaddr from "ipaddr.js"
import logger from "./logger"

let geoIp: Promise<typeof import("geoip-country") | undefined> | undefined

/** Returns an assigned ISO 3166-1 alpha-2 code, not a Cloudflare or CLDR special code. */
function countryCode(value?: string): string | undefined {
    const code = value?.trim().toUpperCase()
    if (code && Object.hasOwn(countries, code) && !["AC", "TA", "XK"].includes(code)) return code
}

/** Prefers Cloudflare's country header, then looks up a public IPv4 or IPv6 address locally. */
export async function detectVisitorCountry(cloudflareCountry: string | undefined, ip: string): Promise<string | undefined> {
    const country = countryCode(cloudflareCountry)
    if (country) return country
    if (!isIP(ip) || !ipaddr.isValid(ip)) return
    const address = ipaddr.process(ip)
    if (address.range() !== "unicast") return

    geoIp ??= import("geoip-country").catch(() => {
        logger.warn("Chat.country", "Visitor IP country database unavailable")
        return undefined
    })
    return countryCode((await geoIp)?.lookup(address.toString())?.country)
}
