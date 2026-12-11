import { getSupabase } from '../database/supabase.ts';
import { getSetting, setSetting } from './settings.ts';

const CONTROL_KEY = 'historical_indexer_enabled';

export interface HistoricalIndexerStatus {
  enabled: boolean;
  queued: number;
  running: number;
  paused: number;
  completed: number;
  failed: number;
  cancelled: number;
  total: number;
}

export async function getHistoricalIndexerStatus(): Promise<HistoricalIndexerStatus> {
  const supabase = getSupabase();
  const enabled = await getSetting<boolean>(CONTROL_KEY, false);
  const statuses = ['queued', 'running', 'paused', 'completed', 'failed', 'cancelled'] as const;
  const counts = await Promise.all(statuses.map(async (status) => {
    const { count, error } = await supabase
      .from('historical_index_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('status', status);
    if (error) throw new Error(`Failed counting historical ${status} jobs: ${error.message}`);
    return count ?? 0;
  }));
  const [queued, running, paused, completed, failed, cancelled] = counts;
  return { enabled, queued, running, paused, completed, failed, cancelled, total: counts.reduce((sum, value) => sum + value, 0) };
}

export async function startHistoricalIndexer(): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase
    .from('historical_index_jobs')
    .update({ status: 'queued', lease_owner: null, lease_expires_at: null, updated_at: new Date().toISOString() })
    .eq('status', 'paused');
  if (error) throw new Error(`Failed resuming historical jobs: ${error.message}`);
  await setSetting(CONTROL_KEY, true);
}

export async function pauseHistoricalIndexer(): Promise<void> {
  const supabase = getSupabase();
  await setSetting(CONTROL_KEY, false);
  // The worker observes this status at its next checkpoint and releases its lease.
  const { error } = await supabase
    .from('historical_index_jobs')
    .update({ status: 'paused', updated_at: new Date().toISOString() })
    .eq('status', 'running');
  if (error) throw new Error(`Failed pausing historical jobs: ${error.message}`);
}

export async function cancelHistoricalIndexer(jobId?: number): Promise<{ cancelled: number; stopping: number }> {
  const supabase = getSupabase();
  const now = new Date().toISOString();
  let queuedQuery = supabase.from('historical_index_jobs')
    .update({ status: 'cancelled', cancel_requested: true, lease_owner: null, lease_expires_at: null, finished_at: now, updated_at: now })
    .in('status', ['queued', 'paused']);
  let runningQuery = supabase.from('historical_index_jobs')
    .update({ cancel_requested: true, updated_at: now })
    .eq('status', 'running');
  if (jobId !== undefined) {
    queuedQuery = queuedQuery.eq('id', jobId);
    runningQuery = runningQuery.eq('id', jobId);
  }
  const [queued, running] = await Promise.all([queuedQuery.select('id'), runningQuery.select('id')]);
  if (queued.error) throw new Error(`Failed cancelling queued historical jobs: ${queued.error.message}`);
  if (running.error) throw new Error(`Failed stopping running historical jobs: ${running.error.message}`);
  return { cancelled: queued.data?.length ?? 0, stopping: running.data?.length ?? 0 };
}

