# Telegram Bot Service

A TypeScript/Node.js service with an Express API, React frontend, Telegram bot integration, background jobs, and Supabase PostgreSQL.

## Requirements

- Node.js 22 or newer
- npm
- A Supabase project
- Telegram bot token
- Git

## Configure

Copy `.env.example` to `.env` and configure the values required by your deployment.

Required server-side settings include:

```env
BOT_TOKEN=
SUPABASE_URL=
SUPABASE_SECRET_KEY=
ADMIN_API_KEY= # unique random secret, at least 32 characters
DUMP_CHAT_ID=
ADMIN_IDS=
PORT=3000

# Render uses one trusted reverse-proxy hop by default in production.
# Set TRUST_PROXY_HOPS only when your deployment has a different known proxy chain.
# TRUST_PROXY_HOPS=1

# Telegram uses long polling by default; WEBHOOK_* variables are not required.
```

Keep `.env` out of version control. Never expose bot tokens or the Supabase secret key in browser code. `ADMIN_API_KEY` must be a unique random value with at least 32 characters; the service rejects missing, short, or example keys.

## Install and run locally

```bash
npm install
cp .env.example .env
npm run lint
npm run dev
```

The development command runs the TypeScript server and Vite middleware.

## Production build and start

The build creates the frontend in `dist/` and bundles the server into `dist-server/server.js`. The production start command runs the compiled server with Node.js.

### Render deployment — one service

This repository includes a `Dockerfile` and `render.yaml`. Connect the repository to Render and create the Blueprint from `render.yaml`, or create one **Web Service** manually using the Docker runtime. Deploy the `V2` branch.

Render runs one container and one application entry point:
- Express website and API
- Controller and delivery Telegram bots using long polling
- Existing Node.js indexing worker
- Optional Telegram Bot API historical forwarder as a supervised child process

Use the Dockerfile; do not create separate Render services for the bots or indexers. Render supplies `PORT` automatically, and the service health check uses `/health`.

Add the required environment variables in the Render dashboard:
`BOT_TOKEN`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `DATABASE_URL`, `ADMIN_API_KEY`, `ADMIN_IDS`, and `DUMP_CHAT_ID`. Add `BACKUP_BOT_TOKEN` if you want controller-bot failover. Keep secrets in Render Environment settings, not in the repository.

The Docker image installs Node.js dependencies and the lightweight Python dependency for the optional Bot API historical forwarder. The historical worker is disabled by default. Set `HISTORICAL_INDEXER_ENABLED=true`; no `API_ID`, `API_HASH`, phone login, `SESSION_ENCRYPTION_KEY`, or Pyrogram session is required. The worker automatically receives the active controller bot token and the existing `DUMP_CHAT_ID` from the application. To index a channel, open `/history` in the Admin Bot, choose **Add Channel**, and forward a recent post from that channel. The bot must be an administrator in the source channel and the dump channel. It uses the forwarded message ID as the upper boundary and forwards available posts from oldest to newest in the channel's original order, checkpoints each batch, and respects pause/resume controls. Telegram's Bot API cannot enumerate channel history, so missing/deleted message IDs are probed and skipped. The worker restarts with backoff if it exits and receives SIGTERM during graceful application shutdown.

Telegram long polling is the default. Do not configure webhook variables for this deployment.

## Database setup

1. Create a Supabase project.
2. Open the Supabase SQL Editor.
3. Apply the SQL files in `supabase/migrations/` in numeric order.
4. Configure the matching environment variables.
5. Verify that the required tables and database functions exist.

## Indexer worker tuning

The background indexer uses Supabase PostgreSQL for atomic job claiming and renewable leases. Apply migrations `002_retry_recovery.sql` and `023_indexer_worker_leases.sql` before deploying the lease-aware worker. Configure these optional environment variables to tune throughput and recovery:

| Variable | Default | Purpose |
|---|---:|---|
| `INDEXER_CONCURRENCY` | `2` | Concurrent indexing jobs per application instance (1–10) |
| `INDEXER_POLL_INTERVAL_MS` | `4000` | Idle queue polling interval |
| `INDEXER_PROVIDER_DELAY_MS` | `2000` | Delay before each provider request |
| `INDEXER_MAX_ATTEMPTS` | `3` | Maximum attempts before permanent failure |
| `INDEXER_LEASE_SECONDS` | `180` | Renewable job lease duration (60–1800 seconds) |

Each worker slot has a unique owner ID. Jobs are claimed with PostgreSQL `FOR UPDATE SKIP LOCKED`, heartbeats renew active leases, and recovery only requeues expired leases. Increase concurrency gradually and monitor provider rate limits and Supabase load.

