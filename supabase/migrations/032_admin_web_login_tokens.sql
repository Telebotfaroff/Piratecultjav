-- One-time website admin login tokens issued only by the Telegram Admin Bot.
CREATE TABLE IF NOT EXISTS public.admin_web_login_tokens (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  token_hash TEXT NOT NULL UNIQUE,
  admin_telegram_id BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_web_login_tokens_expiry
  ON public.admin_web_login_tokens (expires_at);

ALTER TABLE public.admin_web_login_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_web_login_tokens FROM anon, authenticated;
GRANT ALL PRIVILEGES ON public.admin_web_login_tokens TO service_role;
