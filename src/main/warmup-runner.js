const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { gracefulTerminateProcess, cleanStaleProfileLocks } = require('./chrome-launcher');

const DEFAULT_WARMUP_URLS = [
  'https://www.wikipedia.org',
  'https://www.bbc.com',
  'https://news.ycombinator.com',
  'https://www.cnn.com',
  'https://www.reuters.com',
  'https://www.amazon.com',
  'https://www.reddit.com'
];

function isValidHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const u = rawUrl.trim();
  if (!u || u.startsWith('-')) return false;
  try {
    const parsed = new URL(u);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host);
  } catch (e) {
    return false;
  }
}

function buildWarmupArgs(profileDir, proxy = null, extraArgs = null) {
  const args = [
    `--user-data-dir=${profileDir}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--password-store=basic'
  ];

  const seenFlags = new Set([
    '--user-data-dir',
    '--headless',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--password-store',
    '--remote-debugging-port'
  ]);

  if (Array.isArray(extraArgs)) {
    for (const arg of extraArgs) {
      if (typeof arg !== 'string' || !arg) continue;
      const flagName = arg.split('=', 1)[0];
      if (seenFlags.has(flagName)) continue;
      if (flagName === '--proxy-server' && proxy) continue;
      args.push(arg);
      seenFlags.add(flagName);
    }
  }

  if (proxy && !seenFlags.has('--proxy-server')) {
    args.push(`--proxy-server=${proxy}`);
  }

  return args;
}

function waitAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal && signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForDevToolsActivePort(profileDir, proc, timeoutMs = 8000, signal = null) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) return null;
    if (proc.exitCode !== null || proc.signalCode !== null) return null;
    try {
      if (fs.existsSync(portFile)) {
        const raw = fs.readFileSync(portFile, 'utf8').trim();
        const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const port = parseInt(lines[0], 10);
        const wsPath = lines[1] || '';
        if (Number.isInteger(port) && port > 0 && wsPath.startsWith('/')) {
          return { port, wsPath };
        }
      }
    } catch (e) {}
    await new Promise(r => setTimeout(r, 80));
  }
  return null;
}

function createCdpClient(wsUrl, connectTimeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') {
      return reject(new Error('WebSocket global is not available'));
    }
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    let opened = false;
    let settled = false;

    const openTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch (e) {}
      reject(new Error('CDP WebSocket connect timeout'));
    }, connectTimeoutMs);

    const cleanupPending = (err) => {
      for (const { reject: rej, timer } of pending.values()) {
        clearTimeout(timer);
        rej(err);
      }
      pending.clear();
    };

    ws.addEventListener('open', () => {
      clearTimeout(openTimer);
      if (settled) return;
      settled = true;
      opened = true;
      resolve({
        send(method, params = {}, sessionId = undefined, cmdTimeoutMs = 8000) {
          return new Promise((res, rej) => {
            if (ws.readyState !== 1) {
              return rej(new Error('CDP WebSocket closed'));
            }
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP timeout on ${method}`));
            }, cmdTimeoutMs);
            pending.set(id, { resolve: res, reject: rej, timer });
            const msg = { id, method, params };
            if (sessionId) msg.sessionId = sessionId;
            ws.send(JSON.stringify(msg));
          });
        },
        close() {
          cleanupPending(new Error('CDP closed'));
          try { ws.close(); } catch (e) {}
        }
      });
    });

    ws.addEventListener('message', (evt) => {
      let data;
      try {
        data = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
      } catch (e) {
        return;
      }
      if (data && typeof data.id === 'number' && pending.has(data.id)) {
        const entry = pending.get(data.id);
        pending.delete(data.id);
        clearTimeout(entry.timer);
        if (data.error) {
          entry.reject(new Error(data.error.message || 'CDP error'));
        } else {
          entry.resolve(data.result || {});
        }
      }
    });

    ws.addEventListener('error', (evt) => {
      clearTimeout(openTimer);
      const err = new Error((evt && evt.message) || 'CDP WebSocket error');
      if (!settled) {
        settled = true;
        reject(err);
      }
      cleanupPending(err);
    });

    ws.addEventListener('close', () => {
      clearTimeout(openTimer);
      if (!settled && !opened) {
        settled = true;
        reject(new Error('CDP WebSocket closed before open'));
      }
      cleanupPending(new Error('CDP WebSocket closed'));
    });
  });
}

async function waitForExit(proc, timeoutMs = 4000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return true;
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.removeListener('exit', onExit);
      resolve(ok);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    proc.once('exit', onExit);
  });
}