export async function resumeHistoricalIndexer(): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase
    .from('historical_index_jobs')
    .update({
      status: 'queued',
      lease_owner: null,
      lease_expires_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('status', 'paused');
  if (error) throw new Error(`Failed resuming historical jobs: ${error.message}`);
  await setSetting(CONTROL_KEY, true);
}


export interface RecentHistoricalJob {
  id: number;
  source_chat_id: string;
  status: string;
  scanned_count: number;
  indexed_count: number;
  failed_count: number;
  duplicate_count: number;
  skipped_count: number;
  last_processed_message_id: number;
  end_message_id: number | null;
  cancel_requested: boolean;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export async function listRecentHistoricalJobs(limit = 5): Promise<RecentHistoricalJob[]> {
  const { data, error } = await getSupabase()
    .from('historical_index_jobs')
    .select('id, source_chat_id, status, scanned_count, indexed_count, failed_count, duplicate_count, skipped_count, last_processed_message_id, end_message_id, cancel_requested, error, created_at, updated_at')
    .order('created_at', { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 20));
  if (error) throw new Error(`Failed loading recent historical jobs: ${error.message}`);
  return (data || []) as RecentHistoricalJob[];
}

export interface HistoricalSource {
  id: string;
  source_chat_id: string;
  source_username: string | null;
  title: string | null;
  is_active: boolean;
}

export async function listHistoricalSources(limit = 10): Promise<HistoricalSource[]> {
  const { data, error } = await getSupabase()
    .from('index_sources')
    .select('id, source_chat_id, source_username, title, is_active')
    .order('created_at', { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 25));
  if (error) throw new Error(`Failed loading historical sources: ${error.message}`);
  return (data || []) as HistoricalSource[];
}

export async function enqueueExistingHistoricalSource(sourceId: string, requestedBy: number): Promise<{ source: HistoricalSource; jobId: number; alreadyQueued: boolean }> {
  const supabase = getSupabase();
  const { data: sourceData, error: sourceError } = await supabase
    .from('index_sources')
    .select('id, source_chat_id, source_username, title, is_active')
    .eq('id', sourceId)
    .single();
  if (sourceError || !sourceData) throw new Error(`Could not load selected source: ${sourceError?.message || 'not found'}`);
  const source = sourceData as HistoricalSource;
  if (!source.is_active) {
    const { error } = await supabase.from('index_sources').update({ is_active: true }).eq('id', source.id);
    if (error) throw new Error(`Could not activate source: ${error.message}`);
    source.is_active = true;
  }
  const { data: activeJob, error: activeError } = await supabase
    .from('historical_index_jobs').select('id')
    .eq('source_id', source.id).in('status', ['queued', 'running', 'paused'])
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (activeError) throw new Error(`Could not check active jobs: ${activeError.message}`);
  if (activeJob) return { source, jobId: Number(activeJob.id), alreadyQueued: true };
  const { data: job, error: jobError } = await supabase
    .from('historical_index_jobs')
    .insert({
      source_id: source.id, source_chat_id: source.source_chat_id, status: 'queued',
      media_mode: 'all', start_message_id: null, end_message_id: null, requested_by: requestedBy,
    }).select('id').single();
  if (jobError) throw new Error(`Could not queue selected source: ${jobError.message}`);
  return { source, jobId: Number(job.id), alreadyQueued: false };
}

export async function enqueueHistoricalSource(input: string, requestedBy: number): Promise<{ source: HistoricalSource; jobId: number; alreadyQueued: boolean }> {
  const supabase = getSupabase();
  const raw = input.trim();
  let candidate = raw.trim();
  candidate = candidate.replace(/^https?:/i, '');
  if (candidate.startsWith('//')) candidate = candidate.slice(2);
  if (candidate.toLowerCase().startsWith('www.t.me/')) candidate = candidate.slice(9);
  else if (candidate.toLowerCase().startsWith('t.me/')) candidate = candidate.slice(5);
  const username = candidate.replace(/^@/, '').split('/')[0];
  const isUsername = /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(username) && !/^-?\d+$/.test(username);
  const sourceChatId = isUsername ? username : raw;
  if (!isUsername && !/^-100\d{5,}$/.test(sourceChatId)) {
    throw new Error('Send a public @username / t.me link or a numeric channel ID like -1001234567890.');
  }

  const { data: existingSource, error: lookupError } = await supabase
    .from('index_sources')
    .select('id, source_chat_id, source_username, title, is_active')
    .eq('source_chat_id', sourceChatId)
    .maybeSingle();
  if (lookupError) throw new Error(`Failed checking source: ${lookupError.message}`);

  let source = existingSource as HistoricalSource | null;
  if (!source) {
    const { data, error } = await supabase
      .from('index_sources')
      .insert({
        source_chat_id: sourceChatId,
        source_username: isUsername ? username : null,
        title: isUsername ? `@${username}` : sourceChatId,
        is_active: true,
        media_mode: 'all',
        created_by: requestedBy,
      })
      .select('id, source_chat_id, source_username, title, is_active')
      .single();
    if (error) throw new Error(`Failed adding source channel: ${error.message}`);
    source = data as HistoricalSource;
  } else if (!source.is_active) {
    const { error } = await supabase.from('index_sources').update({ is_active: true }).eq('id', source.id);
    if (error) throw new Error(`Failed activating source: ${error.message}`);
    source.is_active = true;
  }

  const { data: activeJob, error: activeError } = await supabase
    .from('historical_index_jobs')
    .select('id')
    .eq('source_id', source.id)
    .in('status', ['queued', 'running', 'paused'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (activeError) throw new Error(`Failed checking existing source jobs: ${activeError.message}`);
  if (activeJob) return { source, jobId: Number(activeJob.id), alreadyQueued: true };

  const { data: job, error: jobError } = await supabase
    .from('historical_index_jobs')
    .insert({
      source_id: source.id,
      source_chat_id: sourceChatId,
      status: 'queued',
      media_mode: 'all',
      start_message_id: null,
      end_message_id: null,
      requested_by: requestedBy,
    })
    .select('id')
    .single();
  if (jobError) throw new Error(`Failed creating historical indexing job: ${jobError.message}`);
  return { source, jobId: Number(job.id), alreadyQueued: false };
}


/**
 * Queue a Bot API historical import from a channel post explicitly forwarded
 * by an administrator. The anchor message is included; the worker walks IDs
 * backwards from this message and forwards available posts to the dump channel.
 */
export async function enqueueForwardedHistoricalSource(input: {
  sourceChatId: string;
  sourceUsername?: string | null;
  title?: string | null;
  latestMessageId: number;
  requestedBy: number;
}): Promise<{ source: HistoricalSource; jobId: number; alreadyQueued: boolean }> {
  const sourceChatId = String(input.sourceChatId).trim();
  const latestMessageId = Number(input.latestMessageId);
  if (!/^-100\d{5,}$/.test(sourceChatId)) {
    throw new Error('The forwarded post did not contain a valid channel ID.');
  }
  if (!Number.isSafeInteger(latestMessageId) || latestMessageId < 1) {
    throw new Error('The forwarded post did not contain a valid message ID.');
  }

  const supabase = getSupabase();
  const { data: existing, error: lookupError } = await supabase
    .from('index_sources')
    .select('id, source_chat_id, source_username, title, is_active')
    .eq('source_chat_id', sourceChatId)
    .maybeSingle();
  if (lookupError) throw new Error(`Failed checking source channel: ${lookupError.message}`);

  let source = existing as HistoricalSource | null;
  if (!source) {
    const { data, error } = await supabase
      .from('index_sources')
      .insert({
        source_chat_id: sourceChatId,
        source_username: input.sourceUsername || null,
        title: input.title || input.sourceUsername || sourceChatId,
        is_active: true,
        media_mode: 'all',
        created_by: input.requestedBy,
      })
      .select('id, source_chat_id, source_username, title, is_active')
      .single();
    if (error) throw new Error(`Failed adding forwarded source: ${error.message}`);
    source = data as HistoricalSource;
  } else {
    const { error } = await supabase
      .from('index_sources')
      .update({
        is_active: true,
        source_username: input.sourceUsername || source.source_username,
        title: input.title || source.title,
        updated_at: new Date().toISOString(),
      })
      .eq('id', source.id);
    if (error) throw new Error(`Failed updating source channel: ${error.message}`);
    source = {
      ...source,
      is_active: true,
      source_username: input.sourceUsername || source.source_username,
      title: input.title || source.title,
    };
  }

  const { data: activeJob, error: activeError } = await supabase
    .from('historical_index_jobs')
    .select('id, end_message_id, status')
    .eq('source_id', source.id)
    .in('status', ['queued', 'running', 'paused'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (activeError) throw new Error(`Failed checking active channel jobs: ${activeError.message}`);
  if (activeJob) {
    // Repair legacy queued/paused jobs created without a forwarded-post anchor.
    // The worker cannot process these jobs, so attach the freshly forwarded ID
    // rather than returning "already queued" and leaving the source stuck.
    if (activeJob.end_message_id == null && activeJob.status !== 'running') {
      const { error: repairError } = await supabase
        .from('historical_index_jobs')
        .update({
          end_message_id: latestMessageId,
          last_processed_message_id: 0,
          status: 'queued',
          lease_owner: null,
          lease_expires_at: null,
          error: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', activeJob.id)
        .is('end_message_id', null);
      if (repairError) throw new Error(`Failed repairing unanchored historical job: ${repairError.message}`);
    }
    return { source, jobId: Number(activeJob.id), alreadyQueued: true };
  }

  const { data: job, error: jobError } = await supabase
    .from('historical_index_jobs')
    .insert({
      source_id: source.id,
      source_chat_id: sourceChatId,
      status: 'queued',
      media_mode: 'all',
      start_message_id: null,
      end_message_id: latestMessageId,
      last_processed_message_id: 0,
      requested_by: input.requestedBy,
    })
    .select('id')
    .single();
  if (jobError) throw new Error(`Failed creating forwarded historical job: ${jobError.message}`);
  return { source, jobId: Number(job.id), alreadyQueued: false };
}
