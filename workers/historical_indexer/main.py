from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import signal
import socket
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from typing import Any

import asyncpg

LOG = logging.getLogger("piratecult.historical_indexer")
MEDIA_KEYS = ("photo", "video", "document", "animation", "audio", "voice", "video_note", "sticker")
CODE_PATTERN = re.compile(r"\b(?:FC2[-_]?\d{5,8}|[A-Z]{2,6}[-_]?\d{2,5})\b", re.IGNORECASE)
PART_PATTERN = re.compile(r"\b(?:part|pt|cd|disc|disk)\s*[-_.#]?\s*(\d{1,2})(?:\s*(?:of|/)\s*(\d{1,2}))?\b", re.IGNORECASE)


def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value


def unix_datetime(value: Any) -> datetime | None:
    if not isinstance(value, (int, float)):
        return None
    return datetime.fromtimestamp(value, tz=timezone.utc)


def media_payload(message: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
    for key in MEDIA_KEYS:
        item = message.get(key)
        if item is None:
            continue
        if key == "photo" and isinstance(item, list):
            item = item[-1] if item else None
        if isinstance(item, dict):
            return key, item
    return None


class BotApiError(RuntimeError):
    def __init__(self, description: str, error_code: int = 0, retry_after: int = 0):
        super().__init__(description)
        self.error_code = error_code
        self.retry_after = retry_after


class HistoricalIndexer:
    def __init__(self) -> None:
        self.worker_id = os.environ.get("INDEXER_WORKER_ID", f"{socket.gethostname()}-{uuid.uuid4().hex[:8]}")
        self.poll_interval = max(2, int(os.environ.get("POLL_INTERVAL_SECONDS", "5")))
        self.batch_size = min(max(int(os.environ.get("BATCH_SIZE", "20")), 1), 25)
        # One forwarded post per API call, paced below common channel limits.
        self.forward_delay = min(max(float(os.environ.get("FORWARD_DELAY_SECONDS", "3.2")), 3.1), 30.0)
        self.stop_event = asyncio.Event()
        self.pool: asyncpg.Pool | None = None
        self.bot_token = ""
        self.bot_id = 0
        self.bot_username = ""
        self.dump_chat_id = ""
        self.last_settings_refresh = 0.0
        self.last_forward_at = 0.0
        self.progress_messages: list[dict[str, Any]] = []
        self.progress_task: asyncio.Task | None = None
        self.progress_state: dict[str, Any] = {}

    async def start(self) -> None:
        self.pool = await asyncpg.create_pool(
            required_env("DATABASE_URL"),
            min_size=1,
            max_size=4,
            command_timeout=45,
            ssl="require" if os.environ.get("DATABASE_SSL", "require").strip().lower() not in {"false", "disable", "disabled"} else False,
        )
        self.bot_token = required_env("HISTORICAL_INDEXER_BOT_TOKEN")
        self.dump_chat_id = required_env("DUMP_CHAT_ID")
        me = await self.api_call("getMe", {})
        self.bot_id = int(me["id"])
        self.bot_username = str(me.get("username") or "")
        LOG.info(
            "Bot API historical indexer connected | bot_id=%s | username=@%s | dump_chat=%s",
            self.bot_id, self.bot_username, self.dump_chat_id,
        )
        # Validate destination permissions before accepting jobs.
        await self.api_call("getChat", {"chat_id": self.dump_chat_id})
        destination_member = await self.api_call("getChatMember", {"chat_id": self.dump_chat_id, "user_id": self.bot_id})
        if destination_member.get("status") not in ("administrator", "creator"):
            raise RuntimeError("The Admin Bot must be an administrator in the configured dump channel.")
        if destination_member.get("status") != "creator" and destination_member.get("can_post_messages") is False:
            raise RuntimeError("The Admin Bot cannot post in the configured dump channel.")
        assert self.pool
        await self.pool.execute("""
            UPDATE public.historical_index_jobs
            SET status='failed', error='Legacy job has no forwarded-post anchor. Re-add this source by forwarding a recent channel post.',
                lease_owner=NULL, lease_expires_at=NULL, finished_at=NOW(), updated_at=NOW()
            WHERE status IN ('queued','running','paused') AND end_message_id IS NULL
        """)

    async def stop(self) -> None:
        self.stop_event.set()
        if self.pool:
            await self.pool.close()

    def _api_request(self, method: str, payload: dict[str, Any]) -> Any:
        url = f"https://api.telegram.org/bot{self.bot_token}/{method}"
        request = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                body = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            try:
                body = json.loads(exc.read().decode("utf-8"))
            except Exception:
                body = {"description": str(exc), "error_code": exc.code}
        except Exception as exc:
            raise RuntimeError(f"Telegram Bot API transport error: {exc}") from exc
        if not body.get("ok"):
            parameters = body.get("parameters") or {}
            raise BotApiError(
                str(body.get("description") or "Telegram Bot API request failed"),
                int(body.get("error_code") or 0),
                int(parameters.get("retry_after") or 0),
            )
        return body.get("result")

    async def api_call(self, method: str, payload: dict[str, Any], retries: int = 5) -> Any:
        for attempt in range(retries + 1):
            try:
                return await asyncio.to_thread(self._api_request, method, payload)
            except BotApiError as exc:
                if exc.retry_after:
                    delay = max(exc.retry_after, 1)
                    LOG.warning("Telegram flood control | method=%s | retry_after=%ss", method, delay)
                    await asyncio.sleep(delay + 1)
                    continue
                raise
            except RuntimeError:
                if attempt >= retries:
                    raise
                await asyncio.sleep(min(2 ** attempt, 20))
        raise RuntimeError(f"Telegram Bot API request failed after retries: {method}")

    async def indexing_enabled(self) -> bool:
        assert self.pool
        value = await self.pool.fetchval(
            "SELECT value FROM public.bot_settings WHERE key='historical_indexer_enabled'"
        )
        if isinstance(value, str):
            return value.strip().lower() == "true"
        return value is True

    async def claim_job(self) -> asyncpg.Record | None:
        assert self.pool
        async with self.pool.acquire() as connection:
            async with connection.transaction():
                return await connection.fetchrow(
                    """
                    WITH candidate AS (
                      SELECT id FROM public.historical_index_jobs
                      WHERE (status='queued' AND (next_retry_at IS NULL OR next_retry_at<=NOW()))
                         OR (status='running' AND lease_expires_at<NOW())
                      ORDER BY created_at ASC
                      FOR UPDATE SKIP LOCKED LIMIT 1
                    )
                    UPDATE public.historical_index_jobs AS job
                    SET status='running', attempt_count=attempt_count+1, next_retry_at=NULL,
                        lease_owner=$1, lease_expires_at=NOW()+INTERVAL '3 minutes',
                        heartbeat_at=NOW(), started_at=COALESCE(started_at,NOW()), updated_at=NOW()
                    FROM candidate WHERE job.id=candidate.id
                    RETURNING job.*
                    """,
                    self.worker_id,
                )

    @staticmethod
    def multipart_identity(caption: str, code: str | None) -> str:
        # Code alone is not a safe identity: the same code can have different
        # editions/titles in one source channel. Keep the normalized title too.
        clean_title = re.sub(r"[^a-zA-Z0-9]+", " ", PART_PATTERN.sub("", caption)).strip().lower()
        identity = f"{(code or '').upper()}|{clean_title}"
        return identity[:240]

    async def resolve_part_group_key(
        self, connection: asyncpg.Connection, source_chat_id: str,
        identity_key: str, part_number: int, source_message_id: int,
    ) -> str:
        # Part 1 starts a distinct upload instance. Later parts join the newest
        # matching instance that does not already contain that part number.
        if part_number == 1:
            group_key = f"{identity_key[:150]}|m{source_message_id}"[:180]
            await connection.execute(
                """
                INSERT INTO public.media_part_groups
                  (source_chat_id,group_key,identity_key,anchor_message_id,part_count,updated_at)
                VALUES($1,$2,$3,$4,0,NOW())
                ON CONFLICT(source_chat_id,group_key) DO NOTHING
                """, source_chat_id, group_key, identity_key, source_message_id,
            )
            return group_key
        candidate = await connection.fetchval(
            """
            SELECT g.group_key
            FROM public.media_part_groups g
            WHERE g.source_chat_id=$1 AND g.identity_key=$2
              AND NOT EXISTS (
                SELECT 1 FROM public.media_source_refs r
                WHERE r.source_chat_id=g.source_chat_id
                  AND r.part_group_key=g.group_key AND r.part_number=$3
              )
            ORDER BY g.anchor_message_id DESC NULLS LAST
            LIMIT 1
            """, source_chat_id, identity_key, part_number,
        )
        if candidate:
            return str(candidate)
        # Out-of-order/orphan part: keep it isolated rather than merging it
        # into another release. A later reindex can reconcile it safely.
        return f"{identity_key[:145]}|orphan{source_message_id}"[:180]

    async def store_forwarded_media(self, source_chat_id: str, message: dict[str, Any]) -> None:
        assert self.pool
        origin = message.get("forward_origin") or {}
        if origin.get("type") != "channel":
            return
        source_message_id = origin.get("message_id")
        origin_chat = origin.get("chat") or {}
        canonical_chat_id = str(origin_chat.get("id") or source_chat_id)
        media = media_payload(message)
        caption = str(message.get("caption") or message.get("text") or "")
        if not source_message_id or (not media and not caption):
            return
        # Persist text-only posts too, so repeat scans can deduplicate them.
        media_type, item = media if media else ("other", {})
        code_match = CODE_PATTERN.search(caption)
        part_match = PART_PATTERN.search(caption)
        part_number = int(part_match.group(1)) if part_match else None
        part_total = int(part_match.group(2)) if part_match and part_match.group(2) else None
        identity_key = self.multipart_identity(caption, code_match.group(0) if code_match else None) if part_number else None
        metadata = {
            "bot_api": True,
            "source_message_id": int(source_message_id),
            "dump_message_id": int(message["message_id"]),
            "dump_chat_id": str(message.get("chat", {}).get("id") or self.dump_chat_id),
            "source_channel_title": origin_chat.get("title"),
            "source_channel_username": origin_chat.get("username"),
        }
        async with self.pool.acquire() as connection:
            part_key = await self.resolve_part_group_key(
                connection, canonical_chat_id, identity_key, part_number, int(source_message_id)
            ) if part_number and identity_key else None
            inserted = await connection.fetchval(
                """
                INSERT INTO public.media_source_refs (
                  source_chat_id,source_message_id,media_type,code,caption,media_group_id,
                  file_unique_id,mime_type,file_size,message_date,metadata,
                  part_group_key,part_number,part_total
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)
                ON CONFLICT(source_chat_id,source_message_id) DO UPDATE SET
                  media_type=EXCLUDED.media_type,
                  code=COALESCE(EXCLUDED.code,public.media_source_refs.code),
                  caption=COALESCE(EXCLUDED.caption,public.media_source_refs.caption),
                  media_group_id=COALESCE(EXCLUDED.media_group_id,public.media_source_refs.media_group_id),
                  file_unique_id=COALESCE(EXCLUDED.file_unique_id,public.media_source_refs.file_unique_id),
                  mime_type=COALESCE(EXCLUDED.mime_type,public.media_source_refs.mime_type),
                  file_size=COALESCE(EXCLUDED.file_size,public.media_source_refs.file_size),
                  message_date=COALESCE(EXCLUDED.message_date,public.media_source_refs.message_date),
                  metadata=public.media_source_refs.metadata || EXCLUDED.metadata,
                  updated_at=NOW()
                RETURNING id
                """,
                canonical_chat_id, int(source_message_id), media_type,
                code_match.group(0).upper() if code_match else None,
                caption[:20000] or None, message.get("media_group_id"),
                item.get("file_unique_id"), item.get("mime_type"), item.get("file_size"),
                unix_datetime(origin.get("date")), json.dumps(metadata),
                part_key[:180] if part_key else None, part_number, part_total,
            )
            if inserted and item.get("file_id"):
                await connection.execute(
                    """
                    INSERT INTO public.media_bot_refs
                      (media_source_ref_id,bot_id,bot_username,bot_role,file_id,file_unique_id)
                    VALUES($1,$2,$3,'controller',$4,$5)
                    ON CONFLICT(media_source_ref_id,bot_id) DO UPDATE SET
                      file_id=EXCLUDED.file_id,file_unique_id=EXCLUDED.file_unique_id,updated_at=NOW()
                    """,
                    inserted, self.bot_id, self.bot_username or None,
                    item.get("file_id"), item.get("file_unique_id"),
                )
            if inserted and part_key:
                await connection.execute(
                    """
                    INSERT INTO public.media_part_groups(source_chat_id,group_key,identity_key,title,expected_parts,part_count,updated_at)
                    VALUES($1,$2,$3,$4,$5,
                      (SELECT COUNT(*) FROM public.media_source_refs WHERE source_chat_id=$1 AND part_group_key=$2),NOW())
                    ON CONFLICT(source_chat_id,group_key) DO UPDATE SET
                      title=COALESCE(EXCLUDED.title,public.media_part_groups.title),
                      expected_parts=GREATEST(COALESCE(public.media_part_groups.expected_parts,0),COALESCE(EXCLUDED.expected_parts,0)),
                      part_count=(SELECT COUNT(*) FROM public.media_source_refs WHERE source_chat_id=$1 AND part_group_key=$2),
                      updated_at=NOW()
                    """,
                    canonical_chat_id, part_key[:180], identity_key, caption[:180] if caption else None, part_total,
                )

    async def existing_source_message_ids(self, source_chat_id: str, message_ids: list[int]) -> set[int]:
        """Return source IDs already indexed, including text-only posts."""
        assert self.pool
        if not message_ids:
            return set()
        rows = await self.pool.fetch(
            """
            SELECT source_message_id
            FROM public.media_source_refs
            WHERE source_chat_id=$1 AND source_message_id = ANY($2::bigint[])
            """,
            source_chat_id, message_ids,
        )
        return {int(row["source_message_id"]) for row in rows}

    async def repair_existing_part_metadata(self, source_chat_id: str, message_ids: list[int]) -> int:
        """Rebuild multipart fields in message order, preserving upload boundaries."""
        assert self.pool
        if not message_ids:
            return 0
        rows = await self.pool.fetch(
            """
            SELECT id,source_message_id,caption,code FROM public.media_source_refs
            WHERE source_chat_id=$1 AND source_message_id = ANY($2::bigint[])
            ORDER BY source_message_id ASC
            """, source_chat_id, message_ids,
        )
        repaired = 0
        async with self.pool.acquire() as connection:
            for row in rows:
                caption = str(row["caption"] or "")
                part_match = PART_PATTERN.search(caption)
                if not part_match:
                    continue
                code_match = CODE_PATTERN.search(caption)
                code = code_match.group(0).upper() if code_match else row["code"]
                part_number = int(part_match.group(1))
                part_total = int(part_match.group(2)) if part_match.group(2) else None
                identity_key = self.multipart_identity(caption, code)
                group_key = await self.resolve_part_group_key(
                    connection, source_chat_id, identity_key, part_number, int(row["source_message_id"])
                )
                await connection.execute(
                    """
                    UPDATE public.media_source_refs
                    SET part_group_key=$2,part_number=$3,part_total=$4,
                        code=COALESCE($5,code),updated_at=NOW()
                    WHERE id=$1
                    """, row["id"], group_key, part_number, part_total, code,
                )
                await connection.execute(
                    """
                    INSERT INTO public.media_part_groups
                      (source_chat_id,group_key,identity_key,title,expected_parts,part_count,updated_at)
                    VALUES($1,$2,$3,$4,$5,
                      (SELECT COUNT(*) FROM public.media_source_refs WHERE source_chat_id=$1 AND part_group_key=$2),NOW())
                    ON CONFLICT(source_chat_id,group_key) DO UPDATE SET
                      title=COALESCE(EXCLUDED.title,public.media_part_groups.title),
                      expected_parts=GREATEST(COALESCE(public.media_part_groups.expected_parts,0),COALESCE(EXCLUDED.expected_parts,0)),
                      part_count=(SELECT COUNT(*) FROM public.media_source_refs WHERE source_chat_id=$1 AND part_group_key=$2),
                      updated_at=NOW()
                    """, source_chat_id, group_key, identity_key, caption[:180] or None, part_total,
                )
                repaired += 1
            # Old grouping keys can become empty after a legacy row is repaired.
            await connection.execute(
                """
                DELETE FROM public.media_part_groups g
                WHERE g.source_chat_id=$1
                  AND NOT EXISTS (
                    SELECT 1 FROM public.media_source_refs r
                    WHERE r.source_chat_id=g.source_chat_id
                      AND r.part_group_key=g.group_key
                  )
                """, source_chat_id,
            )
        return repaired

    async def update_progress(
        self, job: asyncpg.Record, next_message_id: int,
        scanned: int, forwarded: int, skipped: int, failed: int, duplicates: int,
    ) -> str:
        assert self.pool
        async with self.pool.acquire() as connection:
            async with connection.transaction():
                state = await connection.fetchrow(
                    """
                    UPDATE public.historical_index_jobs
                    SET last_processed_message_id=$2,
                        scanned_count=scanned_count+$3,
                        indexed_count=indexed_count+$4,
                        skipped_count=skipped_count+$5,
                        failed_count=failed_count+$6,
                        duplicate_count=duplicate_count+$7,
                        heartbeat_at=NOW(),lease_expires_at=NOW()+INTERVAL '3 minutes',
                        updated_at=NOW()
                    WHERE id=$1 AND lease_owner=$8
                    RETURNING status,cancel_requested
                    """,
                    job["id"], next_message_id, scanned, forwarded, skipped, failed, duplicates, self.worker_id,
                )
                if not state:
                    return "lost"
                await connection.execute(
                    """
                    INSERT INTO public.historical_index_checkpoints(job_id,source_id,last_message_id,updated_at)
                    VALUES($1,$2,$3,NOW())
                    ON CONFLICT(job_id) DO UPDATE SET last_message_id=EXCLUDED.last_message_id,updated_at=NOW()
                    """,
                    job["id"], job["source_id"], next_message_id,
                )
                await connection.execute(
                    "UPDATE public.index_sources SET last_scanned_message_id=GREATEST(last_scanned_message_id,$2),updated_at=NOW() WHERE id=$1",
                    job["source_id"], next_message_id,
                )
                if state["cancel_requested"]:
                    return "cancel"
                return str(state["status"])

    def admin_chat_ids(self) -> list[str]:
        return list(dict.fromkeys(
            value.strip() for value in os.environ.get("ADMIN_IDS", "").split(",") if value.strip()
        ))

    async def start_progress_notifications(self, job: asyncpg.Record, anchor: int) -> None:
        self.progress_messages = []
        self.progress_task = None
        self.progress_state = {
            "job_id": int(job["id"]),
            "source_chat_id": str(job["source_chat_id"]),
            "anchor": anchor,
            "current_message_id": int(job["last_processed_message_id"] or 0),
            "status": "Running",
            "detail": "Preparing first batch",
        }
        text = await self.render_progress_text()
        for chat_id in self.admin_chat_ids():
            try:
                sent = await self.api_call("sendMessage", {
                    "chat_id": chat_id,
                    "text": text,
                    "disable_web_page_preview": True,
                    "reply_markup": {
                        "inline_keyboard": [[{
                            "text": "❌ Cancel this job",
                            "callback_data": f"admin:history:cancel:{int(job['id'])}",
                        }]],
                    },
                })
                self.progress_messages.append({
                    "chat_id": chat_id, "message_id": int(sent["message_id"]),
                })
            except Exception as exc:
                LOG.warning("Could not start historical progress notification for %s: %s", chat_id, exc)
        if self.progress_messages:
            self.progress_task = asyncio.create_task(self.progress_notification_loop())

    async def render_progress_text(self) -> str:
        assert self.pool
        job_id = int(self.progress_state["job_id"])
        row = await self.pool.fetchrow(
            """
            SELECT scanned_count,indexed_count,skipped_count,failed_count,duplicate_count,
                   last_processed_message_id,status
            FROM public.historical_index_jobs WHERE id=$1
            """, job_id,
        )
        if not row:
            return f"Historical indexing\nJob: #{job_id}\nStatus: {self.progress_state.get('status', 'Unknown')}"
        anchor = max(1, int(self.progress_state.get("anchor") or 1))
        current_id = int(self.progress_state.get("current_message_id") or row["last_processed_message_id"] or 0)
        percent = min(100.0, max(0.0, current_id / anchor * 100))
        detail = str(self.progress_state.get("detail") or "Scanning channel")
        status = str(self.progress_state.get("status") or row["status"])
        return (
            "🗂 Historical Indexer\n"
            f"Job: #{job_id}\n"
            f"Status: {status}\n"
            f"Progress: {percent:.1f}% ({current_id:,} / {anchor:,} message IDs)\n"
            f"Videos indexed: {int(row['indexed_count'] or 0):,}\n"
            f"Duplicates skipped: {int(row['duplicate_count'] or 0):,}\n"
            f"Unavailable: {int(row['skipped_count'] or 0):,}\n"
            f"Errors: {int(row['failed_count'] or 0):,}\n"
            f"Checkpoint: {int(row['last_processed_message_id'] or 0):,}\n"
            f"Current: {current_id:,}\n"
            f"Activity: {detail}\n"
            "Auto-refresh: every 10 seconds"
        )

    async def edit_progress_notifications(self) -> None:
        if not self.progress_messages:
            return
        try:
            text = await self.render_progress_text()
        except Exception:
            LOG.exception("Could not render historical indexer progress")
            return
        for item in list(self.progress_messages):
            try:
                await self.api_call("editMessageText", {
                    "chat_id": item["chat_id"],
                    "message_id": item["message_id"],
                    "text": text,
                    "disable_web_page_preview": True,
                })
            except BotApiError as exc:
                if "message is not modified" not in str(exc).lower():
                    LOG.warning("Could not edit historical progress message: %s", exc)
            except Exception as exc:
                LOG.warning("Could not edit historical progress message: %s", exc)

    async def progress_notification_loop(self) -> None:
        try:
            while True:
                await asyncio.sleep(10)
                await self.edit_progress_notifications()
        except asyncio.CancelledError:
            raise

    async def finish_progress_notifications(self, status: str, detail: str = "") -> None:
        self.progress_state["status"] = status
        if detail:
            self.progress_state["detail"] = detail
        if self.progress_task:
            self.progress_task.cancel()
            try:
                await self.progress_task
            except asyncio.CancelledError:
                pass
            self.progress_task = None
        await self.edit_progress_notifications()

    async def process_job(self, job: asyncpg.Record) -> None:
        assert self.pool
        job_id = int(job["id"])
        source_chat_id = str(job["source_chat_id"])
        anchor = int(job["end_message_id"] or 0)
        checkpoint = int(job["last_processed_message_id"] or 0)
        cursor = checkpoint + 1 if checkpoint > 0 else 1
        if anchor < 1:
            await self.fail_job(job_id, "This job has no forwarded channel post as its starting point. Re-add it by forwarding a recent post.")
            return
        if cursor > anchor:
            await self.finish_job(job_id, "completed")
            return

        LOG.info("Bot API historical job started | job_id=%s | source=%s | anchor=%s | dump=%s",
                 job_id, source_chat_id, anchor, self.dump_chat_id)
        try:
            # A bot must be an administrator in the source channel to read its history.
            await self.api_call("getChat", {"chat_id": source_chat_id})
            source_member = await self.api_call("getChatMember", {"chat_id": source_chat_id, "user_id": self.bot_id})
            if source_member.get("status") not in ("administrator", "creator"):
                raise RuntimeError("The Admin Bot must be an administrator in the source channel before forwarding history.")
            await self.start_progress_notifications(job, anchor)
            while cursor <= anchor and not self.stop_event.is_set():
                lower = cursor
                upper = min(anchor, cursor + self.batch_size - 1)
                message_ids = list(range(lower, upper + 1))
                existing_ids = await self.existing_source_message_ids(source_chat_id, message_ids)
                repaired = await self.repair_existing_part_metadata(source_chat_id, message_ids)
                missing_ids = [message_id for message_id in message_ids if message_id not in existing_ids]
                sent = 0
                unavailable = 0

                # Never burst-forward a multi-message batch into the dump channel.
                # One message per API call with a conservative per-message interval.
                for message_id in missing_ids:
                    self.progress_state["current_message_id"] = message_id
                    self.progress_state["detail"] = f"Forwarding source post {message_id:,}"
                    try:
                        forwarded_message = await self.api_call(
                            "forwardMessage",
                            {
                                "chat_id": self.dump_chat_id,
                                "from_chat_id": source_chat_id,
                                "message_id": message_id,
                                "disable_notification": True,
                            },
                        )
                        if isinstance(forwarded_message, dict):
                            await self.store_forwarded_media(source_chat_id, forwarded_message)
                            sent += 1
                        else:
                            unavailable += 1
                    except BotApiError as single_error:
                        description = str(single_error).lower()
                        if single_error.error_code == 400 and any(term in description for term in (
                            "message to forward not found", "message can't be forwarded",
                            "message_id_invalid", "message identifier is not specified",
                            "protected content",
                        )):
                            unavailable += 1
                            LOG.info("Skipping unavailable source post | message_id=%s | %s", message_id, single_error)
                        else:
                            raise
                    # api_call honors Telegram's retry_after on 429 responses.
                    # This keeps normal traffic below ~19 forwarded posts/minute.
                    await asyncio.sleep(self.forward_delay)

                scanned = len(message_ids)
                duplicates = len(existing_ids)
                skipped = unavailable
                next_cursor = upper
                state = await self.update_progress(job, next_cursor, scanned, sent, skipped, 0, duplicates)
                self.progress_state["current_message_id"] = next_cursor
                self.progress_state["detail"] = (
                    f"Batch {lower:,}–{upper:,} complete · {sent:,} new forwards · "
                    f"{duplicates:,} already indexed"
                )
                LOG.info(
                    "Historical batch complete | job_id=%s | range=%s..%s | existing=%s | forwarded=%s | unavailable=%s | repaired_parts=%s | delay=%.1fs",
                    job_id, lower, upper, duplicates, sent, unavailable, repaired, self.forward_delay,
                )
                cursor = upper + 1
                if state == "cancel":
                    await self.finish_job(job_id, "cancelled")
                    await self.finish_progress_notifications("Cancelled", "Cancellation requested")
                    return
                if state == "paused":
                    await self.release_job(job_id)
                    await self.finish_progress_notifications("Paused", "Paused by admin; checkpoint saved")
                    return
                if state != "running":
                    return

            if self.stop_event.is_set():
                await self.release_job(job_id)
                await self.finish_progress_notifications("Paused", "Worker stopped; checkpoint saved for resume")
                return
            await self.finish_job(job_id, "completed")
            LOG.info("Bot API historical job completed | job_id=%s", job_id)
            await self.finish_progress_notifications("Completed", "Historical indexing finished successfully")
        except Exception as exc:
            LOG.exception("Bot API historical job failed | job_id=%s", job_id)
            await self.fail_job(job_id, str(exc)[:2000])
            await self.finish_progress_notifications("Failed", str(exc)[:500])
            if not self.progress_messages:
                await self.notify_admins(
                    f"❌ Historical forwarding failed\nJob: #{job_id}\nSource: {source_chat_id}\nError: {str(exc)[:900]}"
                )

    async def release_job(self, job_id: int) -> None:
        assert self.pool
        await self.pool.execute(
            "UPDATE public.historical_index_jobs SET lease_owner=NULL,lease_expires_at=NULL,heartbeat_at=NOW(),updated_at=NOW() WHERE id=$1 AND lease_owner=$2",
            job_id, self.worker_id,
        )

    async def finish_job(self, job_id: int, status: str) -> None:
        assert self.pool
        await self.pool.execute(
            """
            UPDATE public.historical_index_jobs
            SET status=$2,lease_owner=NULL,lease_expires_at=NULL,finished_at=NOW(),updated_at=NOW()
            WHERE id=$1 AND lease_owner=$3
            """,
            job_id, status, self.worker_id,
        )
        if status == "completed":
            await self.pool.execute(
                "UPDATE public.index_sources SET last_scan_completed_at=NOW(),updated_at=NOW() WHERE id=(SELECT source_id FROM public.historical_index_jobs WHERE id=$1)",
                job_id,
            )

    async def fail_job(self, job_id: int, error: str) -> None:
        assert self.pool
        await self.pool.execute(
            """
            UPDATE public.historical_index_jobs
            SET status=CASE WHEN attempt_count<max_attempts THEN 'queued' ELSE 'failed' END,
                error=$2,lease_owner=NULL,lease_expires_at=NULL,
                next_retry_at=CASE WHEN attempt_count<max_attempts
                  THEN NOW()+make_interval(secs=>LEAST(300,15*power(2,GREATEST(attempt_count-1,0)))::integer)
                  ELSE NULL END,
                finished_at=CASE WHEN attempt_count<max_attempts THEN NULL ELSE NOW() END,
                updated_at=NOW()
            WHERE id=$1 AND lease_owner=$3
            """,
            job_id, error, self.worker_id,
        )

    async def notify_admins(self, message: str) -> None:
        recipients = os.environ.get("ADMIN_IDS", "").split(",")
        for recipient in recipients:
            chat_id = recipient.strip()
            if not chat_id:
                continue
            try:
                await self.api_call("sendMessage", {
                    "chat_id": chat_id,
                    "text": message[:3900],
                    "disable_web_page_preview": True,
                })
            except Exception as exc:
                LOG.warning("Could not notify admin %s: %s", chat_id, exc)

    async def refresh_runtime_settings(self) -> None:
        assert self.pool
        now = asyncio.get_running_loop().time()
        if now - self.last_settings_refresh < 30:
            return
        self.last_settings_refresh = now
        rows = await self.pool.fetch(
            "SELECT key,value FROM public.bot_settings WHERE key IN ('historical_indexer_batch_size','historical_indexer_poll_interval')"
        )
        for row in rows:
            try:
                value = int(str(row["value"]).strip('"'))
            except (TypeError, ValueError):
                continue
            if row["key"] == "historical_indexer_batch_size":
                self.batch_size = min(max(value, 1), 25)
            elif row["key"] == "historical_indexer_poll_interval":
                self.poll_interval = min(max(value, 2), 30)

    async def run(self) -> None:
        try:
            await self.start()
            LOG.info("Bot API historical indexer ready | worker_id=%s", self.worker_id)
            while not self.stop_event.is_set():
                if await self.indexing_enabled():
                    await self.refresh_runtime_settings()
                    job = await self.claim_job()
                    if job:
                        await self.process_job(job)
                        continue
                try:
                    await asyncio.wait_for(self.stop_event.wait(), timeout=self.poll_interval)
                except asyncio.TimeoutError:
                    pass
        finally:
            await self.stop()


async def main() -> None:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    worker = HistoricalIndexer()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, worker.stop_event.set)
        except NotImplementedError:
            pass
    await worker.run()


if __name__ == "__main__":
    asyncio.run(main())
