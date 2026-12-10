# Nexora servers

Two servers: the **API server**, which users' VS Code connects to, and the **AI server**, which runs the model on the GPU. Users install only the Nexora extension. The agent's tools (reading and editing files, running commands) run in each user's VS Code, on their machine. The servers only answer model requests.

| | Job | Runs |
|---|---|---|
| [api-server/](api-server) | The endpoint the extension connects to. User accounts, plans and usage limits, the account page and the admin console; serves the OpenAI-compatible routes and streams responses. | In Docker |
| [ai-server/](ai-server) | Runs the GGUF models with llama.cpp (CUDA) and loads and switches them. Listens only on 127.0.0.1. | Natively, outside Docker |

The AI server runs outside Docker so it gets the GPU and all of the machine's RAM directly: Docker's VM gets only part of the RAM, and the default model, `qwen4-35b-a3b`, is 36 GB.

## Development (this PC)

```
VS Code + Nexora ──▶ API server (Docker, 127.0.0.1:8679) ──▶ AI server (native, 127.0.0.1:8680) ──▶ llama.cpp on the GPU
```

```
server\start-ai-server.cmd          # 1. AI server (through its supervisor); loads the default model
cd server && docker compose up -d   # 2. API server on http://127.0.0.1:8679
```

Create the first admin, then open the admin console at http://127.0.0.1:8679/admin:

```
docker compose exec api-server node src/server/cli.ts create-user admin <password> --admin
```

The extension connects to `http://127.0.0.1:8679` by default.

Check: `curl http://127.0.0.1:8679/health` returns `"status":"ok"` with the AI server's state, or 503 `degraded` while the AI server is not running.

## Starting with Windows, without Docker

To run both servers natively and have them start with Windows, double-click `server\install-services.cmd` (it asks for administrator rights). It installs two scheduled tasks, starts them, and checks that they answer:

| Task | Runs | |
|---|---|---|
| `NexoraAiServer` | `ai-server\src\supervisor.mjs` | The AI server under its supervisor (:8680, :8681), so admins can turn it on and off in the admin console. |
| `NexoraApiServer` | `api-server\scripts\start.mjs` | The API server (a Next.js app: web pages, admin console and API), on http://127.0.0.1:8679. Settings from `server\.env` when there is one. Accounts in `api-server\datarrow.db`. |