async function runFallbackPerUrl({
  chromeBin,
  profileDir,
  baseArgs,
  validUrls,
  spawnEnv,
  onProgress,
  onProcessChange,
  visitDurationMs,
  signal
}) {
  let visited = 0;
  const total = validUrls.length;
  for (let i = 0; i < total; i++) {
    if (signal && signal.aborted) break;
    const url = validUrls[i];
    if (onProgress) {
      onProgress({ type: 'progress', index: i + 1, total, url });
    }
    const proc = spawn(chromeBin, [...baseArgs, '--', url], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      env: spawnEnv,
      windowsHide: true
    });
    if (onProcessChange) onProcessChange(proc);

    const spawnErr = await new Promise((resolve) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        resolve(err || null);
      };
      proc.once('error', finish);
      proc.once('spawn', () => finish(null));
    });

    if (spawnErr) {
      if (onProcessChange) onProcessChange(null);
      throw spawnErr;
    }

    const completedWait = await waitAbortable(visitDurationMs, signal);
    await gracefulTerminateProcess(proc, {
      profileDir,
      graceMs: (signal && signal.aborted) ? 800 : 3000,
      gracefulSignal: process.platform === 'win32' ? 'SIGTERM' : 'SIGINT',
      targetProcessGroup: false
    });
    if (onProcessChange) onProcessChange(null);

    if (!completedWait || (signal && signal.aborted)) break;
    visited++;
  }
  return visited;
}

async function runWarmupSession({
  chromeBin,
  profileDir,
  urls = null,
  proxy = null,
  extraArgs = null,
  spawnEnv = process.env,
  onProgress = null,
  onProcessChange = null,
  visitDurationMs = 3000,
  cdpWaitTimeoutMs = 8000,
  signal = null
}) {
  const inputUrls = (Array.isArray(urls) && urls.length > 0) ? urls : DEFAULT_WARMUP_URLS;
  const validUrls = inputUrls.map(u => (typeof u === 'string' ? u.trim() : '')).filter(isValidHttpUrl);
  if (validUrls.length === 0) {
    return { success: false, visited: 0, total: 0, error: 'No valid HTTP/HTTPS URLs provided' };
  }

  fs.mkdirSync(profileDir, { recursive: true });
  cleanStaleProfileLocks(profileDir);

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch (e) {}

  const baseArgs = buildWarmupArgs(profileDir, proxy, extraArgs);
  const cdpArgs = [...baseArgs, '--remote-debugging-port=0', 'about:blank'];

  const proc = spawn(chromeBin, cdpArgs, {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
    env: spawnEnv,
    windowsHide: true
  });
  if (onProcessChange) onProcessChange(proc);

  const spawnErr = await new Promise((resolve) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      resolve(err || null);
    };
    proc.once('error', finish);
    proc.once('spawn', () => finish(null));
  });

  if (spawnErr) {
    if (onProcessChange) onProcessChange(null);
    return { success: false, visited: 0, total: validUrls.length, error: spawnErr.message };
  }

  let visited = 0;
  let cdp = null;
  let usedFallback = false;
  let browserCloseSent = false;

  try {
    const devTools = await waitForDevToolsActivePort(profileDir, proc, cdpWaitTimeoutMs, signal);
    if (signal && signal.aborted) {
      return { success: false, visited: 0, total: validUrls.length, cancelled: true, error: 'Warm-up cancelled' };
    }

    if (devTools) {
      try {
        cdp = await createCdpClient(`ws://127.0.0.1:${devTools.port}${devTools.wsPath}`);
        const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
        const attached = await cdp.send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
        const sessionId = attached.sessionId;

        try { await cdp.send('Page.enable', {}, sessionId, 4000); } catch (e) {}

        for (let i = 0; i < validUrls.length; i++) {
          if (signal && signal.aborted) break;
          const url = validUrls[i];
          if (onProgress) {
            onProgress({ type: 'progress', index: i + 1, total: validUrls.length, url });
          }
          try {
            await cdp.send('Page.navigate', { url }, sessionId, 6000);
          } catch (e) {
            // Continue warmup even if a single URL navigation fails/times out
          }
          const completedWait = await waitAbortable(visitDurationMs, signal);
          if (!completedWait || (signal && signal.aborted)) break;
          visited++;
        }

        try {
          browserCloseSent = true;
          await cdp.send('Browser.close', {}, undefined, 3000);
        } catch (e) {}
      } catch (e) {
        // If CDP connection failed after DevToolsActivePort appeared, fall back below only if nothing visited
        if (visited === 0 && (!signal || !signal.aborted)) {
          usedFallback = true;
        }
      } finally {
        if (cdp) {
          cdp.close();
          cdp = null;
        }
      }
    } else {
      usedFallback = true;
    }
  } finally {
    const exited = browserCloseSent ? await waitForExit(proc, 3500) : false;
    if (!exited) {
      await gracefulTerminateProcess(proc, {
        profileDir,
        graceMs: (signal && signal.aborted) ? 800 : 2500,
        gracefulSignal: process.platform === 'win32' ? 'SIGTERM' : 'SIGINT',
        targetProcessGroup: false
      });
    }
    if (onProcessChange) onProcessChange(null);
  }

  if (usedFallback && (!signal || !signal.aborted)) {
    visited = await runFallbackPerUrl({
      chromeBin,
      profileDir,
      baseArgs,
      validUrls,
      spawnEnv,
      onProgress,
      onProcessChange,
      visitDurationMs,
      signal
    });
  }

  if (signal && signal.aborted) {
    return { success: false, visited, total: validUrls.length, cancelled: true, error: 'Warm-up cancelled' };
  }
  return { success: true, visited, total: validUrls.length };
}

module.exports = {
  DEFAULT_WARMUP_URLS,
  isValidHttpUrl,
  buildWarmupArgs,
  runWarmupSession
};
