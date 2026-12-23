import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOMEPAGE = fs.readFileSync(path.join(HERE, 'homepage.html'));
const MOLI_LIBS = path.join(HERE, 'vendor', 'moli-libs');
if (fs.existsSync(MOLI_LIBS)) {
  const cur = process.env.LD_LIBRARY_PATH || '';
  if (!cur.split(':').includes(MOLI_LIBS)) {
    process.env.LD_LIBRARY_PATH = [MOLI_LIBS, cur].filter(Boolean).join(':');
  }
}
const MOLI_FONTCONFIG = path.join(HERE, 'vendor', 'moli-fonts', 'fonts.conf');
if (fs.existsSync(MOLI_FONTCONFIG) && !process.env.FONTCONFIG_FILE) {
  process.env.FONTCONFIG_FILE = MOLI_FONTCONFIG;
}

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const API_TOKEN = process.env.API_TOKEN || 'aistudio';
const DEFAULT_KEEP_ALIVE = Number(process.env.KEEP_ALIVE_MS ?? 0);
const MAX_KEEP_ALIVE = Number(process.env.MAX_KEEP_ALIVE_MS ?? 0);
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS ?? 0);
const MOLI_PATH = process.env.MOLI_PATH || process.env.CHROME_PATH || undefined;
function pickBaseHome() {
  const candidates = [
    process.env.BROWSER_CDP_HOME,
    path.join(os.homedir(), '.browser-run-cdp'),
    '/tmp/browser-run-cdp',
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {}
  }
  return candidates[0] || '/tmp/browser-run-cdp';
}

const BASE_HOME = pickBaseHome();
const PROVISION_TIMEOUT_MS = Number(process.env.PROVISION_TIMEOUT_MS || 360_000);
const CDP_PATHS = new Set(['/devtools/browser', '/browser-run/devtools/browser']);
const ENV_KEYS = new Set(['MOLI_PATH']);

const sessions = new Map();
const log = (...args) => console.log(`[${new Date().toISOString()}]`, ...args);

function tokenMatches(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body, null, 2));
}

function rejectUpgrade(socket, status, message, extra = {}) {
  socket.write(
    `HTTP/1.1 ${status}\r\n` +
    'Content-Type: application/json\r\n' +
    'Connection: close\r\n\r\n' +
    JSON.stringify({ error: message, ...extra })
  );
  socket.destroy();
}

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^export ([A-Z_]+)="([^"]*)"$/.exec(line.trim());
    if (m && ENV_KEYS.has(m[1])) out[m[1]] = m[2];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Provisioning Chromium: berjalan DI BELAKANG setelah server listen,
// sehingga PORT selalu siap untuk health check Cloud Run / AI Studio.
// ---------------------------------------------------------------------------
function findMoli() {
  const candidates = [
    process.env.MOLI_PATH,
    process.env.LIGHTPANDA_PATH,
    process.env.CHROME_PATH,
    path.join(BASE_HOME, 'bin', 'moli'),
    path.join(HERE, '.browser-cdp-cache', 'bin', 'moli'),
    path.join(os.homedir(), '.local', 'bin', 'moli'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch {}
  }
  try {
    const p = execFileSync('which', ['moli'], { encoding: 'utf8', timeout: 5000 }).trim();
    if (p) return p;
  } catch {}
  return null;
}

let chromeState = {
  status: findMoli() ? 'ready' : 'provisioning',
  chrome: findMoli(),
  error: null,
  log: [],
  startedAt: null,
};
let provisionPromise = null;

let lastLaunchError = null;

function binaryWorks(bin) {
  try {
    if (!bin || !fs.existsSync(bin)) return false;
    fs.accessSync(bin, fs.constants.X_OK);
    try { execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: 5000 }); } catch { execFileSync(bin, ['version'], { stdio: 'ignore', timeout: 5000 }); }
    return true;
  } catch {
    return false;
  }
}

