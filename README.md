# RAGPulse

Self-hosted, single-tenant AI support chat for your projects. Index your docs (FAQ, git repositories, web pages), embed a fast
chat on your sites, escalate what the AI can't answer to your support email — and plug your own bots and agents in via **MCP**
so they can act on escalated questions.

- **Stack:** TypeScript · Nuxt 4 · Bun · MongoDB (documents + vectors) · OpenRouter, Anthropic, OpenAI, Gemini, Mistral, xAI, OpenCode or any OpenAI-compatible provider (chat + embeddings)
- **Admin:** Google / Microsoft social login, Admin and Assistant roles with per-project permissions
- **Chat:** JS embed (floating launcher) or iframe, light/dark themes with 3 custom colours, domain allowlist
- **MCP:** Streamable HTTP endpoint at `/mcp`, authenticated with personal API tokens

## Architecture

RAGPulse runs as two independent servers sharing the same MongoDB, built from this codebase:

| App     | Image                               | Serves                                                                         |
| ------- | ----------------------------------- | ------------------------------------------------------------------------------ |
| Admin   | `ghcr.io/ramadasnet/ragpulse-admin` | Dashboard (`/admin`), login, admin API, MCP (`/mcp`), source sync scheduler    |
| Chat    | `ghcr.io/ramadasnet/ragpulse-chat`  | Visitor chat page (`/chat/:projectId`), chat API (`/api/chat/**`), `/embed.js` |
| Landing | static files                        | Landing page at `/`, no server, for Cloudflare Pages/Workers                   |

The build target is selected with `RAGPULSE_APP=admin|chat|landing` (`bun run build:admin` / `bun run build:chat` /
`bun run build:landing`, or `docker build --target admin|chat`). Without it (e.g. `bun run dev`) all apps are served
by one server (the landing page is then at `/landing`). Project changes reach the chat instance within 30 seconds
(public project cache TTL).

Public builds use an app root without dashboard notifications or confirmation dialogs. Chat loads only shared reset,
typography and motion defaults plus its own component styles; landing adds the design tokens and presentation it uses.
Dashboard controls, tables and other admin-only styles are loaded only by the admin and combined development builds.

## Why MongoDB?

MongoDB stores both the application data and the embeddings, and queries them with native `$vectorSearch`
(Atlas Vector Search). It runs on:

| Deployment                                                                 | Vector search                                                                |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| MongoDB Atlas (any tier, incl. free)                                       | Native `$vectorSearch`                                                       |
| `mongodb/mongodb-atlas-local` Docker image (included `docker-compose.yml`) | Native `$vectorSearch`                                                       |
| MongoDB Community 8.2+ with `mongot`                                       | Native `$vectorSearch`                                                       |
| Plain `mongod`                                                             | Automatic in-app cosine similarity fallback (fine for small knowledge bases) |

RAGPulse creates the vector index automatically on startup and tells you the active mode on **System**.
(Postgres + pgvector would be an equally valid choice; MongoDB was chosen for the flexible document model and preference.)

## Quick start

> **Setting up RAGPulse on your own server?** Follow [SETUP.md](SETUP.md): a step-by-step guide covering Docker, MongoDB and vector search
> options, configuration (environment variables, settings files or Infisical), single-host or split admin / chat deployments, admin users
> and testing your first project. It also ends with a ready-made prompt for AI agents.

To try it locally from a clone of this repository:

```bash
cp .env.example .env        # fill in OpenRouter key, OAuth credentials, admin emails, SMTP
docker compose up -d        # MongoDB (atlas-local), admin on http://localhost:3000, chat on http://localhost:3001
```

The bundled MongoDB port is exposed only on localhost; the application containers connect to it over Docker's private network.

### Local development

```bash
bun install                       # or: make install
docker compose up -d mongodb      # or: make db, or point RAG_mongodb_uri to Atlas
bun run dev                       # or: make dev, all apps on one origin at http://localhost:3000
bun run dev:admin                 # or: make dev-admin, admin instance on http://localhost:3030
bun run dev:chat                  # or: make dev-chat, chat instance on http://localhost:3031
bun run dev:landing               # or: make dev-landing, landing page on http://localhost:3032
make check                        # typecheck and tests
```

