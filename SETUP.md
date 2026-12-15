# Setting up RAGPulse

This guide takes you from an empty server to a working, self-hosted RAGPulse: the admin dashboard where your team manages projects, and the
chat that visitors talk to on your websites. Each step says what to do and how to check that it worked.

If you would rather have an AI coding agent do the work, jump to [Prompt for AI agents](#prompt-for-ai-agents) at the end.
For the full list of settings and environment variables, see the [Configuration section of README.md](README.md#configuration).

**Contents**

1. [Before you start](#1-before-you-start)
2. [Install Docker](#2-install-docker)
3. [Set up MongoDB and choose your vector search](#3-set-up-mongodb-and-choose-your-vector-search)
4. [Gather credentials](#4-gather-credentials)
5. [Configure RAGPulse](#5-configure-ragpulse): environment variables, settings files or Infisical
6. [Deploy](#6-deploy): everything on one host, or admin and chat on separate hosts
7. [Allow admin users](#7-allow-admin-users)
8. [Create a project and test it](#8-create-a-project-and-test-it)
9. [Troubleshooting](#9-troubleshooting)
10. [Prompt for AI agents](#prompt-for-ai-agents)

## 1. Before you start

RAGPulse runs as two small servers built from the same codebase, both using the same MongoDB database:

| App       | What it serves                                                                      | Docker image                               |
| --------- | ----------------------------------------------------------------------------------- | ------------------------------------------ |
| **Admin** | Dashboard (`/admin`), sign-in, MCP endpoint (`/mcp`), background syncing of sources | `ghcr.io/ramadasnet/ragpulse-admin:latest` |
| **Chat**  | Visitor chat page (`/chat/<projectId>`), chat API, the `/embed.js` widget           | `ghcr.io/ramadasnet/ragpulse-chat:latest`  |

The images are public, built for `amd64` and `arm64`, and updated on every release.

You will need:

- **A Linux server** (or a Mac / Windows machine for testing) with at least 1 GB of RAM. Add 1 GB more if MongoDB runs on the same machine.
- **Two hostnames** pointing at your server(s), for example `portal.example.com` and `chat.example.com`. They can be on the same machine.
- **HTTPS** in front of both apps. The admin session cookie is only accepted over HTTPS (or on `localhost`), so sign-in won't work over plain
  HTTP on a real domain. Section 6 shows how to set up HTTPS with Caddy.
- **An AI provider API key.** The defaults use [OpenRouter](https://openrouter.ai/keys), which gives you chat and embedding models with a
  single key. Anthropic, OpenAI, Gemini, Mistral, xAI, OpenCode and any OpenAI-compatible endpoint (such as a local Ollama) work too.
- **A Google or Microsoft account** for the admins, plus an OAuth app on that provider (section 4).
- **Optional: an SMTP server** for escalation emails, replies to visitors and user invites. Without one, RAGPulse works but sends no email.

## 2. Install Docker

RAGPulse ships as Docker images and runs with Docker Compose.

- **Linux servers:** install Docker Engine for your distribution by following [Install Docker Engine](https://docs.docker.com/engine/install/),
  then [Linux post-installation steps](https://docs.docker.com/engine/install/linux-postinstall/) to run `docker` without `sudo` and start it
  on boot.
- **macOS / Windows (local testing):** install [Docker Desktop](https://docs.docker.com/desktop/).
- **Docker Compose:** included in Docker Desktop and in the Docker Engine packages above. If `docker compose` is missing, see
  [Install Docker Compose](https://docs.docker.com/compose/install/).

Check that both work:

```bash
docker --version           # Docker version 2x.x or newer
docker compose version     # Docker Compose version v2.x or newer
docker run --rm hello-world
```

## 3. Set up MongoDB and choose your vector search

MongoDB stores everything in RAGPulse: users, projects, conversations, and the embeddings (vectors) of your knowledge. Searching those
vectors is called **vector search**, and how well it scales depends on where MongoDB runs:

| Option                                            | Vector search                           | Good for                                                        |
| ------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------- |
| **A. MongoDB Atlas** (default, recommended)       | Native `$vectorSearch`                  | Production. No database server to maintain. Free tier available |
| **B. `mongodb/mongodb-atlas-local`** Docker image | Native `$vectorSearch`                  | Everything on one machine, fully offline                        |
| **C. MongoDB Community 8.2+ with `mongot`**       | Native `$vectorSearch`                  | Existing self-managed MongoDB clusters                          |
| **D. Plain `mongod`** (any recent version)        | In-app similarity, computed by RAGPulse | Small knowledge bases (a few thousand chunks)                   |

You don't configure the vector search mode yourself. On startup, RAGPulse tries to create its vector index and falls back to in-app
similarity if the database can't do vector search. The **System** page in the admin shows which mode is active.

### Option A: MongoDB Atlas (default)

1. Create an account and a cluster by following [Get started with Atlas](https://www.mongodb.com/docs/atlas/getting-started/). Any tier works,
   including the free one. Choose a region close to your server.
2. [Create a database user](https://www.mongodb.com/docs/atlas/security-add-mongodb-users/) with read and write access. Use a generated
   password without special characters, or URL-encode it.
3. [Add your server's public IP address to the IP access list](https://www.mongodb.com/docs/atlas/security/ip-access-list/). For split
   deployments, add the IPs of both the admin and the chat host.
4. [Copy the connection string](https://www.mongodb.com/docs/atlas/connect-to-database-deployment/) (**Connect → Drivers**). **Add the
   database name `ragpulse` after the host**, otherwise the data ends up in a database called `test`:

    ```
    mongodb+srv://ragpulse:<password>@cluster0.abcde.mongodb.net/ragpulse?retryWrites=true&w=majority
    ```

RAGPulse creates the vector search index itself. You don't need to create it in the Atlas UI.

### Option B: Atlas Local in Docker

The [`mongodb/mongodb-atlas-local`](https://hub.docker.com/r/mongodb/mongodb-atlas-local) image is a single-node MongoDB with vector search,
running in a container next to RAGPulse (see [Atlas CLI local deployments](https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-deploy-docker/)).
The compose files in section 6 include it as an option, so there is nothing to install separately. The connection string must include
`directConnection=true`:

```
mongodb://mongodb:27017/ragpulse?directConnection=true
```

### Option C: MongoDB Community with mongot

[Install MongoDB Community Edition](https://www.mongodb.com/docs/manual/administration/install-community/) 8.2 or newer and add the `mongot`
search process as described in
[Self-managed MongoDB Search and Vector Search](https://www.mongodb.com/docs/search/self-managed/current/connection/connect-to-search/). Use
your usual connection string with `/ragpulse` as the database.

### Option D: Plain MongoDB

Any [MongoDB installation](https://www.mongodb.com/docs/manual/installation/) works. RAGPulse logs
`Vector search unavailable, using in-app similarity fallback` on startup, and **System** shows **In-app similarity (fallback)**. You can switch
to A, B or C later. The vector index is created on the next start.

### Check the connection

If you have [`mongosh`](https://www.mongodb.com/docs/mongodb-shell/install/) installed, test the connection string from the server that will
run RAGPulse:

```bash
mongosh "mongodb+srv://ragpulse:<password>@cluster0.abcde.mongodb.net/ragpulse" --eval 'db.runCommand({ping: 1})'
# { ok: 1 }
```

## 4. Gather credentials

Collect these before you configure anything. You'll need them in section 5.

| What                  | How to get it                                                                                                                                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **App secret**        | Run `openssl rand -base64 32`. It seals the admin session cookie and hashes visitor IPs. Keep it stable: changing it signs everyone out.                                                                                                                                                                     |
| **MongoDB URI**       | From section 3.                                                                                                                                                                                                                                                                                              |
| **AI provider key**   | For example an [OpenRouter API key](https://openrouter.ai/keys). You can also add or change keys later on **Global Settings → AI Providers**.                                                                                                                                                                |
| **Admin emails**      | The email addresses of the first admins, comma separated. They must match the Google or Microsoft accounts they sign in with.                                                                                                                                                                                |
| **Google sign-in**    | In Google Cloud, [create an OAuth client ID](https://support.google.com/cloud/answer/6158849) of type **Web application** ([details](https://developers.google.com/identity/protocols/oauth2/web-server)). Authorized redirect URI: `https://portal.example.com/auth/google`. Copy the client ID and secret. |
| **Microsoft sign-in** | In Microsoft Entra ID, [register an application](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) with a **Web** redirect URI `https://portal.example.com/auth/microsoft`, then create a client secret. Use tenant `common` for any account, or your tenant ID.            |
| **SMTP** (optional)   | The default is [Cloudflare Email Service](https://developers.cloudflare.com/email-service/api/send-emails/smtp/): an API token with **Email Sending: Edit** and a sender address on a domain onboarded for Email Sending. Any other SMTP server works too.                                                   |

You need at least one sign-in provider. Configure both if your team uses both.

## 5. Configure RAGPulse

Both apps read the same settings once at startup, merging these layers. Later layers override earlier ones:

```
settings.json                      production defaults, shipped in the image, no credentials
  → settings.production.json       your own settings file (optional)
    → Infisical                    secrets loaded from Infisical (optional)
      → RAG_ environment variables .env or the container environment
```

Every setting has an environment variable named `RAG_` plus its path in [`settings.json`](settings.json), with one underscore per level:
`mongodb.uri` is `RAG_mongodb_uri`, `oauth.google.clientId` is `RAG_oauth_google_clientId`. Empty variables are ignored.

> **All available settings and environment variables** are described in the [Configuration section of README.md](README.md#configuration),
> including the [Global Settings page](README.md#global-settings-page), [email](README.md#email) and
> [Infisical](README.md#secrets-from-infisical). [`.env.example`](.env.example) lists the same variables with comments.

Pick **one** of the three approaches below. You can also mix them, for example non-secret values in a settings file and secrets in
Infisical.

### Option 1: Environment variables (simplest)

Create a folder for RAGPulse on the server and a `.env` file in it:

```bash
mkdir -p /opt/ragpulse && cd /opt/ragpulse
curl -fsSL https://raw.githubusercontent.com/ramadasnet/ragpulse/master/.env.example -o .env
chmod 600 .env
```

Edit `.env` and fill in at least:

```bash
RAG_public_adminUrl=https://portal.example.com
RAG_public_chatUrl=https://chat.example.com
RAG_appSecret=<output of openssl rand -base64 32>
RAG_admin_emails=you@example.com
RAG_mongodb_uri=mongodb+srv://ragpulse:<password>@cluster0.abcde.mongodb.net/ragpulse?retryWrites=true&w=majority

RAG_openrouter_apiKey=sk-or-...

RAG_oauth_google_clientId=...
RAG_oauth_google_clientSecret=...
RAG_oauth_google_redirectURL=https://portal.example.com/auth/google
# and/or
RAG_oauth_microsoft_clientId=...
RAG_oauth_microsoft_clientSecret=...
RAG_oauth_microsoft_tenant=common
RAG_oauth_microsoft_redirectURL=https://portal.example.com/auth/microsoft

# Optional email
RAG_smtp_pass=<Cloudflare API token or SMTP password>
RAG_smtp_from=Support <support@example.com>
```

Replace the placeholder `RAG_appSecret=change-me-...` value from the example with your own secret.

### Option 2: Settings file

Write a `settings.production.json` with only the values you want to change. It uses the same structure as
[`settings.json`](settings.json), and comments are allowed:

```jsonc
{
    "appSecret": "<output of openssl rand -base64 32>",
    "admin": {"emails": "you@example.com"},
    "mongodb": {"uri": "mongodb+srv://ragpulse:<password>@cluster0.abcde.mongodb.net/ragpulse?retryWrites=true&w=majority"},
    "openrouter": {"apiKey": "sk-or-..."},
    "oauth": {
        "google": {"clientId": "...", "clientSecret": "...", "redirectURL": "https://portal.example.com/auth/google"}
    },
    "smtp": {"pass": "...", "from": "Support <support@example.com>"},
    "public": {
        "adminUrl": "https://portal.example.com",
        "chatUrl": "https://chat.example.com"
    }
}
```

The Docker images run with `NODE_ENV=production` from `/app`, so mount the file as `/app/settings.production.json` (see the compose files
in section 6). Protect it like a password file (`chmod 600`) and **never commit it** to a repository.

### Option 3: Infisical

With [Infisical](https://infisical.com/docs/documentation/getting-started/introduction), the server only holds the credentials of an
Infisical machine identity, and every other secret stays in Infisical:

1. In Infisical, create a project and an environment (for example `prod`).
2. Create a [machine identity with Universal Auth](https://infisical.com/docs/documentation/platform/identities/universal-auth) that can read
   that environment, and note its client ID and client secret.
3. Add the settings as secrets, **named like the environment variables without the `RAG_` prefix**:

    | Infisical secret                                                                 | Value                               |
    | -------------------------------------------------------------------------------- | ----------------------------------- |
    | `appSecret`                                                                      | output of `openssl rand -base64 32` |
    | `admin_emails`                                                                   | `you@example.com`                   |
    | `mongodb_uri`                                                                    | your MongoDB URI                    |
    | `openrouter_apiKey`                                                              | your OpenRouter key                 |
    | `oauth_google_clientId`, `oauth_google_clientSecret`, `oauth_google_redirectURL` | Google OAuth app                    |
    | `smtp_pass`, `smtp_from` (or `CLOUDFLARE_API_TOKEN`)                             | email                               |
    | `public_adminUrl`, `public_chatUrl`                                              | your public URLs                    |

4. On the server, `.env` only needs the connection to Infisical:

    ```bash
    RAG_infisical_clientId=...
    RAG_infisical_clientSecret=...
    RAG_infisical_projectId=...
    RAG_infisical_environment=prod
    # RAG_infisical_secretPath=/
    # RAG_infisical_siteUrl=https://eu.infisical.com   # EU cloud or your self-hosted Infisical
    ```

Non-empty `RAG_` variables still win over Infisical, so keep `.env` free of other values. If Infisical can't be reached, the app exits on
startup and Docker restarts it. To rotate a secret, change it in Infisical and restart the containers.

## 6. Deploy

Choose a layout:

- **[Single host](#61-single-host):** admin, chat (and optionally MongoDB) on one machine. Easiest to run, and enough for most teams.
- **[Separate hosts](#62-admin-and-chat-on-separate-hosts):** admin and chat on different machines, for example to keep the dashboard on an
  internal network while the chat is public, or to scale them separately.

### 6.1 Single host

In `/opt/ragpulse`, next to `.env`, create `compose.yml`:

```yaml
services:
    admin:
        image: ghcr.io/ramadasnet/ragpulse-admin:latest
        restart: unless-stopped
        env_file: .env
        ports:
            - "127.0.0.1:3000:3000"
        # Only with a settings file (option 2):
        # volumes:
        #     - ./settings.production.json:/app/settings.production.json:ro

    chat:
        image: ghcr.io/ramadasnet/ragpulse-chat:latest
        restart: unless-stopped
        env_file: .env
        ports:
            - "127.0.0.1:3001:3000"
        # volumes:
        #     - ./settings.production.json:/app/settings.production.json:ro
```

**With MongoDB Atlas Local (option B)**, add the database to the same file:

```yaml
services:
    mongodb:
        image: mongodb/mongodb-atlas-local:8
        restart: unless-stopped
        volumes:
            - mongo-data:/data/db
            - mongo-config:/data/configdb

    admin:
        # ... as above, plus:
        depends_on: [mongodb]

    chat:
        # ... as above, plus:
        depends_on: [mongodb]

volumes:
    mongo-data:
    mongo-config:
```

and set `RAG_mongodb_uri=mongodb://mongodb:27017/ragpulse?directConnection=true`. The database isn't published on any host port, so only the
containers can reach it.

Start everything and watch the logs:

```bash
docker compose up -d
docker compose logs -f admin
```

A healthy start logs a line like `Connected to ragpulse at ..., vector search: atlas` (or `fallback` on a plain MongoDB).

#### HTTPS with Caddy

The ports above only listen on `127.0.0.1`, so a reverse proxy has to publish them. [Caddy](https://caddyserver.com/docs/install) gets
HTTPS certificates automatically. Point both DNS names at the server, then use this `/etc/caddy/Caddyfile`:

```
portal.example.com {
    reverse_proxy 127.0.0.1:3000
}

chat.example.com {
    reverse_proxy 127.0.0.1:3001 {
        # Strip client-supplied CF-IPCountry (omit if Cloudflare sits in front of Caddy)
        header_up -CF-IPCountry
    }
}
```

```bash
sudo systemctl reload caddy
curl -sI https://portal.example.com/login | head -1    # HTTP/2 200
curl -sI https://chat.example.com/embed.js | head -1  # HTTP/2 200
```

Any other reverse proxy (nginx, Traefik, a Cloudflare Tunnel, Dokploy, Coolify…) works too, as long as it forwards the original `Host`
header and `X-Forwarded-Proto`, sets `X-Forwarded-For`, and strips client-supplied `CF-IPCountry` when not behind Cloudflare. See [Caddy's reverse proxy quick start](https://caddyserver.com/docs/quick-starts/reverse-proxy) for more.

> **Just trying it out locally?** Skip the domains and HTTPS: set `RAG_public_adminUrl=http://localhost:3000` and
> `RAG_public_chatUrl=http://localhost:3001`, use `http://localhost:3000/auth/google` as the OAuth redirect URI, and open
> `http://localhost:3000/login`. You can also clone this repository and run `docker compose up -d --build`. Its
> [`docker-compose.yml`](docker-compose.yml) builds both apps from source with Atlas Local already set up.

### 6.2 Admin and chat on separate hosts

Each host runs one app. Both need the **same configuration** (same `.env`, settings file or Infisical environment) and must reach the same
MongoDB, which is why MongoDB Atlas is the easiest choice here. If you host MongoDB yourself, put it on a private network both hosts can
reach, with authentication enabled. Don't expose it to the internet without credentials and TLS.

**Admin host** (`portal.example.com`), `compose.yml`:

```yaml
services:
    admin:
        image: ghcr.io/ramadasnet/ragpulse-admin:latest
        restart: unless-stopped
        env_file: .env
        ports:
            - "127.0.0.1:3000:3000"
```

**Chat host** (`chat.example.com`), `compose.yml`:

```yaml
services:
    chat:
        image: ghcr.io/ramadasnet/ragpulse-chat:latest
        restart: unless-stopped
        env_file: .env
        ports:
            - "127.0.0.1:3000:3000"
```

Put a reverse proxy with HTTPS in front of each one, as in 6.1. Things to keep in mind:

- Set **both** `RAG_public_adminUrl` and `RAG_public_chatUrl` on **both** hosts. The chat uses the admin URL to allow the appearance preview,
  and the admin uses the chat URL for embed snippets and chat links.
- Use the same `RAG_appSecret` on both hosts.
- Only the admin syncs knowledge sources, so it needs outbound access to the websites, git repositories and Google Drive you index. The chat
  needs outbound access to your AI provider.
- Visitor file uploads are stored on the host that received them unless a Cloudflare R2 bucket is configured. In a split setup, configure
  the bucket (**Global Settings → Chat file uploads**) if you enable uploads, so the team can download the files.
- Project changes reach the chat host within 30 seconds.

### Updating

```bash
docker compose pull && docker compose up -d
```

Settings are only read at startup, so restart the containers (`docker compose up -d --force-recreate`) after changing `.env`, the settings
file or Infisical.

### Without Docker

You can also run RAGPulse directly with [Bun](https://bun.sh): `bun install`, then `bun run build:admin && bun run start` (and the same with
`build:chat` on the chat server). Always use the `package.json` scripts, which load the settings before the app starts. The admin server
needs `git` installed to index git repositories.

## 7. Allow admin users

Nobody can sign in unless they are listed as an admin or were invited.

1. **First admins:** every address in `RAG_admin_emails` (or `admin.emails`) becomes an **Admin** on its first sign-in, and stays an admin
   while it is listed. The email must be the one on the Google or Microsoft account, and Google accounts must have a verified email.
2. **Sign in:** open `https://portal.example.com/login` and pick Google or Microsoft. After signing in you land on the **Dashboard**.
3. **Invite the rest of the team** from **Users → Invite user**:
    - **Admin:** full access to all projects, users, Global Settings and System.
    - **Assistant:** access to selected projects only, with per-project permissions (analytics, conversations, escalated questions,
      knowledge, settings).

    With email configured, the invitee gets a message with the sign-in link. Otherwise send them `https://portal.example.com/login` yourself.
    Invited users sign in with the same Google or Microsoft account email.

If sign-in fails, the login page shows why: "This account has not been invited" means the email isn't listed or invited. A redirect error
from Google or Microsoft means the redirect URI in the OAuth app doesn't exactly match `https://portal.example.com/auth/google` (or
`/auth/microsoft`).

## 8. Create a project and test it

### Check the system first

Open **System** in the sidebar. It lists every configuration item with a status:

- **Vector search** shows **Atlas Vector Search** (options A–C) or **In-app similarity (fallback)** (option D).
- **Admin URL** and **Chat URL** show your public URLs.
- Sign-in providers and email are marked as configured or not.

Then open **Global Settings → AI Providers**. Keys from the environment are tested when the page opens and must pass. You can also add or change keys here (**Test and save**), and pick the default chat, embedding and decision models further down the page.

### Create a project

1. Go to **Projects → New project**.
2. Fill in:
    - **Project name**, e.g. `Acme Cloud`.
    - **Website**, e.g. `https://acme.com`. Keep **Add the website to the knowledge** checked to crawl up to 25 pages of the site
      automatically.
    - **Model:** leave empty to use the default chat model, or pick one.
    - **System instructions:** how the assistant should behave. The default is a good start.
    - **Support email:** where escalated questions are sent.
3. Click **Create project**. RAGPulse starts indexing the website and matches the chat colours and icon to it in the background.

### Add and check knowledge

1. Open the project's **Knowledge** page. The website source syncs within a minute or two, and its status shows when it's done. Add more
   sources here: FAQ entries (indexed instantly), more URLs, git repositories or Google Drive folders.
2. Open the **Test retrieval** tab and ask a question your website answers. You should see the matching chunks ranked by similarity. No
   results usually means the sync hasn't finished or failed (open the source to see its sync history).

### Talk to the chat

1. Open the project's **Install** page. It shows the chat link and the embed snippets.
2. Open the chat link (`https://chat.example.com/chat/<projectId>`) in a private browser window and ask the same question. The answer should
   use your content and list its sources.
3. Ask something your content doesn't cover, or ask to talk to a human. The chat asks for a name and email, the question appears in the
   project's **Escalated** inbox, and it's emailed to the support address if email is configured. Answer it there and the reply shows up in
   the chat.
4. To embed the chat on your site, add your site's domains under **Install → Allowed domains** (the project website is always allowed) and
   paste the snippet:

    ```html
    <script src="https://chat.example.com/embed.js" data-project="PROJECT_ID" async></script>
    ```

If all of this works, RAGPulse is set up. Optionally, create a personal token under **MCP & API** to connect your own bots and agents to
`https://portal.example.com/mcp` (see [README.md](README.md#mcp)).

## 9. Troubleshooting

| Symptom                                                    | Likely cause and fix                                                                                                                                                    |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Container restarts with `RAG_mongodb_uri is not set`       | The URI isn't reaching the container. Check `.env` is next to `compose.yml`, or that the settings file is mounted, or the Infisical secret name (`mongodb_uri`).        |
| `Connection to ... failed` on startup                      | Atlas: add the server IP to the IP access list. Self-hosted: check host, port and firewall. Atlas Local needs `?directConnection=true`.                                 |
| "not primary" / "not a member" errors with Atlas Local     | The container was recreated and lost its replica set config. Stop it, remove the `mongo-data` and `mongo-config` volumes (this deletes the data) and start again.       |
| Data shows up in a database called `test`                  | The MongoDB URI has no database name. Add `/ragpulse` after the host.                                                                                                   |
| Sign-in loops back to the login page                       | The site isn't served over HTTPS, so the browser drops the session cookie. Put the admin behind HTTPS (or use `localhost` for testing).                                 |
| "This account has not been invited"                        | Add the email to `RAG_admin_emails` and restart, or invite it from **Users**.                                                                                           |
| OAuth `redirect_uri_mismatch`                              | The redirect URI in Google or Microsoft must be exactly `https://portal.example.com/auth/google` or `/auth/microsoft`. Set `RAG_oauth_*_redirectURL` to the same value. |
| **System** shows **In-app similarity (fallback)** on Atlas | Look for `Vector search unavailable` in the admin startup log: it includes the reason, such as a database user without permission to create search indexes.             |
| The embedded chat doesn't load on your site                | The browser blocks it unless the site's domain is allowed. Add it under **Install → Allowed domains**.                                                                  |
| Embed snippets or emails point to the wrong URL            | Set `RAG_public_adminUrl` and `RAG_public_chatUrl` on both apps and restart.                                                                                            |
| Infisical secrets seem ignored                             | Secret names have no `RAG_` prefix (`mongodb_uri`, not `RAG_mongodb_uri`), and a non-empty `RAG_` variable in `.env` wins over Infisical.                               |

Startup and sync errors are in `docker compose logs admin` and `docker compose logs chat`. Set `RAG_log_level=debug` for more detail.

## Prompt for AI agents

Copy the prompt below into an AI coding agent (Claude Code, Codex, Cursor…) that has shell access to the target server, or to your machine
with SSH access to it. It asks you for the decisions and credentials it needs, then does the rest.

```text
You are setting up a self-hosted RAGPulse instance (https://github.com/ramadasnet/ragpulse) for me. Follow its SETUP.md
(https://raw.githubusercontent.com/ramadasnet/ragpulse/master/SETUP.md) as the source of truth and README.md for the full
settings reference.

Before changing anything, ask me for the following in a single message and wait for my answers:
1. Target: which machine(s) to install on (this one, or SSH hosts), and the OS.
2. Layout: single host, or admin and chat on separate hosts.
3. Public URLs for admin and chat (e.g. https://portal.example.com, https://chat.example.com), or localhost-only testing.
4. MongoDB: Atlas (default; I give you the connection string), Atlas Local in Docker, Community + mongot, or plain mongod.
5. Configuration method: .env environment variables (default), settings.production.json, or Infisical.
6. Admin emails, AI provider and its API key (default OpenRouter), Google and/or Microsoft OAuth client ID and secret,
   and optional SMTP / Cloudflare Email credentials.
7. Whether to set up Caddy for HTTPS, or whether a reverse proxy already exists.

Then:
- Check that Docker and Docker Compose work (docker --version, docker compose version). If they are missing, install them
  using the official instructions at https://docs.docker.com/engine/install/ for the detected OS, and ask before using sudo.
- If I picked Atlas, test the connection string (with mongosh in a container if mongosh isn't installed) and make sure it
  includes the /ragpulse database name. If it fails because of the IP access list, tell me which public IP to add.
- Create /opt/ragpulse (or a directory I choose) with compose.yml and the configuration exactly as in SETUP.md sections 5 and 6,
  using the public ghcr.io/ramadasnet/ragpulse-admin and ragpulse-chat images. Generate RAG_appSecret with
  `openssl rand -base64 32`. Bind the app ports to 127.0.0.1 when a reverse proxy is used. chmod 600 every file that holds secrets.
- For separate hosts, deploy the same configuration to both and run only the matching service on each.
- Start the stack with `docker compose up -d`, follow the logs until the admin logs "Connected to ... vector search: <mode>",
  and report the mode. Fix any startup errors with the Troubleshooting table in SETUP.md.
- If requested, install and configure Caddy for both hostnames and check that https://<admin>/login and https://<chat>/embed.js
  return HTTP 200.
- Remind me of the exact OAuth redirect URIs to register (<admin URL>/auth/google, <admin URL>/auth/microsoft).

Rules:
- Never print secrets back to me in full, never commit them to git, and never send them anywhere except the files and services
  they belong to.
- Don't expose MongoDB on a public interface.
- Ask before deleting volumes, overwriting existing files or restarting services that were already running.

Finish with a short report: what was installed and where, the URLs, the vector search mode, and the manual steps left for me:
sign in at <admin URL>/login with an admin email, check the System page, test the AI provider on Global Settings, create a
first project (Projects → New project), check Knowledge → Test retrieval, and ask a question in the chat from the Install page.
```
