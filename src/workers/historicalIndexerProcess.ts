import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';

export class HistoricalIndexerProcess {
  private child: ChildProcess | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private restartDelayMs = 5_000;
  private workerEnv: NodeJS.ProcessEnv = {};

  start(botToken: string | undefined, dumpChatId: string): void {
    if (process.env.HISTORICAL_INDEXER_ENABLED?.toLowerCase() !== 'true') {
      console.log('[HistoricalIndexer] Disabled. Set HISTORICAL_INDEXER_ENABLED=true to enable Bot API historical forwarding.');
      return;
    }
    if (!process.env.DATABASE_URL?.trim()) {
      console.warn('[HistoricalIndexer] Not started; DATABASE_URL is missing.');
      return;
    }
    if (!botToken?.trim()) {
      console.warn('[HistoricalIndexer] Not started; active controller bot token is unavailable.');
      return;
    }
    this.workerEnv = {
      ...process.env,
      HISTORICAL_INDEXER_BOT_TOKEN: botToken,
      DUMP_CHAT_ID: dumpChatId,
    };
    this.stopped = false;
    this.launch();
  }

  private launch(): void {
    if (this.stopped || this.child) return;
    const bundledVenvPython = '/opt/venv/bin/python';
    const python = existsSync(bundledVenvPython)
      ? bundledVenvPython
      : process.env.PYTHON_BIN || 'python3';
    const script = path.resolve(process.cwd(), 'workers/historical_indexer/main.py');
    console.log(`[HistoricalIndexer] Starting Bot API worker with ${python}.`);

    const child = spawn(python, ['-u', script], {
      cwd: process.cwd(),
      env: this.workerEnv,
      stdio: 'inherit',
    });
    this.child = child;

    child.once('error', (error) => {
      console.error('[HistoricalIndexer] Failed to launch worker:', error.message);
    });
    child.once('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      if (this.stopped) return;
      console.error(`[HistoricalIndexer] Worker exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`);
      this.scheduleRestart();
    });
  }

  private scheduleRestart(): void {
    if (this.stopped || this.restartTimer) return;
    const delay = this.restartDelayMs;
    this.restartDelayMs = Math.min(this.restartDelayMs * 2, 5 * 60_000);
    console.warn(`[HistoricalIndexer] Restarting worker in ${Math.round(delay / 1000)} seconds.`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.launch();
    }, delay);
    this.restartTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.child = null;
      return;
    }
    await new Promise<void>((resolve) => {
      const forceKill = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        resolve();
      }, 10_000);
      forceKill.unref?.();
      child.once('exit', () => {
        clearTimeout(forceKill);
        resolve();
      });
      child.kill('SIGTERM');
    });
    if (this.child === child) this.child = null;
  }
}

export const historicalIndexerProcess = new HistoricalIndexerProcess();