function applyEnvFile() {
  for (const dir of [path.join(HERE, '.browser-cdp-cache'), BASE_HOME, '/tmp/browser-run-cdp']) {
    const file = path.join(dir, 'env.sh');
    if (!fs.existsSync(file)) continue;
    const vars = readEnvFile(file);
    const cand = vars.MOLI_PATH;
    if (cand && !binaryWorks(cand)) continue;
    for (const [k, v] of Object.entries(vars)) process.env[k] = v;
    if (cand) return vars;
  }
  return {};
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

async function waitMoliWs(port, child) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`moli exited code=${child.exitCode}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) {
        const j = await r.json();
        if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('moli serve timeout');
}

function ensureMoli() {
  if (provisionPromise) return provisionPromise;
  applyEnvFile();
  const existing = process.env.MOLI_PATH || findMoli();
  if (binaryWorks(existing)) {
    process.env.MOLI_PATH = existing;
    chromeState = { status: 'ready', chrome: existing, error: null, log: [], startedAt: null };
    provisionPromise = Promise.resolve(true);
    return provisionPromise;
  }

  provisionPromise = new Promise((resolve) => {
    chromeState.startedAt = Date.now();
    chromeState.log = ['memulai provisioning Moli (non-root, async)…'];
    log('memulai provisioning Moli (non-root, async)…');
    let tail = '';
    let done = false;
    const stripAnsi = (x) => x.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    const finish = (ok, error = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (ok) {
        applyEnvFile();
        chromeState = {
          status: 'ready',
          chrome: process.env.MOLI_PATH || findMoli(),
          error: null,
          log: chromeState.log,
          startedAt: chromeState.startedAt,
        };
        log('Moli siap:', chromeState.chrome);
      } else {
        chromeState = { status: 'error', chrome: null, error, log: chromeState.log, startedAt: chromeState.startedAt };
        log('Provisioning Moli GAGAL:', error);
      }
      resolve(ok);
    };
    const appendOutput = (d) => {
      const chunk = stripAnsi(String(d));
      tail = (tail + chunk).slice(-8000);
      const lines = tail
        .split('\n')
        .map((line) => {
          const parts = line.split('\r').map((p) => p.trim()).filter(Boolean);
          return parts.length ? parts[parts.length - 1] : '';
        })
        .filter(Boolean)
        .slice(-20);
      chromeState.log = lines;
      for (const raw of chunk.split('\n')) {
        const line = raw.split('\r').map((p) => p.trim()).filter(Boolean).pop();
        if (line) log(line);
      }
    };
    const child = spawn('bash', ['ensure-moli.sh'], {
      cwd: HERE,
      env: { ...process.env, BROWSER_CDP_HOME: BASE_HOME },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      const last = chromeState.log.slice(-10).join('\n');
      finish(false, `provisioning timeout after ${PROVISION_TIMEOUT_MS}ms${last ? '\n' + last : ''}`);
    }, PROVISION_TIMEOUT_MS);
    child.stdout.on('data', appendOutput);
    child.stderr.on('data', appendOutput);
    child.on('error', (err) => finish(false, err.message));
    child.on('close', (code) => {
      if (code === 0) finish(true);
      else finish(false, chromeState.log.slice(-12).join('\n') || `exit ${code}`);
    });
  });
  return provisionPromise;
}
const ensureChrome = ensureMoli;

let lastCpuSample = os.cpus().map((c) => c.times);

function readNumberFile(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8').trim();
    if (!raw || raw === 'max') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

function getRamStats() {
  const hostTotal = os.totalmem();
  const hostUsed = Math.max(0, hostTotal - os.freemem());
  const v2Max = readNumberFile('/sys/fs/cgroup/memory.max');
  const v2Cur = readNumberFile('/sys/fs/cgroup/memory.current');
  if (v2Max && v2Cur !== null && v2Max < hostTotal * 2) {
    return {
      usedBytes: v2Cur,
      totalBytes: v2Max,
      percent: v2Max > 0 ? Math.min(100, Math.round((v2Cur / v2Max) * 1000) / 10) : 0,
    };
  }
  const v1Max = readNumberFile('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  const v1Cur = readNumberFile('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  if (v1Max && v1Cur !== null && v1Max < 1e15 && v1Max < hostTotal * 2) {
    return {
      usedBytes: v1Cur,
      totalBytes: v1Max,
      percent: v1Max > 0 ? Math.min(100, Math.round((v1Cur / v1Max) * 1000) / 10) : 0,
    };
  }
  return {
    usedBytes: hostUsed,
    totalBytes: hostTotal,
    percent: hostTotal > 0 ? Math.min(100, Math.round((hostUsed / hostTotal) * 1000) / 10) : 0,
  };
}

function getCpuStats() {
  const cur = os.cpus().map((c) => c.times);
  let idleDelta = 0;
  let totalDelta = 0;
  for (let i = 0; i < Math.min(cur.length, lastCpuSample.length); i++) {
    const a = lastCpuSample[i];
    const b = cur[i];
    const dIdle = b.idle - a.idle;
    const dTotal = (b.user - a.user) + (b.nice - a.nice) + (b.sys - a.sys) + dIdle + (b.irq - a.irq);
    idleDelta += dIdle;
    totalDelta += dTotal;
  }
  lastCpuSample = cur;
  const percent = totalDelta > 0 ? Math.max(0, Math.min(100, Math.round(((totalDelta - idleDelta) / totalDelta) * 1000) / 10)) : 0;
  let cores = cur.length || 1;
  try {
    const raw = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim();
    const [quotaStr, periodStr] = raw.split(/\s+/);
    const quota = Number(quotaStr);
    const period = Number(periodStr);
    if (quotaStr !== 'max' && quota > 0 && period > 0) {
      cores = Math.min(cores, Math.max(0.1, Math.round((quota / period) * 100) / 100));
    }
  } catch {}
  const load1m = Math.round((os.loadavg()[0] || 0) * 100) / 100;
  return { percent, cores, load1m };
}

function getDiskStats() {
  try {
    const s = fs.statfsSync('/');
    const bsize = Number(s.bsize);
    const totalBytes = Number(s.blocks) * bsize;
    const freeBytes = Number(s.bavail) * bsize;
    const usedBytes = Math.max(0, totalBytes - Number(s.bfree) * bsize);
    const denom = usedBytes + freeBytes;
    const percent = denom > 0 ? Math.min(100, Math.round((usedBytes / denom) * 1000) / 10) : 0;
    return { usedBytes, freeBytes, totalBytes, percent, path: '/' };
  } catch {
    return null;
  }
}

function getSystemStats() {
  return {
    ram: getRamStats(),
    cpu: getCpuStats(),
    disk: getDiskStats(),
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && url.pathname === '/health') {
    const elapsedSec = chromeState.startedAt && chromeState.status === 'provisioning'
      ? Math.max(0, Math.round((Date.now() - chromeState.startedAt) / 1000))
      : undefined;
    return sendJson(res, 200, {
      status: 'ok',
      activeSessions: sessions.size,
      maxSessions: MAX_SESSIONS,
      engine: 'moli',
      moliReady: chromeState.status,
      moli: chromeState.chrome,
      lightpandaReady: chromeState.status,
      lightpanda: chromeState.chrome,
      chromeReady: chromeState.status,
      chrome: chromeState.chrome,
      ...(elapsedSec !== undefined ? { chromeElapsedSec: elapsedSec } : {}),
      ...(chromeState.error ? { chromeError: chromeState.error } : {}),
      ...(lastLaunchError ? { lastLaunchError } : {}),
      ...(chromeState.status !== 'ready' && chromeState.log.length ? { chromeLog: chromeState.log } : {}),
      system: getSystemStats(),
      auth: 'bearer or access_token',
      keepAliveDefaultMs: DEFAULT_KEEP_ALIVE,
      keepAliveMaxMs: MAX_KEEP_ALIVE,
      endpoints: [...CDP_PATHS],
    });
  }
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(HOMEPAGE);
  }
  if (req.method === 'GET' && url.pathname === '/api') {
    const qs = DEFAULT_KEEP_ALIVE > 0 ? `?keep_alive=${DEFAULT_KEEP_ALIVE}` : '';
    return sendJson(res, 200, {
      service: 'browser-run-cdp',
      compatibleWith: 'Cloudflare Browser Run CDP',
      connect: `ws://${req.headers.host || `${HOST}:${PORT}`}/devtools/browser${qs}`,
      auth: 'Authorization: Bearer <token> atau ?access_token=<token>',
      health: '/health',
      homepage: '/',
    });
  }
  return sendJson(res, 404, { error: 'Not Found' });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 100 * 1024 * 1024 });