Both run as the user who installs them, whether or not anyone is signed in, and without a stored password. If either stops, its task starts it again within 5 minutes. `install-ai-service.cmd` and `install-api-service.cmd` install one at a time; add `uninstall` to any of the three to remove the tasks. Run the installer again after moving this folder or upgrading Node.js. Rebuild the server (`npm run build` in `api-server\`) after changing `api-server\src\`, then restart the API server: `Stop-ScheduledTask NexoraApiServer; Start-ScheduledTask NexoraApiServer`.

**On Linux**, `install-services.sh` does the same with systemd (services `nexora-ai` and `nexora-api`, logs with `journalctl -u nexora-ai -f`):

```
sudo bash install-services.sh --models-dir /srv/models   # both; or add ai or api for one
sudo bash install-services.sh uninstall
```

It runs the services as the user who ran `sudo` (or `--user NAME`), finds Node.js on that user's PATH (nvm included, or `--node PATH`), and warns when `llama-server` or the models folder cannot be found. Use `--models-dir` on Linux: the `modelsDir` in `nexora.config.json` is a Windows path. systemd starts either server again 5 s after it stops. `deploy/nexora-ai.service` is the same AI service written by hand, if you prefer that.

Stop the Docker API server first (`docker compose down`): both use port 8679. Its accounts are in the `nexora-data` volume, not in `api-server\data`; copy them once with `docker compose stop api-server`, then `docker cp nexora-api-server-1:/data/. api-server\data`.

## Offline

Everything runs with no internet connection: the extension, both servers and every web page (login, account, admin) use only this machine. The pages load no fonts, scripts or images from the web.

| Way to run | Offline? |
|---|---|
| `server\start-api-server.cmd` (or `start-offline.cmd`): both servers natively, no Docker; it starts the AI server in its own window unless it is already running | Always. Needs Node.js 22.18+, the API server built once (`npm install`, `npm run build`), the model files and llama.cpp (LM Studio's, or `ai-server/runtime/`). |
| `docker compose up -d` (no `--build`) | Yes, once the `nexora/api-server` image has been built. |
| `docker compose up -d --build` | Only if the `node:24-alpine` base image is on this machine. Run `docker pull node:24-alpine` once while online. The image downloads no npm packages: it copies the server built on the host (`.next/standalone`). |

The image and the native server run the build in `api-server/.next/standalone/`. After changing `api-server/src/`, run `npm run build` in `api-server/` (it uses the installed `node_modules`, so it works offline too). Run only one of the two API servers at a time: both use port 8679, and each keeps its own accounts (`api-server/data/` natively, the `nexora-data` volume in Docker).

Installing packages (`npm install`/`npm ci`), the extension's end-to-end tests the first time (they download VS Code) and pulling Docker images still need the internet; nothing else does.

## Production (a shared server)

```
users' VS Code + Nexora ──HTTPS──▶ reverse proxy ──▶ API server (Docker, :8679) ──▶ AI server (native, 127.0.0.1:8680, GPU)
                                  └──────────────────────── one server machine ────────────────────────┘
```

Both servers run on one machine with an NVIDIA GPU, enough RAM for the models, and Docker.

**1. AI server**

- Install Node.js 22 or later.
- Copy this `server/` folder to the machine.
- Put the GGUF models in a folder.
- Edit `ai-server/nexora.config.json` for the models (see [ai-server/README.md](ai-server/README.md)), or set `NEXORA_MODELS_DIR`.
- On Linux, `llama-server` must be a CUDA build of llama.cpp: put it in `ai-server/runtime/` or on `PATH`. On Windows, the LM Studio CUDA backend is found automatically.

Run it as a service, so it starts with the machine and restarts if it stops:

| Server OS | |
|---|---|
| Linux | Edit the paths in [deploy/nexora-ai.service](deploy/nexora-ai.service), then `sudo cp deploy/nexora-ai.service /etc/systemd/system/ && sudo systemctl enable --now nexora-ai` |
| Windows | From an elevated PowerShell in `server\`: `.\deploy\install-ai-service.ps1` |

The service runs the AI server's **supervisor** (`src/supervisor.mjs`, on 127.0.0.1:8681), which runs the AI server, starts it again if it crashes, and lets admins turn it on and off in the admin console (see [ai-server/README.md](ai-server/README.md#supervisor)).

Check: `curl http://127.0.0.1:8680/health` and `curl http://127.0.0.1:8681/status` on the server.

If you installed the service before the supervisor existed, install it again (same command) so it runs the supervisor; until then, the AI server cannot be turned on from the admin console.

**2. API server**

Copy `.env.example` to `.env` and name the administrators:

```
NEXORA_ADMIN_EMAILS=you@example.com
NEXORA_PRODUCTION=1
NEXORA_MYSQL_PASSWORD=<a long random password>
NEXORA_MYSQL_ROOT_PASSWORD=<another one>
```

| Server OS | Start |
|---|---|
| Linux | `docker compose -f docker-compose.prod.yml up -d --build` |
| Windows | Also set `NEXORA_API_BIND=0.0.0.0` in `.env`, then `docker compose up -d --build` |

With `NEXORA_PRODUCTION=1`, the API server refuses to start without `NEXORA_ADMIN_EMAILS`, with `NEXORA_AUTH=off`, with API keys shorter than 24 characters, or with the development MySQL password. Accounts live in MySQL (the `mysql` service, data in the `nexora-mysql` Docker volume, reachable on 127.0.0.1:3306 of the server only); back it up:

```
docker compose -f docker-compose.prod.yml exec mysql sh -c 'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" nexora' > nexora.sql
```

The first `up` downloads the `mysql:8.4` image once; after that the server starts offline.

**Moving from SQLite.** Servers set up before MySQL kept their accounts in `nexora.db`. Copy them over once, with MySQL running (ids, passwords and VS Code sign-ins are kept; the file is only read):

```
cd api-server && node scripts/start.mjs import-sqlite data/nexora.db
```

In Docker the old file is in the `nexora-data` volume, at `/data/nexora.db`: `docker compose run --rm --entrypoint node api-server src/server/cli.ts import-sqlite /data/nexora.db` (add `-f docker-compose.prod.yml` on a Linux server).

**3. HTTPS**

Passwords, tokens and code travel to the server, so put a reverse proxy with a certificate in front of port 8679. With [Caddy](https://caddyserver.com), the whole configuration is:

```
nexora.example.com {
	reverse_proxy 127.0.0.1:8679
}
```

Responses stream, so if you use nginx instead, turn off `proxy_buffering` for this site. Then allow only the proxy's port (443) through the firewall, not 8679.

**4. Users**

Give each user the `nexora.vsix` file (build it with `npm run package` in `extension/`) and the server address (`https://nexora.example.com`). They install the extension, run **Nexora: Connect to Server**, and sign in: VS Code opens the browser, where they sign in or create an account and click **Authorize**. See [extension/README.md](../extension/README.md).

## Accounts, plans and the admin console

- **Sign-in.** People create an account at `/register` (or an admin adds them) and sign in to VS Code through the browser. The server gives VS Code a token, which they can sign out from their account page.
- **Plans.** Each plan limits the tokens the model generates per 5 hours and per week (empty: no limit). New users are on the default plan (Free). Requests over the limit get HTTP 429 with the time the window frees up.
- **Subscriptions.** The server takes no payments. A user asks for a plan (account page, or **Nexora: Upgrade Plan** in VS Code), optionally for 1, 3, 6 or 12 months, and an admin approves it (the approve dialog starts on the period asked for, and can change it) or rejects it. The payment instructions customers see on their account page are a note the admin writes under **Admin → Settings**. When an approved plan ends, the user is back on the default plan.
- **Admin console** (`/admin`): overview and usage, plan requests, users (plan, admin role, disable, reset password, sign out, delete), plans, the model server (CPU, RAM, GPU and speed, live; turn the AI server on and off; start, stop and restart its engine; the watchdog; models and logs), whether anyone can sign up, the payment instructions customers see, and an activity log.

| Page | |
|---|---|
| `/` | Public landing page: what Nexora is, and the plans on offer |
| `/login`, `/register` | Sign in, create an account, authorize VS Code |
| `/account` | Customer portal, in tabs: Overview (plan and usage), Plans & billing, Get started (download the extension and connect VS Code), Devices, Profile & security. `/account?plan=<id>` opens the request for that plan, as the landing page's plan buttons do |
| `/download/nexora.vsix` | The Nexora extension, when the server has it (see below) |
| `/admin` | Admin console (admins only) |

**Extension download.** The account page's Get started tab offers the extension when the server has the file: `NEXORA_EXTENSION_FILE`, or `nexora.vsix` in the data folder by default. In Docker, copy it into the data volume, where it survives rebuilds:

```
docker compose cp ../extension/nexora.vsix api-server:/data/nexora.vsix
```

**Extension updates.** The server reads the version inside `nexora.vsix` and reports it at `GET /api/extension`. Installed extensions check it every half hour (and when a window comes to the front), and when it is newer than theirs they ask to update, also while a conversation is running: the update installs in the background and the user chooses to reload now or when Nexora finishes. To release one, raise `version` in `extension/package.json`, run `npm run package`, and replace the server's `nexora.vsix` as above; no restart needed. Users can check themselves with **Nexora: Check for Updates…**, or turn the checks off with `nexora.updates.autoCheck`.

From the command line, for when no admin can sign in (in `api-server/`; in Docker: `docker compose exec api-server node src/server/cli.ts …`; `start-api-server.cmd make-admin <email>` works too):

```
node src/server/cli.ts create-user <email or username> <password> [--admin]
node src/server/cli.ts make-admin <email>
node src/server/cli.ts set-password <email> [password]
```

`NEXORA_API_KEYS` still works, for scripts and monitoring: a key may use the model and the admin routes without an account.

All users share the model. When several of them send requests at the same time, they are served from the same GPU, so each one is slower.

## API server routes

| Route | |
|---|---|
| `GET /health` | No auth. API status, the AI server's state, and the sign-in mode. |
| `GET /api/public` | No auth. The plans on offer (id, name, description, price, limits, which is the default) and whether anyone can sign up. For the landing page. |
| `POST /auth/register`, `/auth/login`, `/auth/logout` | Browser sign-in (cookie). |
| `POST /auth/authorize`, `/auth/token`, `/auth/revoke` | VS Code sign-in: one-time code with PKCE, traded for a token. |
| `GET/POST /api/me…` | The signed-in user's account, sessions and plan requests. |
| `GET /api/me/usage?days=N` | The user's own usage per day. |
| `POST /api/me/sessions/revoke-others` | Signs the user out on every other device. |
| `POST /api/me/subscription {"planId", "note"?, "months"?}` | Asks for a plan; `months` is 1, 3, 6 or 12, or left out for no end date. |
| `GET /download/nexora.vsix` | No auth. The extension file, when there is one. `/api/me` and `/api/public` report it as `extension` (null when there is none). |
| `GET /api/extension` | No auth. `{ extension }`: the extension on offer with its `version` and `id` read from the file, or null when there is none. The extension's update check. |
| `/api/admin/…` | The admin console's routes (admins only). |
| `GET /v1/models` | Models, each with an `nexora` object: context size, tool support, default, loaded. |
| `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/infill` | OpenAI-compatible; streaming is supported. |
| `GET /api/status` | Request counters and AI server state. |
| `GET /api/logs?n=100` | Recent llama.cpp output. |
| `POST /api/models/load {"model": id}`, `POST /api/models/unload` | Load a model ahead of time, or free the GPU. Admins only. |
| `GET /api/admin/ai/metrics` | Admins. The AI server's use of the machine (CPU, RAM, GPU, VRAM, GPU temperature), its speed (tokens/s, requests, errors), an hour of history, and the watchdog's state. |
| `POST /api/admin/ai/start {"model"?}`, `/stop {"reason"?}`, `/restart {"model"?}` | Admins. Start, stop or restart the model engine. A stopped engine stays stopped: users get a 503 until an admin starts it. Logged under Activity. |
| `GET /api/admin/ai/server` | Admins. The AI server process, from its supervisor: `on`, `starting`, `restarting` (after a crash), `stopping`, `off`, `failed` (kept crashing), or `external` (running, but not started by the supervisor); and its recent output. `supervisor: false` when the supervisor is not running. |
| `POST /api/admin/ai/server/on`, `/off {"reason"?}`, `/restart` | Admins. Turn the AI server process on or off, or restart it. Off shuts it down and frees the GPU and RAM, and stays off, even after the machine restarts, until an admin turns it on. Logged under Activity. |
| `GET`/`POST /api/admin/ai/watchdog` | Admins. The rules for restarting or stopping the engine by itself when its performance is bad (see [ai-server/README.md](ai-server/README.md#watchdog)). |

In the admin console (`/admin`), **Model server** shows all of this live, with Turn on and Turn off for the AI server, Start, Stop and Restart for its engine, and the watchdog's rules. The API server reaches the supervisor at `NEXORA_AI_SUPERVISOR_URL` (port 8681 on the AI server's host by default).

Model routes need `Authorization: Bearer <token>`: a signed-in user's token or an API key (unless `NEXORA_AUTH=off`).

## Web pages

The API server is a [Next.js](https://nextjs.org) app in TypeScript, in `api-server/`:

| Folder | |
|---|---|
| `src/app/` | Next.js routes: the pages (`/`, `/login`, `/register`, `/account`, `/admin`) and the route handlers of the API (`/api/…`, `/auth/…`, `/v1/…`, `/health`, `/models`, `/infill`, `/download/nexora.vsix`). |
| `src/server/` | The API: one route table (`api.ts`) that every route handler hands its requests to, the MySQL store (`store.ts`, with [mysql2](https://sidorares.github.io/node-mysql2/docs)), the SQLite importer (`import-sqlite.ts`), sign-in (`auth.ts`), settings and start-up (`config.ts`, `runtime.ts`) and the account commands (`cli.ts`). |
| `src/web/` | The pages: React with [MUI](https://mui.com), drawn in the browser. |
| `src/proxy.ts`, `src/instrumentation.ts` | The pages' CSP nonce; the start-up checks and default admin. |

On Windows, `start-dev.cmd` does all of this in one go: it starts MySQL and the AI server when they are not running, then the development server, which updates the open page as you save files in `api-server/src`. It uses port 8679, or 3000 when the regular API server already has 8679.

Accounts are in MySQL. For development, run only the database in Docker; the server finds it on 127.0.0.1:3306 with the development password (`NEXORA_MYSQL_*` in `.env.example` change that):

```
cd server
docker compose up -d mysql
cd api-server
npm install
npm run dev        # development server with reload, on :8679
npm run build      # the production build: a self-contained server in .next/standalone
npm start          # runs that build on NEXORA_API_HOST:NEXORA_API_PORT (127.0.0.1:8679)
npm run typecheck
```

The production build needs no `node_modules` to run, so the server still starts offline and in Docker without downloading anything. Each page gets a new CSP nonce on every load, which is how Next.js's and MUI's inline scripts and styles are allowed while everything else is limited to the server's own files.

## Tests

```
cd server/api-server && npm test     # the API; after npm run build, also the built server end to end
cd server/ai-server && npm test
```

The API server's tests need the MySQL container (`docker compose up -d mysql`). Each test makes its own `nexora_test_…` database, as root, and drops it afterwards; `NEXORA_TEST_MYSQL_HOST`, `_PORT`, `_USER` and `_PASSWORD` point them at another MySQL.
