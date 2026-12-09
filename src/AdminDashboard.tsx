import React, { useCallback, useEffect, useState } from 'react';

type ApiData = Record<string, any>;
type Tab = 'overview' | 'jobs' | 'broadcast' | 'force-sub' | 'settings';

async function request<T extends ApiData = ApiData>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data as T;
}

const panelClass = 'rounded-2xl border border-slate-800 bg-slate-900/70 p-5';
const inputClass = 'w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-indigo-500';
const buttonClass = 'rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50';

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return <div className={panelClass}><p className="text-xs font-medium uppercase tracking-wider text-slate-500">{label}</p><p className="mt-2 text-3xl font-semibold text-white">{value ?? '—'}</p>{hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}</div>;
}

export default function AdminDashboard() {
  const [authenticated, setAuthenticated] = useState(false);
  const [checking, setChecking] = useState(true);
  const [token, setToken] = useState('');
  const [loginError, setLoginError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>('overview');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState<ApiData | null>(null);
  const [jobs, setJobs] = useState<any[]>([]);
  const [jobCode, setJobCode] = useState('');
  const [broadcast, setBroadcast] = useState('');
  const [broadcastResult, setBroadcastResult] = useState<ApiData | null>(null);
  const [channels, setChannels] = useState<any[]>([]);
  const [channelId, setChannelId] = useState('');
  const [channelTitle, setChannelTitle] = useState('');
  const [inviteLink, setInviteLink] = useState('');
  const [settings, setSettings] = useState<ApiData>({});
  const [settingKey, setSettingKey] = useState('');
  const [settingValue, setSettingValue] = useState('');

  const loadOverview = useCallback(async () => {
    const [nextStatus, nextJobs] = await Promise.all([
      request('/api/status'),
      request('/api/jobs?limit=12'),
    ]);
    setStatus(nextStatus);
    setJobs(nextJobs.jobs || []);
  }, []);

  const loadTab = useCallback(async (selected: Tab) => {
    setError('');
    if (selected === 'overview' || selected === 'jobs') {
      await loadOverview();
    } else if (selected === 'force-sub') {
      const data = await request('/api/force-sub/channels');
      setChannels(data.channels || []);
    } else if (selected === 'settings') {
      const data = await request('/api/settings');
      setSettings(data.settings || {});
    }
  }, [loadOverview]);

  useEffect(() => {
    request('/api/auth/status')
      .then(async data => {
        setAuthenticated(Boolean(data.authenticated));
        if (data.authenticated) await loadTab('overview');
      })
      .catch(err => setError(err instanceof Error ? err.message : 'Could not check session'))
      .finally(() => setChecking(false));
  }, [loadTab]);

  useEffect(() => {
    if (!authenticated) return;
    void loadTab(tab).catch(err => setError(err instanceof Error ? err.message : 'Could not load dashboard data'));
  }, [authenticated, tab, loadTab]);

  const login = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setLoginError('');
    try {
      await request('/api/auth/token-login', { method: 'POST', body: JSON.stringify({ token: token.trim() }) });
      setToken('');
      setAuthenticated(true);
      setTab('overview');
      await loadTab('overview');
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Token verification failed');
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    setBusy(true);
    try { await request('/api/auth/logout', { method: 'POST', body: '{}' }); }
    finally { setAuthenticated(false); setStatus(null); setBusy(false); }
  };

  const createJob = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setNotice(''); setError('');
    try {
      await request('/api/jobs/create', { method: 'POST', body: JSON.stringify({ code: jobCode }) });
      setJobCode(''); setNotice('Index job queued.'); await loadOverview();
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not queue job'); }
    finally { setBusy(false); }
  };

  const retryJob = async (id: number) => {
    setBusy(true); setError(''); setNotice('');
    try { await request('/api/jobs/retry/' + id, { method: 'POST', body: '{}' }); setNotice('Job queued for retry.'); await loadOverview(); }
    catch (err) { setError(err instanceof Error ? err.message : 'Retry failed'); }
    finally { setBusy(false); }
  };

  const sendBroadcast = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(''); setNotice(''); setBroadcastResult(null);
    try {
      const result = await request('/api/broadcast', { method: 'POST', body: JSON.stringify({ message: broadcast }) });
      setBroadcastResult(result); setNotice('Broadcast completed.'); setBroadcast('');
    } catch (err) { setError(err instanceof Error ? err.message : 'Broadcast failed'); }
    finally { setBusy(false); }
  };

  const addChannel = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(''); setNotice('');
    try {
      await request('/api/force-sub/channels', { method: 'POST', body: JSON.stringify({ channelId, title: channelTitle, inviteLink, isActive: true }) });
      setChannelId(''); setChannelTitle(''); setInviteLink(''); setNotice('Force-sub channel saved.');
      const data = await request('/api/force-sub/channels'); setChannels(data.channels || []);
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not save channel'); }
    finally { setBusy(false); }
  };

  const removeChannel = async (id: string) => {
    if (!window.confirm('Remove this force-sub channel?')) return;
    setBusy(true); setError('');
    try {
      await request('/api/force-sub/channels/' + encodeURIComponent(id), { method: 'DELETE' });
      setChannels(current => current.filter(channel => String(channel.id) !== String(id)));
      setNotice('Channel removed.');
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not remove channel'); }
    finally { setBusy(false); }
  };

  const saveSetting = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(''); setNotice('');
    try {
      let value: unknown = settingValue;
      try { value = JSON.parse(settingValue); } catch { /* Keep plain text values as strings. */ }
      await request('/api/settings', { method: 'POST', body: JSON.stringify({ key: settingKey, value }) });
      setSettings(current => ({ ...current, [settingKey]: value }));
      setSettingKey(''); setSettingValue(''); setNotice('Setting saved.');
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not save setting'); }
    finally { setBusy(false); }
  };

  if (checking) return <div className="flex min-h-screen items-center justify-center bg-slate-950 text-slate-400">Checking admin session…</div>;

  if (!authenticated) return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 px-4 text-slate-100">
      <form onSubmit={login} className="w-full max-w-md rounded-3xl border border-slate-800 bg-slate-900/80 p-7 shadow-2xl">
        <div className="mb-6 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-600 font-bold">PJ</div>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-400">Private access</p>
        <h1 className="mt-2 text-2xl font-semibold">Admin Dashboard</h1>
        <p className="mt-2 text-sm leading-6 text-slate-400">Generate a one-time website login token using <code className="text-indigo-300">/webadmin</code> in your Telegram Admin Bot.</p>
        <label className="mt-6 block text-sm font-medium text-slate-300" htmlFor="admin-token">One-time login token</label>
        <input id="admin-token" value={token} onChange={event => setToken(event.target.value)} autoComplete="one-time-code" spellCheck={false} placeholder="Paste your Telegram token" className={inputClass + ' mt-2'} />
        {loginError && <p className="mt-3 text-sm text-rose-400">{loginError}</p>}
        <button className={buttonClass + ' mt-5 w-full'} disabled={busy || !token.trim()}>{busy ? 'Verifying…' : 'Verify and open dashboard'}</button>
        <a href="/" className="mt-5 block text-center text-xs text-slate-500 hover:text-slate-300">← Back to public catalogue</a>
      </form>
    </main>
  );

  const tabs: Array<{ id: Tab; label: string }> = [
    { id: 'overview', label: 'Overview' }, { id: 'jobs', label: 'Index jobs' },
    { id: 'broadcast', label: 'Broadcast' }, { id: 'force-sub', label: 'Force-sub' }, { id: 'settings', label: 'Settings' },
  ];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-4 sm:px-6">
          <div><a href="/" className="text-xs text-slate-500 hover:text-slate-300">← Public catalogue</a><h1 className="mt-1 text-xl font-semibold">PiratecultJAV <span className="text-indigo-400">Admin</span></h1></div>
          <button onClick={logout} disabled={busy} className="rounded-xl border border-slate-700 px-3 py-2 text-sm text-slate-300 hover:bg-slate-900">Sign out</button>
        </div>
      </header>
      <div className="mx-auto grid max-w-7xl gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[210px_1fr]">
        <nav className="flex gap-2 overflow-x-auto lg:block lg:space-y-2">
          {tabs.map(item => <button key={item.id} onClick={() => { setTab(item.id); setNotice(''); setError(''); }} className={'shrink-0 rounded-xl px-4 py-3 text-left text-sm ' + (tab === item.id ? 'bg-indigo-600 font-semibold text-white' : 'border border-slate-800 text-slate-400 hover:bg-slate-900')}>{item.label}</button>)}
        </nav>
        <main className="min-w-0 space-y-5">
          {notice && <div className="rounded-xl border border-emerald-900 bg-emerald-950/40 px-4 py-3 text-sm text-emerald-300">{notice}</div>}
          {error && <div className="rounded-xl border border-rose-900 bg-rose-950/40 px-4 py-3 text-sm text-rose-300">{error}</div>}
          {tab === 'overview' && <>
            <div><h2 className="text-2xl font-semibold">System overview</h2><p className="mt-1 text-sm text-slate-500">Live status from your running service.</p></div>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Catalogued videos" value={status?.counts?.videos?.toLocaleString?.() ?? status?.counts?.videos} />
              <Stat label="Users" value={status?.counts?.users?.toLocaleString?.() ?? status?.counts?.users} />
              <Stat label="Queued jobs" value={status?.counts?.jobs?.queued} />
              <Stat label="Completed jobs" value={status?.counts?.jobs?.completed} />
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <section className={panelClass}><h3 className="font-semibold">Runtime</h3><p className="mt-3 text-sm text-slate-400">Telegram: <b className={status?.bot?.active ? 'text-emerald-400' : 'text-amber-400'}>{status?.bot?.active ? 'Connected' : 'Inactive'}</b></p><p className="mt-2 text-sm text-slate-400">Database: <b className={status?.supabase?.connected ? 'text-emerald-400' : 'text-rose-400'}>{status?.supabase?.connected ? 'Connected' : 'Unavailable'}</b></p><p className="mt-2 text-sm text-slate-400">Uptime: {Math.floor(Number(status?.uptime || 0) / 3600)}h {Math.floor((Number(status?.uptime || 0) % 3600) / 60)}m</p></section>
              <section className={panelClass}><h3 className="font-semibold">Indexer worker</h3><pre className="mt-3 max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs text-slate-400">{JSON.stringify(status?.worker || {}, null, 2)}</pre></section>
            </div>
          </>}
          {tab === 'jobs' && <>
            <div><h2 className="text-2xl font-semibold">Index jobs</h2><p className="mt-1 text-sm text-slate-500">Queue a code for metadata lookup and dump-channel indexing.</p></div>
            <form onSubmit={createJob} className={panelClass + ' flex flex-col gap-3 sm:flex-row'}><input value={jobCode} onChange={event => setJobCode(event.target.value)} placeholder="JAV code, e.g. ADN-001" className={inputClass} /><button className={buttonClass} disabled={busy || !jobCode.trim()}>Queue job</button></form>
            <section className={panelClass}><div className="mb-4 flex items-center justify-between"><h3 className="font-semibold">Recent jobs</h3><button onClick={() => void loadOverview()} className="text-xs text-indigo-400">Refresh</button></div><div className="space-y-2">{jobs.map(job => <div key={job.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-950/70 p-3"><div><p className="font-mono text-sm text-slate-200">{job.code} <span className="ml-2 text-xs text-slate-500">#{job.id}</span></p><p className="mt-1 text-xs text-slate-500">{job.status} · attempts {job.attempts}</p>{job.error && <p className="mt-1 max-w-xl text-xs text-rose-400">{job.error}</p>}</div>{job.status === 'failed' && <button onClick={() => void retryJob(Number(job.id))} disabled={busy} className="rounded-lg border border-slate-700 px-3 py-2 text-xs hover:bg-slate-800">Retry</button>}</div>)}{jobs.length === 0 && <p className="text-sm text-slate-500">No jobs found.</p>}</div></section>
          </>}
          {tab === 'broadcast' && <>
            <div><h2 className="text-2xl font-semibold">User broadcast</h2><p className="mt-1 text-sm text-slate-500">Send a message to registered users through the active controller.</p></div>
            <form onSubmit={sendBroadcast} className={panelClass + ' space-y-3'}><textarea value={broadcast} onChange={event => setBroadcast(event.target.value)} maxLength={4096} rows={7} placeholder="Write your announcement…" className={inputClass + ' resize-y'} /><div className="flex items-center justify-between"><span className="text-xs text-slate-500">{broadcast.length}/4096</span><button className={buttonClass} disabled={busy || !broadcast.trim()}>Send broadcast</button></div></form>
            {broadcastResult && <section className={panelClass}><h3 className="font-semibold">Delivery result</h3><p className="mt-2 text-sm text-slate-400">Total {broadcastResult.total} · Sent {broadcastResult.sent} · Failed {broadcastResult.failed}</p></section>}
          </>}
          {tab === 'force-sub' && <>
            <div><h2 className="text-2xl font-semibold">Force-sub channels</h2><p className="mt-1 text-sm text-slate-500">Manage required channels for bot access.</p></div>
            <form onSubmit={addChannel} className={panelClass + ' grid gap-3 sm:grid-cols-2'}><input value={channelId} onChange={event => setChannelId(event.target.value)} placeholder="Channel ID (e.g. -100…)" className={inputClass} /><input value={channelTitle} onChange={event => setChannelTitle(event.target.value)} placeholder="Channel title" className={inputClass} /><input value={inviteLink} onChange={event => setInviteLink(event.target.value)} placeholder="Invite link (optional)" className={inputClass + ' sm:col-span-2'} /><button className={buttonClass} disabled={busy || !channelId.trim() || !channelTitle.trim()}>Save channel</button></form>
            <section className={panelClass}><h3 className="mb-3 font-semibold">Configured channels</h3><div className="space-y-2">{channels.map(channel => <div key={channel.id} className="flex items-center justify-between gap-3 rounded-xl bg-slate-950/70 p-3"><div><p className="text-sm font-medium">{channel.title}</p><p className="text-xs text-slate-500">{channel.channel_id} · {channel.is_active ? 'Active' : 'Inactive'}</p></div><button onClick={() => void removeChannel(String(channel.id))} disabled={busy} className="text-xs text-rose-400">Remove</button></div>)}{channels.length === 0 && <p className="text-sm text-slate-500">No force-sub channels configured.</p>}</div></section>
          </>}
          {tab === 'settings' && <>
            <div><h2 className="text-2xl font-semibold">Runtime settings</h2><p className="mt-1 text-sm text-slate-500">Read and update settings stored by the service.</p></div>
            <form onSubmit={saveSetting} className={panelClass + ' space-y-3'}><input value={settingKey} onChange={event => setSettingKey(event.target.value)} placeholder="Setting key" className={inputClass} /><textarea value={settingValue} onChange={event => setSettingValue(event.target.value)} rows={3} placeholder='Value (JSON supported, e.g. true or {"enabled":true})' className={inputClass} /><button className={buttonClass} disabled={busy || !settingKey.trim()}>Save setting</button></form>
            <section className={panelClass}><h3 className="mb-3 font-semibold">Current settings</h3><pre className="max-h-[420px] overflow-auto whitespace-pre-wrap break-words text-xs text-slate-400">{JSON.stringify(settings, null, 2)}</pre></section>
          </>}
        </main>
      </div>
    </div>
  );
}