server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (!CDP_PATHS.has(url.pathname)) {
    socket.destroy();
    return;
  }

  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  // WebSocket di browser tidak bisa menyetel header Authorization,
  // sehingga ?access_token=<token> diterima untuk pemakaian dari homepage.
  const queryToken = url.searchParams.get('access_token') || '';
  if (!tokenMatches(bearer || queryToken, API_TOKEN)) {
    return rejectUpgrade(socket, '401 Unauthorized', 'Unauthorized', {
      message: 'Gunakan Authorization: Bearer <token> atau ?access_token=<token>',
    });
  }

  if (MAX_SESSIONS > 0 && sessions.size >= MAX_SESSIONS) {
    return rejectUpgrade(socket, '429 Too Many Requests', 'Session limit reached', {
      maxSessions: MAX_SESSIONS,
      activeSessions: sessions.size,
    });
  }

  if (chromeState.status !== 'ready') {
    if (chromeState.status === 'provisioning') {
      await Promise.race([ensureChrome(), new Promise((r) => setTimeout(r, 15_000))]);
    }
    if (chromeState.status !== 'ready') {
      return rejectUpgrade(socket, '503 Service Unavailable', 'Browser provisioning belum siap', {
        chromeReady: chromeState.status,
        ...(chromeState.error ? { chromeError: chromeState.error } : {}),
        ...(chromeState.log.length ? { chromeLog: chromeState.log } : {}),
      });
    }
  }

  const rawKeepAlive = url.searchParams.get('keep_alive');
  let keepAlive = DEFAULT_KEEP_ALIVE > 0 ? DEFAULT_KEEP_ALIVE : 0;
  if (rawKeepAlive !== null && rawKeepAlive !== '') {
    if (rawKeepAlive === '0' || rawKeepAlive === 'unlimited' || rawKeepAlive === 'infinite') {
      keepAlive = 0;
    } else {
      const requested = Number(rawKeepAlive);
      if (Number.isFinite(requested)) {
        if (requested <= 0) {
          keepAlive = 0;
        } else {
          const clamped = Math.max(Math.trunc(requested), 1000);
          keepAlive = MAX_KEEP_ALIVE > 0 ? Math.min(clamped, MAX_KEEP_ALIVE) : clamped;
        }
      }
    }
  }

  wss.handleUpgrade(req, socket, head, (client) => {
    wss.emit('connection', client, { keepAlive });
  });
});