`bun run dev` serves everything from one server (the landing page at `/landing`). The `dev:admin` / `dev:chat` / `dev:landing`
scripts mirror the production split as separate instances that can run at the same time (each with its own `.nuxt` build
directory); they point the public admin and chat URLs at `http://localhost:3030` / `:3031` automatically, so embed snippets,
the appearance preview and origin checks work across them.

Set `RAG_dev_login=true` to use `/auth/dev?email=you@example.com` in development without OAuth — `http://localhost:3000/auth/dev?...`
for `bun run dev`, `http://localhost:3030/auth/dev?...` for `bun run dev:admin` (the email must be listed in
`RAG_admin_emails` or already invited). This shortcut does not exist in production builds.

### Production build

```bash
bun run build:admin && bun run start   # admin (or: make build-admin start)
bun run build:chat && bun run start    # chat (or: make build-chat start)
bun run build:landing                  # landing: static HTML + assets in .output/public
```

The landing page is a fully static site: deploy `.output/public` to Cloudflare Pages or Workers static assets,
no server needed (Pages: build command `bun run build:landing`, output directory `.output/public`). Set
`RAG_public_chatUrl` and `RAG_public_chatProject` at build time so the live chat embedded on the page points at the chat instance.

`make docker-build` builds both Docker images, `make up` / `make down` start and stop the Docker Compose stack.

`git` must be installed on the admin server to index git repositories (the admin Docker image includes it).

### Auto-deploy to Dokploy

