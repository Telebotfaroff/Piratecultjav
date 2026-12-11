import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const app = spawn(process.execPath, ['dist-server/server.js'], {
  stdio: 'inherit',
  env: process.env,
});

let worker = null;
let workerRestartTimer = null;
let shuttingDown = false;
let restartDelayMs = 5000;

const activeRole = String(process.env.ACTIVE_BOT || 'primary').trim().toLowerCase();
const controllerToken = process.env.HISTORICAL_INDEXER_BOT_TOKEN ||
  (activeRole === 'backup'
    ? (process.env.BACKUP_BOT_TOKEN || process.env.BOT_TOKEN)
    : (process.env.BOT_TOKEN || process.env.BACKUP_BOT_TOKEN));

const hasIndexerConfig = Boolean(
  process.env.DATABASE_URL &&
  controllerToken &&
  process.env.DUMP_CHAT_ID
);

function startIndexer() {
  if (shuttingDown || !hasIndexerConfig) return;
  console.log('[Supervisor] Starting Bot API historical indexer worker.');
  const venvPython = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
  const python = process.env.PYTHON_BIN || (existsSync(venvPython) ? venvPython : 'python3');
  console.log(`[Supervisor] Using Python interpreter: ${python}`);
  worker = spawn(python, ['-u', 'workers/historical_indexer/main.py'], {
    stdio: 'inherit',
    env: { ...process.env, HISTORICAL_INDEXER_BOT_TOKEN: controllerToken },
  });

  worker.once('error', (error) => {
    console.error('[Supervisor] Historical indexer process failed to spawn:', error);
  });

  worker.once('exit', (code, signal) => {
    worker = null;
    if (shuttingDown) return;
    console.error(
      `[Supervisor] Historical indexer exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`,
    );
    console.log(`[Supervisor] Restarting historical indexer in ${Math.round(restartDelayMs / 1000)}s.`);
    workerRestartTimer = setTimeout(() => {
      workerRestartTimer = null;
      startIndexer();
    }, restartDelayMs);
    restartDelayMs = Math.min(restartDelayMs * 2, 60000);
  });

  worker.once('spawn', () => {
    restartDelayMs = 5000;
  });
}

if (hasIndexerConfig) {
  startIndexer();
} else {
  console.warn(
    '[Supervisor] Historical indexer not started: set DATABASE_URL, BOT_TOKEN (or BACKUP_BOT_TOKEN) and DUMP_CHAT_ID.',
  );
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Supervisor] Received ${signal}; stopping app and indexer.`);
  if (workerRestartTimer) clearTimeout(workerRestartTimer);
  if (worker && !worker.killed) worker.kill('SIGTERM');
  if (!app.killed) app.kill('SIGTERM');
  const forceTimer = setTimeout(() => {
    if (worker && !worker.killed) worker.kill('SIGKILL');
    if (!app.killed) app.kill('SIGKILL');
  }, 10000);
  forceTimer.unref();
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => shutdown(signal));
}

app.once('error', (error) => {
  console.error('[Supervisor] Web application failed to start:', error);
  shutdown('app-error');
  process.exitCode = 1;
});

app.once('exit', (code, signal) => {
  if (!shuttingDown) shutdown('app-exit');
  process.exitCode = code ?? (signal ? 1 : 0);
  if (worker && !worker.killed) worker.kill('SIGTERM');
  if (workerRestartTimer) clearTimeout(workerRestartTimer);
});
