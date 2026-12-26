# RAGPulse — agent briefing

Self-hosted, single-tenant AI support chat: indexes docs (FAQ, git repos, web pages), embeds a visitor chat widget, escalates unanswered questions to email. External bots/agents integrate over MCP at `/mcp` (personal API tokens).

## Stack

- TypeScript, Nuxt 4 (Nitro `bun` preset), Vue 3, zod — Bun, `bun.lock`
- MongoDB for documents + vectors: native `$vectorSearch` on Atlas / `mongodb-atlas-local` / `mongod`+mongot; automatic in-app cosine fallback on plain mongod
- Multiple AI providers over their OpenAI-compatible APIs (`server/utils/llm.ts`, registry in `shared/utils/ai-providers.ts`); model ids are `provider:model`, unprefixed legacy ids belong to OpenRouter (or the custom provider)
- `@modelcontextprotocol/sdk`, `nuxt-auth-utils` (Google/Microsoft), nodemailer, Readability/turndown/unpdf for ingestion
- Tests `bun test` (`tests/`); typecheck = `vue-tsc` on `.nuxt/tsconfig.{server,app}.json`; Prettier via `format`/`format:check`

## One codebase, three apps

- `RAGPULSE_APP=admin|chat|landing` selects the build; unset (`bun run dev`) = all-in-one on :3000 with landing at `/landing`
- Production split: **admin** (dashboard, admin API, `/mcp`, sync scheduler) and **chat** (visitor chat, `/api/chat/**`, `/embed.js`) — separate Docker images (`docker build --target admin|chat`), compose maps them to :3000/:3001
- **landing** is a static site (`bun run build:landing` → `.output/public`) deployed to Cloudflare via `wrangler.jsonc`
- `app.vue` vs `app.public.vue`: public builds (chat/landing) swap in the stripped public root component

## Commands

- dev: `make dev` (:3000) · `make dev-admin` (:3030) · `make dev-chat` (:3031) · `make dev-landing` (:3032)
- verify: `bun run check` (= `make check`) — what the `check` job in `docker.yml` runs
- DB only: `make db` — `docker compose up -d mongodb`
- containers: `make docker-build` / `make up` / `make down`
- prod build locally: `bun run build:admin|build:chat|build:landing`, `bun run start`
- deps+version: `make update` — `bun update` + date-version `YY.WWD.1HHMM`

## Conventions

- Settings: SetMeUp loads `settings.json` (production defaults, no credentials), then `settings.<APP_ENV|NODE_ENV>.json` (`settings.development.json` when unset: local MongoDB, console logs), then Infisical (`infisical` block, `RAG_infisical_*`; secrets named like the envs without the `RAG_` prefix, `smtp_pass`, plus `CLOUDFLARE_API_TOKEN`), then `RAG_` envs (`RAG_smtp_pass` = `smtp.pass`) once at startup, and hands them to Nuxt runtime config as `NUXT_*` envs (`server/utils/startup-settings.ts`); directly set `NUXT_*` envs are replaced. Build envs stay `RAGPULSE_APP` / `RAGPULSE_BUILD_DIR`
- `CLOUDFLARE_API_TOKEN` is the SMTP password fallback only for the default Cloudflare transport (host, port, TLS, user unchanged)
- `server/preload.ts` runs via `bun --preload` in every dev/start/Docker command and loads the settings before Nuxt reads config (also for `build:landing`, which needs the `public` settings) — always run through the package.json scripts, never bare `nuxt`
- `landing/` contains only `public/` assets; the landing pages live in the main `app/` tree

## Corner cases

- The compose `mongodb` uses `mongodb/mongodb-atlas-local:8` (replica set + vector search). After the container is recreated, "not primary"/"not a member" errors mean the replica set lost itself — remove the `mongo-data` and `mongo-config` volumes and restart
- `RAG_dev_login=true` enables a passwordless dev sign-in
- Visitor uploads without a Cloudflare R2 bucket are stored in the temp folder of the instance that received them — in split admin/chat deployments the team can only download files from a bucket
- Compose requires `RAG_mongodb_uri=…?directConnection=true` against the atlas-local container
- Two GH workflows: `docker.yml` (check + build/push admin+chat images to ghcr, Dokploy hook) and `landing.yml` (check + build + `wrangler deploy`). Both skip pushes that only change `*.md`, `.agents/**` or `.github/**` (`paths-ignore`); use "Run workflow" (`workflow_dispatch`) to deploy after a workflow-only change
- The Dokploy redeploy step in `docker.yml` runs only when the `DOKPLOY_URL` and `DOKPLOY_API_KEY` Actions secrets are set, and then also needs the `DOKPLOY_ADMIN_APP_ID` and `DOKPLOY_CHAT_APP_ID` Actions secrets (all four are secrets, not variables)
- `unimport` is pinned to 7.0.3 in `overrides`: 7.2.2 silently leaves out some server auto-imports, which only fails at runtime (`x is not defined`), not in the build, typecheck or tests. Before removing the pin, open a conversation in the admin app and upload a file in the chat with a production build
- `typescript` is an alias of `typescript-native-bridge` (TypeScript 7 checker behind the TypeScript 6 API, which `vue-tsc` needs), so it reports version 6.0.3. The exact pin is not moved by `make update`; replace it with `typescript` 7.1+ and `@vue/content-mapper` (instead of `vue-tsc`) once both are stable

## Pointers

- `README.md` — architecture table, vector-search modes, full env reference · `REVIEW.md` — PR review-bot instructions