On every push to `master`, the `Docker images` GitHub workflow builds and pushes both images to GHCR and can then trigger a
redeploy in [Dokploy](https://dokploy.com). Add these under Settings → Secrets and variables → Actions → Secrets:

| Secret                 | Description                                                                       |
| ---------------------- | --------------------------------------------------------------------------------- |
| `DOKPLOY_URL`          | Base URL of your Dokploy instance, without a trailing slash                       |
| `DOKPLOY_API_KEY`      | Dokploy API key (Settings → Profile → API/CLI)                                    |
| `DOKPLOY_ADMIN_APP_ID` | Dokploy `applicationId` of the admin app (the last segment of its URL in Dokploy) |
| `DOKPLOY_CHAT_APP_ID`  | Dokploy `applicationId` of the chat app (the last segment of its URL in Dokploy)  |

The redeploy step is skipped unless both `DOKPLOY_URL` and `DOKPLOY_API_KEY` are set; once they are, a missing app ID fails the job.

## Configuration

For a guided walkthrough of choosing and applying these settings on a new server, see [SETUP.md](SETUP.md#5-configure-ragpulse).

Settings are loaded with [SetMeUp](https://github.com/igoramadas/setmeup) once at startup: the production defaults in [`settings.json`](settings.json), then `settings.<APP_ENV or NODE_ENV>.json` ([`settings.development.json`](settings.development.json) when neither is set, which points at the local MongoDB), then [Infisical](#secrets-from-infisical), then `RAG_` environment variables, with one underscore per level of `settings.json` (`smtp.pass` = `RAG_smtp_pass`), see [`.env.example`](.env.example). Empty `RAG_` variables are ignored, so a setting described below as "empty" (e.g. to disable a model) is cleared with an empty value in Infisical or `settings.json`. Both apps take the same configuration. The important ones:

| Variable                                                                         | Description                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RAG_public_adminUrl`                                                            | Public URL of the admin app (OAuth redirects, MCP endpoint, links in support emails)                                                                                                                                                                                                                                                                                                                                         |
| `RAG_public_chatUrl`                                                             | Public URL of the chat app (embed snippets, chat links, appearance preview)                                                                                                                                                                                                                                                                                                                                                  |
| `RAG_appSecret`                                                                  | 32+ chars secret for the admin session cookie, visitor IP hashing and the resume links in admin reply emails (use the same value for the admin and chat apps; without it those emails link to the chat without resuming the conversation). Required: when upgrading from `NUXT_SESSION_PASSWORD`/`NUXT_APP_SECRET`, set it as `RAG_appSecret`; without it a warning is logged and visitor IPs are hashed with a public value |
| `RAG_admin_emails`                                                               | Emails auto-provisioned as admins on first login. Everyone else must be invited from **Users**                                                                                                                                                                                                                                                                                                                               |
| `RAG_mongodb_uri`                                                                | MongoDB connection string                                                                                                                                                                                                                                                                                                                                                                                                    |
| `RAG_<provider>_apiKey`                                                          | Enables a provider: `openrouter`, `anthropic`, `gemini`, `mistral`, `openai`, `opencode`, `opencodeGo`, `xai`. Change keys on **Global Settings** instead                                                                                                                                                                                                                                                                    |
| `RAG_ai_provider_default` / `RAG_ai_provider_baseUrl` / `RAG_ai_provider_apiKey` | Custom OpenAI-compatible endpoint, enabled by its base URL. `RAG_ai_provider_default` makes unprefixed model ids belong to it instead of OpenRouter                                                                                                                                                                                                                                                                          |
| `RAG_embedding_model` / `RAG_embedding_dimensions`                               | Default embedding model (default `openai/text-embedding-3-small`, 1536). Change it on **Global Settings** instead (see below)                                                                                                                                                                                                                                                                                                |
| `RAG_vision_model` / `RAG_vision_maxPerSync`                                     | Vision model for images and scanned PDFs (default `openrouter/free`; an empty `RAG_` value is ignored, so disable it with an empty value in Infisical or `settings.json`), max new files per sync (100)                                                                                                                                                                                                                      |
| `RAG_chat_defaultModel`                                                          | Default chat model of projects without a model of their own (default `openrouter/free`). Change it on **Global Settings** instead (see below)                                                                                                                                                                                                                                                                                |
| `RAG_chat_fallbackModel`                                                         | Chat model retried once when a request to the project's model fails (empty = none). Change it on **Global Settings** instead (see below)                                                                                                                                                                                                                                                                                     |
| `RAG_ai_decisionModel`                                                           | Small, cheap model for yes / no decisions such as tagging user-specific questions (default `openai/gpt-6-luna`, empty = the project's model). Change it on **Global Settings** instead                                                                                                                                                                                                                                       |
| `RAG_ai_autoTranslate` / `RAG_ai_defaultLanguage`                                | Enable AI auto-translation globally (default `false`; projects can override) and expected default language code of users and admins (default `en`). Change on **Global Settings** instead                                                                                                                                                                                                                                    |
| `RAG_ai_translationModel`                                                        | Model for AI auto-translation of chat messages (empty = the project's model). Change it on **Global Settings** instead                                                                                                                                                                                                                                                                                                       |
| `RAG_ai_usageRetentionDays`                                                      | Days the usage record of each AI request (chat, embeddings, translations, retries, failures) is kept; **System → Usage by model** covers this window (default 180, `0` keeps them forever)                                                                                                                                                                                                                                   |
| `RAG_codeSummary_model` / `RAG_codeSummary_maxPerSync`                           | Default model for source code summaries (`openrouter/free`, empty disables), max new files per sync (500)                                                                                                                                                                                                                                                                                                                    |
| `RAG_crawler_userAgent` / `RAG_crawler_requestIntervalMs`                        | Default website crawler User-Agent (empty = `RAGPulseBot/1.0 (+chat URL)`) and delay between requests to one site (500)                                                                                                                                                                                                                                                                                                      |
| `RAG_oauth_google_*`, `RAG_oauth_microsoft_*`                                    | Social login. Redirect URIs: `/auth/google`, `/auth/microsoft`                                                                                                                                                                                                                                                                                                                                                               |
| `RAG_googleDrive_serviceAccountKey`                                              | Service account JSON key (single-line or base64) for Google Drive sources; folders are shared with its client_email                                                                                                                                                                                                                                                                                                          |
| `RAG_smtp_pass` / `RAG_smtp_from`                                                | Outgoing email for escalations, replies and invites: Cloudflare API token and sender address (`info@ragpulse.dev`, see below)                                                                                                                                                                                                                                                                                                |
| `RAG_chat_sessionRetentionDays`                                                  | Days without activity after which chat sessions, their messages and questions are deleted (default 180, `0` keeps them forever)                                                                                                                                                                                                                                                                                              |
| `RAG_sync_historyDays`                                                           | Days sync runs are kept in each source's history (default 30, max 365). Change it on **Global Settings** instead (see below)                                                                                                                                                                                                                                                                                                 |
| `RAG_chat_answerEmailDelayMinutes`                                               | Minutes before an answer is emailed to a visitor who isn't in the chat (default 10, max 1440). Change it on **Global Settings** instead                                                                                                                                                                                                                                                                                      |
| `RAG_chat_humanTakeoverWaitMinutes`                                              | Minutes an escalated chat waits for a human to take over before telling the visitor the answer comes by email (default 5, max 1440). Change it on **Global Settings** instead                                                                                                                                                                                                                                                |
| `RAG_uploads_dir`                                                                | Base folder for visitor uploads; a subfolder per database is used (default: the system temp directory). Only used while no Cloudflare R2 bucket is configured on **Global Settings**                                                                                                                                                                                                                                         |
| `RAG_uploads_checkModel`                                                         | Model that checks uploads for instructions to an AI, ideally one that reads images (default `openai/gpt-6-luna`, empty = the decision model). Change it on **Global Settings** instead (see below)                                                                                                                                                                                                                           |
| `RAG_uploads_r2_endpoint` / `RAG_uploads_r2_bucket`                              | Cloudflare R2 bucket for visitor uploads: the S3 API endpoint of the account and the bucket name. Change them on **Global Settings** instead (see below)                                                                                                                                                                                                                                                                     |
| `RAG_uploads_r2_accessKeyId` / `RAG_uploads_r2_secretAccessKey`                  | R2 API token of the uploads bucket. Change it on **Global Settings** instead (see below)                                                                                                                                                                                                                                                                                                                                     |
| `RAG_log_level`                                                                  | Minimum log level: `debug`, `info`, `warn` or `error` (default `info`)                                                                                                                                                                                                                                                                                                                                                       |
| `RAG_log_json`                                                                   | One JSON line per log entry for log collectors (default enabled in production, disabled in development)                                                                                                                                                                                                                                                                                                                      |
| `RAG_network_allowPrivateUrls`                                                   | Allow source, branding, AI-provider and webhook URLs at private/internal addresses (intranet installs, local inference). Keep unset otherwise                                                                                                                                                                                                                                                                                |

### Global Settings page

Admins can change these workspace-wide settings on **Global Settings**; saved values override the environment defaults above:

- **AI providers**: Anthropic, Google Gemini, Mistral, OpenAI, OpenCode Go, OpenCode Zen, OpenRouter, xAI and a custom
  OpenAI-compatible endpoint (base URL like `http://localhost:11434/v1` and an optional API key). Pick a provider in the
  dropdown, enter its key and **Test and save**: a key is only saved once the provider accepts it, keys from the environment
  are tested when the page opens, and the other settings can only be saved while every enabled provider passed its test.
  Providers with a key are enabled (the custom one with a base URL). Several can be enabled at once: the model pickers list
  the models of all of them, and model ids carry their provider as a prefix (`openai:gpt-5-mini`, `openrouter:z-ai/glm-4.6`). Ids without a prefix, saved
  before multiple providers were supported, belong to OpenRouter (or to the custom provider when `RAG_ai_provider_default` or
  the former custom provider toggle was on).
- **Global system instructions**: base rules added to the chat answers of **all projects**, with precedence over each project's
  own instructions. The default forbids sharing credentials, private keys, environment variables, secrets and personal
  information, and guards against prompt injection. Leave empty to disable.
- **Embedding model** and optional **dimensions** (any embedding model of the enabled providers). The model is tested before it is applied.
  Vectors of different models can't be compared, so changing it re-indexes the knowledge of **all projects**: the scheduler
  re-embeds the stored chunks in the background (no re-fetching), the vector index is updated automatically, and progress is
  shown on **Global Settings** and **System**. Until it finishes, answers only use the knowledge that has already been re-indexed.
- **Decision model**: a small, cheap model (default `openai/gpt-6-luna`) for quick yes / no decisions, like tagging escalated
  questions as **User specific**. Empty uses the project's model, which also decides when the decision model fails.
- **Source code summaries**: the model that summarizes git repository code (or off).
- **Website crawler**: the User-Agent and the minimum delay between two requests to the same site.
- **Cleanup**: after how many days without messages conversations are closed (default 7, `0` = never; the visitor then gets a new
  chat), how many days each source's sync runs (files, total size and duration per run) are kept, and how many days escalated
  questions are kept (default 365, `0` = forever); older entries are deleted automatically. FAQ entries created from answered
  questions or learned from conversations are never deleted by this cleanup.
- **Escalation & emails**: how many minutes an escalated chat waits for a team member to take over before telling the
  visitor the answer comes by email (default 5, `0` = right away), and how many minutes to wait before emailing an answer
  or a batch of admin replies to a visitor who isn't looking at the chat (default 10; admin replies still wait at least
  40 seconds to check presence and batch messages). The **Admin reply email cooldown** defaults to 6 hours per conversation.

### Email

Outgoing email uses [Cloudflare Email Service](https://developers.cloudflare.com/email-service/api/send-emails/smtp/) by default
(`smtp.mx.cloudflare.net`, port 465 with implicit TLS, user `api_token`). Set `RAG_smtp_pass` (or the `CLOUDFLARE_API_TOKEN` environment
variable, used only while host, port, TLS and user are the defaults) to a Cloudflare API token with the **Email Sending: Edit** permission. The sender `RAG_smtp_from` defaults to `info@ragpulse.dev`; set it to an address on your own domain
onboarded for Email Sending, e.g. `RAGPulse <support@example.com>`. To use another server, override `RAG_smtp_host`, `RAG_smtp_port` and `RAG_smtp_user`
(port 465 uses implicit TLS, other ports STARTTLS; `RAG_smtp_secure=true|false` overrides it). Empty values use the defaults.
Without a sender, or without a password on Cloudflare, email is disabled and **System** shows a warning.

### Secrets from Infisical

Instead of putting every secret in `.env`, both apps can load them from Infisical when they start. Create a machine identity
with Universal Auth and read access to the project environment, then set only `RAG_infisical_clientId`,
`RAG_infisical_clientSecret` and `RAG_infisical_projectId` (plus `RAG_infisical_environment` if it is not
`prod`) in the environment. Store the settings in Infisical named like the environment variables without the `RAG_` prefix (`appSecret`, `mongodb_uri`, `smtp_pass`, ...), and `CLOUDFLARE_API_TOKEN` if email uses it; other secrets are ignored, including `RAG_` prefixed ones.

| Variable                     | Description                                                                              | Default when unset                            |
| ---------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------- |
| `RAG_infisical_clientId`     | Infisical Universal Auth client ID; when set, startup loads the settings from Infisical. | Unset; Infisical is not used                  |
| `RAG_infisical_clientSecret` | Infisical Universal Auth client secret.                                                  | Unset; required with `RAG_infisical_clientId` |
| `RAG_infisical_projectId`    | Infisical project ID.                                                                    | Unset; required with `RAG_infisical_clientId` |
| `RAG_infisical_environment`  | Infisical environment slug.                                                              | `prod`                                        |
| `RAG_infisical_secretPath`   | Infisical folder path that holds the secrets.                                            | `/`                                           |
| `RAG_infisical_siteUrl`      | Infisical instance URL, for the EU cloud or a self-hosted instance.                      | `https://app.infisical.com`                   |

`bun run dev`, `bun run start`, `bun run build:landing` and the Docker images preload `server/preload.ts` before the runtime
config is read, so the landing build also loads Infisical when `RAG_infisical_clientId` is set (for its `public` settings). The admin
and chat builds, typechecks and tests do not contact Infisical. `RAG_` variables with a non-empty value in the
environment (`.env`, `docker-compose.yml`) win over Infisical; remove placeholders such as the example
`RAG_appSecret` from `.env`. If Infisical cannot be reached, the process exits on startup (and the container restart policy
tries again). Secrets are never written to disk or baked into the images; rotate a secret in Infisical and restart to apply it.

## Concepts

### Projects

Each project is a website/app/service with its own title, website, system instructions, chat model, chat theme,
knowledge, rate limit (max visitor messages per session before redirecting to support), support email and allowed domains.

When a project is created, its website's home page and stylesheets are analyzed in the background (theme-color, brand
custom properties, buttons, links, page background) and the chat theme preset with the closest colours is selected,
in light or dark mode like the website. It can be changed any time under **Appearance**. The website's favicon becomes
the project icon, falling back to a two-letter mark when none is found; it can be changed under **Settings**. The chat shows
the icon as the assistant's avatar, or a different agent icon when one is set under **Appearance**.

### Knowledge

- **FAQ** — question/answer pairs, indexed instantly.
- **Website** — a new project adds its website as a crawled URL source (up to 25 pages) automatically, unless unchecked.
- **Git repositories** — shallow-cloned; documentation files (`*.md`, `*.mdx`, `*.txt`, `*.rst`, `*.adoc`, `README*`, `*.pdf`, `docs/**`)
  and source code (common programming languages plus manifests such as `package.json`, `Dockerfile`, compose files; tests and
  generated files are skipped) by default, customizable include/exclude globs, optional access token for private repos.
  Each code file is summarized by `RAG_codeSummary_model` with the repository (README, file tree) as context, and an
  **"How the application works"** document is written from all summaries, so the assistant can answer technical questions.
  Summaries are cached; at most `RAG_codeSummary_maxPerSync` new files are summarized per sync and the rest follow within an hour.
  The overview is written again only when at least 10% of its inputs (file summaries, README) changed since it was written.
  Before cloning, the branch's latest commit is checked with `git ls-remote`: when neither the commit nor the source settings
  (index detail, include/exclude patterns, models) changed since the last complete sync, the repository isn't cloned at all.
  Turn **Index source code** off on a source to index documentation only.
- **URLs** — fetched, main content extracted (Readability) and converted to Markdown; optional crawling of linked pages under
  the same path. Requests to a site are spaced (500 ms by default, or the robots.txt `Crawl-delay` if longer); `429 Too Many
Requests` responses slow the site down and are retried after `Retry-After`. A crawl that stays rate limited stops early and
  keeps the previously indexed pages until the next attempt (within an hour).
- **Google Drive folders** — indexed recursively (subfolders and shared drives): Google Docs, Slides and Sheets are exported
  and converted to Markdown, Office files, PDFs, images and text/markdown/csv files are indexed as well. Shortcuts to files
  are followed, shortcuts to folders are skipped. Files are compared by Drive version and only re-downloaded when they changed.
  Setup: create a service account in Google Cloud, enable the Google Drive API, share each folder with its `client_email` as
  **Viewer**, and set `RAG_googleDrive_serviceAccountKey` to the JSON key (a different key can be pasted per source).
- **PDFs, images and Office files** (PNG, JPEG, WebP, GIF, Word, PowerPoint, Excel, up to 20 MB) from repositories, URLs and
  Drive — the text of PDFs is extracted locally and Word/PowerPoint/Excel files are converted to Markdown locally.
  Images and scanned PDFs are transcribed by the configured vision model (`RAG_vision_model`); tiny images such as icons are
  skipped and results are cached, so unchanged files are never sent twice.

Everything is converted to Markdown, split into heading-aware chunks, embedded through the configured AI provider and stored in MongoDB.
Unchanged documents and chunks are never re-embedded. Sources refresh automatically: every 7 days by default, configurable per
project and per source (every 2, 4, 12 or 24 hours, every 2, 3, 7 or 14 days, or **Manual only** — synced only when you click
Sync). Sources are edited on their own page; the type of a source (website, git, Drive) can't be changed once it's added. Each source keeps a history of its sync runs (files, total size and duration per run,
for `RAG_sync_historyDays` days), opened from the history button in the source list.

#### Index detail

Each project picks how much of its sources is indexed (**Settings → Knowledge → Index detail**). Every chunk stores an
embedding (~20 KB in MongoDB at 1536 dimensions, far more than its text), so the presets mostly differ in how many chunks
they produce. Changing the preset re-indexes all sources of the project.

| Preset                 | What is indexed                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Chunks                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| **Compact**            | Headings and lists only: emphasis, links, images, quotes and HTML are removed, tables become lists, code blocks are cut after 100 lines. Repeated blocks are removed within a document and across the documents of a source (site footers, PDF letterheads). Code files keep only a short summary (no source code, or the source without comments when no summary is available), trivial files are skipped. Vision transcribes only key text and skips more small images. | ~2400 chars, no overlap  |
| **Balanced** (default) | Clean Markdown, code summaries followed by the source code with its comments stripped (the summaries are still written from the full source). Only exact repeats are removed, always keeping one copy: repeated paragraphs within a document, identical blocks of 200+ characters across the documents of a source, and identical long lines on nearly every page of a PDF (letterheads, footers).                                                                        | ~1800 chars, 200 overlap |
| **Detailed**           | All Markdown styles (images with alt text, strikethrough, keys, task and definition lists, captions, embedded videos as links). In-depth code summaries with references, intricacies and source comments, source code with its comments, richer application overview and vision transcriptions.                                                                                                                                                                           | ~1400 chars, 300 overlap |

Projects without a preset use **Balanced**. Code summaries and vision results are cached per preset.

### Conversations & escalation

When a conversation starts, RAGPulse records the visitor's approximate country as an ISO 3166-1 alpha-2 code.
It uses Cloudflare's `CF-IPCountry` header when available and falls back to a local lookup of the detected public IP address
(including `X-Forwarded-For` from a reverse proxy). The lookup doesn't send visitor IPs to a third party. If the country
can't be determined, it is left unset. The country appears in the admin conversation details and as `visitorCountry` in
the admin API and MCP session responses.

Only allow trusted proxies to supply these headers: prevent direct access to the app behind Cloudflare and have other
reverse proxies strip client-supplied `CF-IPCountry` and set `X-Forwarded-For` themselves.
The fallback includes GeoLite2 Data created by [MaxMind](https://www.maxmind.com/), shipped with `geoip-country`.

Visitors just start chatting, no sign-up. Answers are generated from the retrieved knowledge only. When the
model can't answer confidently, the visitor asks to talk to a human (in any language), or a visitor hits the rate limit, the
question becomes an **escalated question**: the visitor is asked for their name and email so the team can get back to them,
the question is emailed to the project's support email and shows up in the admin inbox and over MCP. Projects can also get the
event pushed to an HTTP endpoint: **Settings → Escalation webhook** POSTs the escalation as JSON, with an editable `{{placeholder}}` body template (project, chat URL, visitor,
question and up to 500 conversation messages) and optional headers. With a webhook URL set, **Do not send emails** turns off new escalation emails to support (off by default). Replies (from the admin UI or an agent via MCP) are posted
into the visitor's chat and added to the project FAQ (once per question, with a link from the answered question to view or
delete the entry). Answers that were not added while replying (e.g. sent by an agent) can be added later with **Add to FAQ** on the answered
question, and the **Added to FAQ** tab lists the questions that have an entry. On escalation the decision model (**Global Settings**) also decides whether the question only concerns that visitor (their account, order or
data): those are tagged **User specific** in the inbox and over MCP, and their answers are not added to the FAQ. Visitors who left an email only get it by email when they don't see it in the chat: the chat reports when it's
open and visible (the embed widget also tells it when it's closed). Visitors in the chat are never emailed; otherwise the email
waits for the **Answer emails** delay on **Global Settings** and is cancelled if the visitor opens the chat meanwhile.

Admin replies from the conversation page can also be emailed to visitors who left an email, even without an escalation.
Unread replies are batched, with at most one chat reply email per conversation during the configured cooldown.
Reply emails link back to the conversation. To send visitors to your site instead of the standalone RAGPulse chat page, set
**Settings → Chat URL** to a trusted page that loads this project's chat widget. Only workspace administrators can change this URL:
the destination page can read the link's conversation credential. The widget opens the linked conversation automatically.

Answers list their sources in two groups, **documents** and **source code**: an icon for each group sits at the bottom right of
the answer and shows its links on hover (or tap on mobile). **Settings → AI → Show source code references** hides the source
code group; the assistant can still link to code in the answer itself when the visitor asks about it.

With auto-translation on, conversations in another language than the project's default show the messages of the visitor, the assistant,
the team and MCP agents translated to the default language in the admin UI, with the original one click away. Replies written in the
default language reach the visitor in theirs.

When a team member replies to a visitor from the conversation page while a question is open, the conversation is flagged as
**handled by a human**: the assistant stops answering (and the message limit no longer applies) so the two can chat back and
forth. Opening the question in the inbox then pre-fills **Your answer** with a summary of what was answered in the chat;
**Set answer** records it (and adds it to the FAQ) without posting it to the chat again. Once no question of the
conversation is open (answered, dismissed, or the conversation is finished), the assistant takes over again.

When a conversation is done, an admin or agent flags it as **finished** (conversation page, or `finish_session` over MCP). If it had
human replies, the service summarizes it into a new FAQ entry so the assistant learns the answer — self-learning knowledge. Personal
and sensitive data is stripped from the entry (visitor name and email, other email addresses, phone/card/order numbers, tokens).
Re-finishing a conversation updates its learned entry instead of duplicating it, and any new message reopens the conversation.
When the visitor starts a new conversation (the reset button in the chat header), the previous one is flagged as **ended**, as are
conversations without messages for **Global Settings → Cleanup → Close inactive conversations** days (default 7, `0` = never). A visitor
returning to an ended conversation gets a new chat from scratch, and the team can no longer post into it from the conversation page or over MCP (`send_session_message`), and answering one of its
questions only records the answer (FAQ, email) without posting it to the chat. Ended conversations can still be finished.
Each answered question has at most one FAQ entry: learning skips everything up to the conversation's last answered question, and
answering a question of an already finished conversation reuses the entry learned from it.
Conversations without activity for 180 days (`RAG_chat_sessionRetentionDays`) are deleted automatically by the scheduler.

### Chat file uploads

Visitors can attach files to their messages once **Global Settings → Chat file uploads** allows it. The **Allowed file types**
preset picks what can be uploaded: images, images and documents, everything, a custom list of extensions, or none. Extensions of
programs, scripts and other files that can run code are never accepted, not even by "everything" or a custom list. Every file is
checked before it is stored: its real type is sniffed from its content, executables, active content (macros, PDF JavaScript,
scripts hidden in images), dangerous archives, the EICAR test-file signature, deceptive file names and instructions hidden in the text are
rejected or block the conversation's uploads entirely, and text read from the file is additionally screened by an AI guard
before the assistant may see it. The **Upload check model** does that: images are checked directly while the vision model
transcribes them, and when the model can't see images the transcription is checked afterwards instead. File contents are shown to the assistant as untrusted data, delimited by a random marker.

Files are limited to a configurable size each (default 5 MB), and a conversation keeps at most 30 files: further uploads are
refused. The assistant reads up to a configurable number of files per conversation (default 3); further files are kept for the
team and the chat is escalated. Files are stored in the Cloudflare R2 bucket when one is configured, otherwise in the temp
folder of the server that received them (a per-database subfolder of `RAG_uploads_dir`, or of the system temp directory).
The temp folder is local to each instance: in split admin/chat deployments the team can only download files from a bucket, so configure one there.
Uploaded files are deleted when the conversation ends, after a number of days, or never (**Delete uploaded files**), and always
when the conversation is deleted. Files a browser can show (images, PDFs, text, audio and video) open in a preview, for visitors in
the chat and for the team on the conversation page; the team downloads the others. Discarded files keep their name but can no
longer be opened.

### Admin Dashboard

The Admin section opens on **Dashboard** (`/admin`). It shows open escalations, recent conversations and knowledge syncs
across projects, with totals for new conversations and failed syncs over the last seven days. Activity links open the
relevant question, conversation or source sync history. Assistants see only activity they have permission to access.
Select the **RAGPulse** logo to return to Dashboard or **Projects** in the sidebar to open the project directory.

### Notifications

The admin dashboard is installable as an app (PWA). **Notifications** turns on Web Push for the current device, with separate
switches for new conversations, escalated questions (priority: they stay on screen until dismissed) and finished knowledge syncs.
Each device has its own settings, notifications only cover projects where the user has the matching permission, and tapping one
opens its conversation, question or source. Signing out turns them off on that device. On iPhone and iPad, notifications need
the app added to the Home Screen (iOS 16.4+). The Web Push (VAPID) keys are generated on first use and stored in MongoDB, so no
configuration is needed, but browsers only allow push on HTTPS (or localhost).

### Roles

- **Admin** — full access, manages projects, users and system.
- **Assistant** — access to assigned projects only, with per-project permissions: analytics, conversations, escalated questions,
  knowledge, settings.

## Embedding the chat

From **Project → Install**:

```html
<!-- Floating launcher -->
<script src="https://chat.ragpulse.example.com/embed.js" data-project="PROJECT_ID" async></script>

<!-- Inline iframe -->
<iframe src="https://chat.ragpulse.example.com/chat/PROJECT_ID" style="width:100%;height:600px;border:0"></iframe>
```

The chat can only be framed by the project's website domain and the domains in its allowlist (`Content-Security-Policy:
frame-ancestors`, plus the admin app for the appearance preview), public endpoints validate origins, and visitors are rate limited per IP.

## MCP

Create a token in **MCP & API**, then point any MCP client at `https://admin.ragpulse.example.com/mcp`:

```json
{
    "mcpServers": {
        "ragpulse": {
            "type": "http",
            "url": "https://admin.ragpulse.example.com/mcp",
            "headers": {"Authorization": "Bearer rp_..."}
        }
    }
}
```

Tools include `list_projects`, `get_project`, `get_project_stats`, `list_sessions`, `get_session`, `send_session_message`,
`finish_session`, `list_unanswered_questions`, `reply_to_question`, `dismiss_question`, `search_knowledge`, `get_document`,
`list_faqs`, `add_faq`, `update_faq`, `delete_faq`, `list_sources` and `trigger_sync`. Tokens act with the permissions of the user
who created them and can optionally be scoped to specific projects, permissions and an expiration period.
