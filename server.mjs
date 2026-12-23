import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import puppeteer from 'puppeteer';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOMEPAGE = fs.readFileSync(path.join(HERE, 'homepage.html'));

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const API_TOKEN = process.env.API_TOKEN || 'aistudio';
const DEFAULT_KEEP_ALIVE = Number(process.env.KEEP_ALIVE_MS ?? 0);
const MAX_KEEP_ALIVE = Number(process.env.MAX_KEEP_ALIVE_MS ?? 0);
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS ?? 0);
const CHROME_PATH = process.env.CHROME_PATH || undefined;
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
const ENV_KEYS = new Set(['CHROME_PATH', 'FONTCONFIG_FILE', 'FONTCONFIG_PATH', 'PUPPETEER_CACHE_DIR']);

function detectChromeMajor(bin) {
  try {
    if (bin && fs.existsSync(bin)) {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
      const m = /\b(\d+)\.\d+\.\d+\.\d+\b/.exec(out);
      if (m) return m[1];
    }
  } catch {}
  return '148';
}

function buildChromeArgs(executablePath) {
  const major = detectChromeMajor(executablePath);
  const userAgent =
    process.env.CHROME_USER_AGENT ||
    `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  return [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    '--disable-gpu-sandbox',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--disable-crash-reporter',
    '--disable-breakpad',
    '--disable-features=Vulkan,AudioServiceOutOfProcess',
    '--no-zygote',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1366,768',
    '--lang=en-US,en',
    `--user-agent=${userAgent}`,
    ...(process.env.CHROME_EXTRA_ARGS || '').split(' ').filter(Boolean),
  ];
}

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
function safeExecutablePath() {
  try {
    const p = puppeteer.executablePath();
    return p && !p.includes('chrome-headless-shell') ? p : null;
  } catch {
    return null;
  }
}

let chromeState = {
  status: CHROME_PATH && fs.existsSync(CHROME_PATH) ? 'ready' : 'provisioning',
  chrome: CHROME_PATH || safeExecutablePath(),
  error: null,
  log: [],
  startedAt: null,
};
let provisionPromise = null;

const PREBUILT_WRAPPER = path.join(HERE, '.browser-cdp-cache', 'chrome-wrapper.sh');
let lastLaunchError = null;

function wrapperWorks(bin) {
  try {
    if (!fs.existsSync(bin)) return false;
    fs.accessSync(bin, fs.constants.X_OK);
    if (bin.includes('chrome-headless-shell')) return false;
    const content = fs.readFileSync(bin, 'utf8');
    if (content.includes('chrome-headless-shell')) return false;
    const hasSystemNss =
      fs.existsSync('/usr/lib/x86_64-linux-gnu/nss/libsoftokn3.so') ||
      fs.existsSync('/lib/x86_64-linux-gnu/nss/libsoftokn3.so');
    if (!hasSystemNss) {
      const localNss = path.join(path.dirname(bin), 'root', 'usr/lib/x86_64-linux-gnu/nss/libsoftokn3.so');
      const vendorNss = path.join(HERE, 'vendor', 'libs', 'libsoftokn3.so');
      const hasLocalNss = content.includes('/nss') && fs.existsSync(localNss);
      const hasVendorNss = content.includes('vendor/libs') && fs.existsSync(vendorNss);
      if (!hasLocalNss && !hasVendorNss) return false;
    }
    execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function applyEnvFile() {
  if (wrapperWorks(PREBUILT_WRAPPER)) {
    process.env.CHROME_PATH = PREBUILT_WRAPPER;
    return { CHROME_PATH: PREBUILT_WRAPPER };
  }
  for (const dir of [BASE_HOME, '/tmp/browser-run-cdp']) {
    const file = path.join(dir, 'env.sh');
    if (!fs.existsSync(file)) continue;
    const vars = readEnvFile(file);
    if (vars.CHROME_PATH && !wrapperWorks(vars.CHROME_PATH)) continue;
    for (const [k, v] of Object.entries(vars)) process.env[k] = v;
    return vars;
  }
  return {};
}

function ensureChrome() {
  if (provisionPromise) return provisionPromise;
  applyEnvFile();
  if (process.env.CHROME_PATH && wrapperWorks(process.env.CHROME_PATH)) {
    chromeState = { status: 'ready', chrome: process.env.CHROME_PATH, error: null, log: [], startedAt: null };
    provisionPromise = Promise.resolve(true);
    return provisionPromise;
  }

  provisionPromise = new Promise((resolve) => {
    chromeState.startedAt = Date.now();
    chromeState.log = ['memulai provisioning Chromium (non-root, async)…'];
    log('memulai provisioning Chromium (non-root, async)…');
    let tail = '';
    let done = false;
    const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    const finish = (ok, error = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (ok) {
        applyEnvFile();
        chromeState = {
          status: 'ready',
          chrome: process.env.CHROME_PATH || CHROME_PATH || safeExecutablePath(),
          error: null,
          log: chromeState.log,
          startedAt: chromeState.startedAt,
        };
        log('Chromium siap:', chromeState.chrome);
      } else {
        chromeState = { status: 'error', chrome: null, error, log: chromeState.log, startedAt: chromeState.startedAt };
        log('Provisioning Chromium GAGAL:', error);
      }
      resolve(ok);
    };

    const appendOutput = (d) => {
      const chunk = stripAnsi(String(d));
      tail = (tail + chunk).slice(-8000);
      // Split on \n first, keeping the latest \r segment per line so download progress bars stay concise.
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

    const child = spawn('bash', ['ensure-chrome.sh'], {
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
  let browser;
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
    try { await browser?.close(); } catch {}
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
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(path.join(BASE_HOME, '.local', 'share', 'pki', 'nssdb'), { recursive: true });
    const fcCacheDir = path.join(BASE_HOME, 'fontconfig-cache');
    fs.mkdirSync(fcCacheDir, { recursive: true });
    const escapeXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const vendorFontsDir = path.join(HERE, 'vendor', 'fonts');
    const fcFile = path.join(BASE_HOME, 'fonts.conf');
    fs.writeFileSync(
      fcFile,
      [
        '<?xml version="1.0"?>',
        '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">',
        '<fontconfig>',
        '  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>',
        `  <dir>${escapeXml(vendorFontsDir)}</dir>`,
        '  <dir>/usr/share/fonts</dir>',
        '  <dir>/usr/local/share/fonts</dir>',
        `  <cachedir>${escapeXml(fcCacheDir)}</cachedir>`,
        '  <alias><family>sans-serif</family><prefer><family>Liberation Sans</family></prefer></alias>',
        '  <alias><family>serif</family><prefer><family>Liberation Serif</family></prefer></alias>',
        '  <alias><family>monospace</family><prefer><family>Liberation Mono</family></prefer></alias>',
        '  <alias><family>system-ui</family><prefer><family>Liberation Sans</family></prefer></alias>',
        '</fontconfig>',
        '',
      ].join('\n')
    );
    const vendorLibsDir = path.join(HERE, 'vendor', 'libs');
    const currentLdPath = process.env.LD_LIBRARY_PATH || '';
    const ldPathWithVendor = fs.existsSync(vendorLibsDir) && !currentLdPath.split(':').includes(vendorLibsDir)
      ? [vendorLibsDir, currentLdPath].filter(Boolean).join(':')
      : currentLdPath;
    const executablePath = process.env.CHROME_PATH || CHROME_PATH || safeExecutablePath() || undefined;
    browser = await puppeteer.launch({
      headless: true,
      executablePath,
      userDataDir,
      ignoreDefaultArgs: ['--enable-automation'],
      args: buildChromeArgs(executablePath),
      env: {
        ...process.env,
        ...(ldPathWithVendor ? { LD_LIBRARY_PATH: ldPathWithVendor } : {}),
        HOME: BASE_HOME,
        XDG_CONFIG_HOME: path.join(BASE_HOME, 'config'),
        XDG_CACHE_HOME: path.join(BASE_HOME, 'cache'),
        FONTCONFIG_FILE: fcFile,
      },
      defaultViewport: null,
      dumpio: Boolean(process.env.CHROME_DUMPIO),
    });
    lastLaunchError = null;

    if (closed || client.readyState !== WebSocket.OPEN) {
      await cleanup();
      return;
    }

    const proc = browser.process();
    let chromeStderr = '';
    let exitInfo = '';
    if (proc?.stderr) {
      proc.stderr.on('data', (d) => {
        chromeStderr = (chromeStderr + String(d)).slice(-2000);
      });
    }
    proc?.once('exit', (exitCode, signal) => {
      exitInfo = signal ? `signal=${signal}` : `code=${exitCode}`;
    });

    upstream = new WebSocket(browser.wsEndpoint(), { maxPayload: 100 * 1024 * 1024 });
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
      browserPid: browser.process()?.pid ?? null,
    });

    const buffered = pendingFromClient.length;
    for (const [data, isBinary] of pendingFromClient) {
      upstream.send(data, { binary: isBinary });
    }
    pendingFromClient.length = 0;

    touch();
    log(`session=${sessionId} acquired (keep_alive=${keepAlive}ms, pid=${browser.process()?.pid}, buffered=${buffered}, active=${sessions.size})`);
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