wss.on('connection', async (client, { keepAlive }) => {
  const sessionId = crypto.randomUUID();
  const userDataDir = path.join(BASE_HOME, 'profiles', sessionId);
  const pendingFromClient = [];
  let lpChild;
  let upstream;
  let timer;
  let closed = false;

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    pendingFromClient.length = 0;
    sessions.delete(sessionId);
    try { upstream?.close(); } catch {}
    try { if (lpChild) { lpChild.kill('SIGTERM'); setTimeout(() => { try { lpChild.kill('SIGKILL'); } catch {} }, 2000).unref?.(); } } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    log(`session=${sessionId} closed (active=${sessions.size})`);
  };

  const touch = () => {
    clearTimeout(timer);
    if (keepAlive > 0) {
      timer = setTimeout(() => {
        log(`session=${sessionId} keep_alive expired after ${keepAlive}ms`);
        try { client.close(4001, 'keep_alive expired'); } catch {}
        cleanup();
      }, keepAlive);
    }
  };

  const forwardToClient = (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
  };
  const forwardToUpstream = (data, isBinary) => {
    if (upstream?.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
    else pendingFromClient.push([data, isBinary]);
  };

  client.on('message', (data, isBinary) => {
    touch();
    forwardToUpstream(data, isBinary);
  });
  client.on('ping', touch);
  client.on('close', (code, reason) => {
    log(`session=${sessionId} client closed code=${code} reason=${String(reason)}`);
    cleanup();
  });
  client.on('error', (err) => {
    log(`session=${sessionId} client error: ${err.message}`);
    cleanup();
  });

  touch();

  try {
    const lpBin = process.env.MOLI_PATH || findMoli();
    if (!lpBin) throw new Error('moli binary not found (provisioning belum siap)');
    const port = await getFreePort();
    let chromeStderr = '';
    let exitInfo = '';
    lpChild = spawn(lpBin, ['serve', '--layout', '--host', '127.0.0.1', '--port', String(port)], {
      env: { ...process.env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    lpChild.stderr?.on('data', (d) => { chromeStderr = (chromeStderr + String(d)).slice(-2000); });
    lpChild.once('exit', (code, signal) => { exitInfo = signal ? `signal=${signal}` : `code=${code}`; });
    const wsUrl = await waitMoliWs(port, lpChild);
    lastLaunchError = null;

    if (closed || client.readyState !== WebSocket.OPEN) {
      await cleanup();
      return;
    }

    upstream = new WebSocket(wsUrl, { maxPayload: 100 * 1024 * 1024 });
    await once(upstream, 'open');

    upstream.on('message', (data, isBinary) => forwardToClient(data, isBinary));
    upstream.on('close', (code, reason) => {
      const tail = chromeStderr.trim().split('\n').filter(Boolean).slice(-6).join(' | ');
      const detail = [exitInfo, tail].filter(Boolean).join(' ').slice(0, 115);
      if (!closed) {
        lastLaunchError = `upstream closed (${code})${exitInfo ? ' ' + exitInfo : ''}${tail ? '\n' + tail : ''}`;
      }
      log(`session=${sessionId} upstream closed code=${code} reason=${String(reason)}${exitInfo ? ' ' + exitInfo : ''}${tail ? ' stderr=' + tail : ''}`);
      try { client.close(1011, detail || 'upstream cdp closed'); } catch {}
      cleanup();
    });
    upstream.on('error', (err) => {
      const tail = chromeStderr.trim().split('\n').filter(Boolean).slice(-4).join(' | ');
      if (!closed) lastLaunchError = `upstream error: ${err.message}${tail ? '\n' + tail : ''}`;
      log(`session=${sessionId} upstream error: ${err.message}${tail ? ' stderr=' + tail : ''}`);
      try { client.close(1011, String(err.message || 'upstream cdp error').slice(0, 115)); } catch {}
      cleanup();
    });

    sessions.set(sessionId, {
      createdAt: new Date().toISOString(),
      keepAliveMs: keepAlive,
      browserPid: lpChild?.pid ?? null,
    });

    const buffered = pendingFromClient.length;
    for (const [data, isBinary] of pendingFromClient) {
      upstream.send(data, { binary: isBinary });
    }
    pendingFromClient.length = 0;

    touch();
    log(`session=${sessionId} acquired (keep_alive=${keepAlive}ms, pid=${lpChild?.pid}, buffered=${buffered}, active=${sessions.size})`);
  } catch (err) {
    lastLaunchError = err.message;
    log(`session=${sessionId} failed: ${err.message}`);
    const shortReason = String(err.message || 'browser launch failed').replace(/\s+/g, ' ').slice(0, 115);
    try { client.close(1011, shortReason); } catch {}
    await cleanup();
  }
});

let shuttingDown = false;
process.on('SIGINT', async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutting down...');
  for (const client of wss.clients) {
    try { client.close(1001, 'server shutdown'); } catch {}
  }
  wss.close();
  server.close();
  process.exit(0);
});

// KRITIS: listen SEGERA, sebelum provisioning apa pun.
server.listen(PORT, HOST, () => {
  console.log('='.repeat(64));
  console.log('Cloudflare Browser Run compatible CDP endpoint');
  console.log(`  HTTP     : http://${HOST}:${PORT}/`);
  console.log(`  WS       : ws://${HOST}:${PORT}/devtools/browser${DEFAULT_KEEP_ALIVE > 0 ? `?keep_alive=${DEFAULT_KEEP_ALIVE}` : ''}`);
  console.log(`  Health   : http://${HOST}:${PORT}/health`);
  console.log(`  API_TOKEN: ${process.env.API_TOKEN ? '(configured)' : '(default)'}`);
  console.log('='.repeat(64));
  ensureChrome();
});
