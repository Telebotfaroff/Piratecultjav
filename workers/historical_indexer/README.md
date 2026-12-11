# Historical Indexer Worker (Telegram Bot API)

This worker imports channel history using the same Telegram Bot API controller bot used by the Admin Bot. It does not use Pyrogram, a Telegram user account, phone login, API ID/hash, or a session string.

## Required environment

- `DATABASE_URL`: PostgreSQL connection string for the existing Supabase database.
- `HISTORICAL_INDEXER_ENABLED=true`: enables the supervised worker.
- `DUMP_CHAT_ID`: the existing dump channel configured for the application. The worker receives this value from the Node.js application automatically.
- The active controller bot token is passed to the worker by the application at runtime; it is not added to a separate environment variable manually.
- `ADMIN_IDS`: existing comma-separated Telegram admin IDs, used for completion/failure notifications.
- `INDEXER_WORKER_ID` (optional): worker label.
- `POLL_INTERVAL_SECONDS` (optional, default 5).
- `BATCH_SIZE` (optional, default 20, maximum 25). Controls how many source IDs are checked per database checkpoint, not how many posts are forwarded in one request.
- `FORWARD_DELAY_SECONDS` (optional, default 3.2; minimum 3.1). Delay between individual forwards. Keep this conservative; do not lower it to accelerate a large import.

No `API_ID`, `API_HASH`, `SESSION_ENCRYPTION_KEY`, `PYROGRAM_SESSION_STRING`, or Telegram user session is required.

## Setup

1. Keep the existing `DUMP_CHAT_ID`; this is also the historical import destination.
2. Add the Admin Bot as an administrator in each source channel. It must be able to access channel posts.
3. Ensure the Admin Bot can post in the dump channel.
4. Set `HISTORICAL_INDEXER_ENABLED=true` in Render.
5. Deploy the V2 branch and open `/history` in the Admin Bot.
6. Choose **Add Historical Source**, then forward a recent post directly from the source channel.

The forwarded post provides the source channel ID and the newest message ID to scan. The worker uses that message ID as the upper boundary and scans message IDs from oldest to newest, forwarding every available post in the channel's original order into the existing dump channel. Telegram's Bot API does not expose a channel-history listing endpoint, so the worker probes IDs in bounded batches; deleted, inaccessible, or non-forwardable IDs are skipped.

## Job behaviour

- Checks each batch against `media_source_refs` first and skips source message IDs already indexed.
- Forwards only missing IDs, one `forwardMessage` request at a time, with a default 3.2-second gap (about 18.75 forwards/minute).
- Honors Telegram's exact `retry_after` flood-wait value plus a safety second; it never truncates a long flood wait.
- Stores text-only posts as `media_type='other'` references as well, preventing repeat scans from forwarding them again.
- Repairs multipart code/part fields and recalculates part-group counts from captions already stored in PostgreSQL without contacting Telegram again.
- Includes the forwarded anchor post in the import.
- Forwards all available post types, including text and media.
- Saves media metadata and bot-scoped file IDs to `media_source_refs` and `media_bot_refs`.
- Uses the existing job leases, checkpoints, pause/resume controls, retry policy, and source/message uniqueness.
- Progress is checkpointed after each batch; an interrupted batch can be retried. Batch size is capped at 25 so the worker can renew its lease before it expires.
- The worker does not auto-discover new posts for old sources. To start a fresh scan, forward a newer post from that source again after the previous job completes.

## Important limitations

- Telegram Bot API cannot enumerate channel history. Message IDs are probed backwards from the forwarded anchor.
- The bot must have channel access; add it as an administrator in the source channel and the dump channel.
- Protected-content posts and posts Telegram does not permit forwarding cannot be copied; the worker skips unavailable IDs or reports channel-level permission errors.
- Telegram's Bot API rate limits still apply; batches are paced conservatively and 429 retry delays are respected.
