-- Distinguish multipart editions with the same catalogue code.
-- Each Part 1 anchors a separate upload instance; later parts join the newest
-- matching instance that does not already contain that part number.
ALTER TABLE public.media_part_groups
  ADD COLUMN IF NOT EXISTS identity_key TEXT,
  ADD COLUMN IF NOT EXISTS anchor_message_id BIGINT;

CREATE INDEX IF NOT EXISTS idx_media_part_groups_identity_anchor
  ON public.media_part_groups (source_chat_id, identity_key, anchor_message_id DESC)
  WHERE identity_key IS NOT NULL;

COMMENT ON COLUMN public.media_part_groups.identity_key IS
  'Normalized code plus normalized title; separates different editions sharing a code.';
COMMENT ON COLUMN public.media_part_groups.anchor_message_id IS
  'Source message ID of the Part 1 post that begins this multipart upload instance.';