## Runtime resilience and graceful shutdown

Telegram long polling is the default transport in every environment. The service clears any existing webhook before starting polling, so Telegram updates are received through `getUpdates`. When both `BOT_TOKEN` and `BACKUP_BOT_TOKEN` are configured, startup validates the selected bot and can fall back to the other token if validation fails. A runtime launch failure on the primary bot triggers one automatic switch to the backup bot per process. Polling also runs a Telegram token-health check every 60 seconds; two consecutive failures can trigger the same one-time primary-to-backup switch. The backup bot must be an administrator in the dump channel and have the same required channel permissions. Keep the primary and backup bot tokens separate and rotate them independently.

On `SIGTERM` or `SIGINT`, the server stops accepting new HTTP connections, stops Telegram polling, and asks the indexer to finish its claimed jobs before exiting. The shutdown has a 15-second hard timeout; jobs that cannot finish are recovered later through their expired leases.

A runtime failover is intentionally one-way and limited to one attempt per process to avoid flapping. After correcting the primary bot issue, restart the service or manually switch back from the admin controls.


## Supabase read caching

Read-mostly bot configuration uses a small, bounded in-process TTL cache (5 seconds) with single-flight request deduplication. This reduces repeated settings and force-sub configuration reads during bursts of Telegram updates. Successful setting/channel mutations invalidate the corresponding cache immediately. Cache entries are local to each application instance, so external dashboard/database edits become visible within at most the TTL.

Telegram membership checks, blocked-user tracking, premium entitlements, payment processing, and download quota reservations are not cached; those checks continue to use live Telegram/Supabase operations.

## HTTP endpoints

- `/health` — basic process health
- `/ready` — readiness and critical dependency check
- `/api/status` — authenticated service diagnostics

Administrative endpoints require an authenticated admin session or the configured admin API key.

## Linux service example

Create `/etc/systemd/system/telegram-bot-service.service` and replace `YOUR_LINUX_USER` with the account that owns the application files:

```ini
[Unit]
Description=Telegram Bot Service
After=network.target

[Service]
Type=simple
User=YOUR_LINUX_USER
WorkingDirectory=/opt/Piratecultjav
Environment=NODE_ENV=production
ExecStart=/usr/bin/npm start
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Then run:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now telegram-bot-service
sudo systemctl status telegram-bot-service
```

View logs with:

```bash
sudo journalctl -u telegram-bot-service -f
```

After updating the source, rebuild before restarting:

```bash
cd /opt/Piratecultjav
git pull
npm install
npm run lint
npm run build
sudo systemctl restart telegram-bot-service
```

## Operational notes

- Keep secrets in environment variables.
- Use HTTPS when exposing the service publicly.
- Keep Node.js and dependencies updated.
- Telegram long polling is always used by default. `WEBHOOK_URL` and `WEBHOOK_SECRET` are not needed for the single-service Render deployment.
- Monitor the readiness endpoint and application logs after deployment.

## Website admin dashboard

The public catalogue remains available at `/`. The private administration panel is available at `/admin`.

1. Open a private chat with the configured Admin Bot and send `/webadmin`.
2. Open the Admin Dashboard link returned by the bot.
3. Paste the one-time token into the login page.
4. The token expires after 5 minutes and is consumed on its first successful verification. A successful browser session lasts up to 12 hours.

The Admin Bot also responds to `/start`. Its Telegram command menu is separate from the public Delivery Bot menu. Only Telegram IDs listed in `ADMIN_IDS` can generate website login tokens.

Set `PUBLIC_APP_URL` to the public website origin (for example, `https://piratecultjav.onrender.com`). The legacy `ADMIN_API_KEY` remains optional for trusted scripts; it is not needed for browser dashboard login.

The dashboard currently includes system overview, index-job queue/retry, user broadcast, force-sub channel management, and runtime settings.

### Delivery bot management and catalogue moderation

The website admin dashboard at `/admin` also provides:

- **Delivery Bots:** validate and register BotFather tokens, view registered bots, switch the active delivery bot, and remove old bot configurations. Tokens are never returned to the browser. Switching an existing runtime bot replaces only the Delivery Bot poller; the Admin Bot remains running. If the first Delivery Bot is added after startup, restart the Render service once so its handlers initialize.
- **Catalogue:** search all video records (including pending, failed, and hidden entries), filter by status, edit titles/descriptions, publish or hide entries, and permanently delete a catalogue record after confirmation.

All management endpoints require the website admin session. The public homepage and public video APIs continue to show only records with `status=available`.
