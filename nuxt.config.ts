import {fileURLToPath} from "node:url"
import setmeup from "setmeup"
import {marketingPaths} from "./shared/marketing"

// Build target: `admin` (dashboard, admin API, MCP, sync scheduler), `chat` (public chat page, chat API, embed.js),
// `landing` (static landing site, no server) or unset to serve everything from one server (development).
const target = process.env.RAGPULSE_APP || ""
if (target && target !== "admin" && target !== "chat" && target !== "landing") throw new Error(`Invalid RAGPULSE_APP "${target}", expected admin, chat or landing`)
const landing = target === "landing"

const settings = setmeup.newInstance()
settings.load(fileURLToPath(new URL("./settings.json", import.meta.url)))
// The Infisical connection is only used by server/preload.ts
const {infisical, ...runtimeSettings} = settings.settings

const chatOnly = ["app/pages/chat/**", "server/api/chat/**", "server/routes/embed.js.ts", "server/middleware/chat-security.ts"]
const adminOnly = [
    "app/pages/admin/**",
    "app/pages/index.vue",
    "app/pages/login.vue",
    "app/layouts/default.vue",
    "app/middleware/auth.global.ts",
    "server/api/*.ts",
    "server/api/models/**",
    "server/api/projects/**",
    "server/api/push/**",
    "server/api/system/**",
    "server/api/tokens/**",
    "server/api/users/**",
    "server/routes/auth/**",
    "server/routes/mcp.ts",
    "server/plugins/scheduler.ts"
]
const landingOnly = ["app/pages/landing.vue", "app/pages/compare/**"]
const discoveryRoutes = ["/sitemap.xml", "/llms.txt", "/llms-full.txt"]

/** Baseline headers for routes that must never be framed (dashboard, login) — chat pages set their own CSP in server/middleware/chat-security.ts */
const noFrameHeaders = {
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains"
}
// Nitro's srcDir is `server/`: a bare `server/**` ignore collapses to `**` there, which also excludes every public
// asset when Nitro copies them — so server files are excluded per directory instead.
const serverOnly = ["server/api/**", "server/middleware/**", "server/plugins/**", "server/routes/**", "server/utils/**", "server/preload.ts"]

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
    compatibilityDate: "2025-07-15",
    devtools: {enabled: false},
    modules: target === "chat" || landing ? [] : ["nuxt-auth-utils"],
    ignore: target === "admin" ? [...chatOnly, ...landingOnly] : target === "chat" ? [...adminOnly, ...landingOnly] : landing ? [...adminOnly, ...chatOnly, ...serverOnly] : [],
    // The per-app dev servers (dev:admin / dev:chat / dev:landing) pass RAGPULSE_BUILD_DIR so they can run at
    // the same time without overwriting each other's generated files in .nuxt
    buildDir: process.env.RAGPULSE_BUILD_DIR || ".nuxt",

    hooks: {
        // Public builds do not import the dashboard's global dialogs or notifications.
        "app:resolve"(app) {
            if (target === "chat" || landing) app.mainComponent = fileURLToPath(new URL("./app/app.public.vue", import.meta.url))
        },
        // Nuxt still sets Vite's deprecated css.devSourcemap: move its value to dev.sourcemap.css (remove once Nuxt does it)
        "vite:extendConfig"(config) {
            const {devSourcemap, ...css} = config.css ?? {}
            if (devSourcemap === undefined) return
            Object.assign(config, {css, dev: {...config.dev, sourcemap: {js: true, css: devSourcemap}}})
        },
        // The landing site serves its marketing page on /
        "pages:extend"(pages) {
            const home = pages.find((p) => p.path === "/landing")
            if (landing && home) home.path = "/"
        }
    },
    css: target === "chat" ? ["~/assets/css/base.css"] : landing ? ["~/assets/css/base.css", "~/assets/css/theme.css"] : ["~/assets/css/main.css"],

    app: {
        head: {
            htmlAttrs: {lang: "en"},
            title: "RAGPulse",
            meta: [
                {name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover"},
                {name: "color-scheme", content: "dark light"},
                {name: "theme-color", content: "#0a0b0e"}
            ],
            // The PWA manifest links are added from app/app.vue, only on dashboard and login routes
            link: [{rel: "icon", type: "image/svg+xml", href: "/favicon.svg"}]
        }
    },

    // Defaults from settings.json: server/preload.ts loads the actual values at startup
    runtimeConfig: {
        ...runtimeSettings,
        session: {maxAge: 30 * 24 * 60 * 60},
        // Build target (RAGPULSE_APP): empty when one server serves both the admin and the chat
        appTarget: target
    },

    // Landing is a fully static site: its headers live in landing/public/_headers instead (routeRules would
    // emit a generated _headers and clobber it)
    routeRules: landing
        ? {}
        : {
              "/": {headers: noFrameHeaders},
              "/admin/**": {ssr: false, headers: noFrameHeaders},
              "/login": {ssr: false, headers: noFrameHeaders},
              "/embed.js": {headers: {"X-Content-Type-Options": "nosniff"}}
          },

    nitro: {
        preset: landing ? "static" : "bun",
        // Keep the GeoLite2 license alongside the database files traced into the standalone chat output.
        ...(!landing &&
            target !== "admin" && {
                externals: {traceInclude: ["geoip-country/EULA", "geoip-country/LICENSE"]}
            }),
        // Cloudflare Pages/Workers headers for the static landing build
        publicAssets: landing ? [{dir: "landing/public", baseURL: "/"}] : [],
        ...(landing && {
            handlers: discoveryRoutes.map((route) => ({route, handler: fileURLToPath(new URL("./server/discovery.ts", import.meta.url))})),
            prerender: {routes: [...marketingPaths, ...discoveryRoutes]}
        })
    },

    vite: {
        optimizeDeps: {
            include: ["marked", "dompurify"]
        }
    },

    typescript: {
        strict: true
    }
})
