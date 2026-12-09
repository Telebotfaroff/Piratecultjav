import { createHash, randomBytes } from 'node:crypto';
import { getSupabase } from '../database/supabase.ts';

const TOKEN_TTL_MS = 5 * 60 * 1000;

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export async function issueAdminWebLoginToken(adminTelegramId: number): Promise<{ token: string; expiresAt: string }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS).toISOString();
  const supabase = getSupabase();

  // Keep the table bounded without making token issuance depend on cleanup.
  await supabase.from('admin_web_login_tokens').delete().lt('expires_at', new Date().toISOString());

  const { error } = await supabase.from('admin_web_login_tokens').insert({
    token_hash: hashToken(token),
    admin_telegram_id: adminTelegramId,
    expires_at: expiresAt,
  });
  if (error) throw new Error('Could not create website login token: ' + error.message);

  return { token, expiresAt };
}

export async function consumeAdminWebLoginToken(token: string): Promise<number | null> {
  const normalized = token.trim();
  if (!/^[A-Za-z0-9_-]{40,50}$/.test(normalized)) return null;

  const now = new Date().toISOString();
  const { data, error } = await getSupabase()
    .from('admin_web_login_tokens')
    .update({ used_at: now })
    .eq('token_hash', hashToken(normalized))
    .is('used_at', null)
    .gt('expires_at', now)
    .select('admin_telegram_id')
    .maybeSingle();

  if (error) throw new Error('Could not verify website login token: ' + error.message);
  if (!data) return null;
  return Number(data.admin_telegram_id);
}
