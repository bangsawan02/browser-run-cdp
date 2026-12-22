import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import puppeteer from 'puppeteer';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOMEPAGE = fs.readFileSync(path.join(HERE, 'homepage.html'));

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const API_TOKEN = process.env.API_TOKEN || 'aistudio';
const DEFAULT_KEEP_ALIVE = Number(process.env.KEEP_ALIVE_MS || 600_000);
const MAX_KEEP_ALIVE = Number(process.env.MAX_KEEP_ALIVE_MS || 3_600_000);
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 4);
const CHROME_PATH = process.env.CHROME_PATH || undefined;
const CDP_PATHS = new Set(['/devtools/browser', '/browser-run/devtools/browser']);

const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-extensions',
  '--no-first-run',
  '--no-default-browser-check',
  ...(process.env.CHROME_EXTRA_ARGS || '').split(' ').filter(Boolean),
];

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

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, {
      status: 'ok',
      activeSessions: sessions.size,
      maxSessions: MAX_SESSIONS,
      chrome: CHROME_PATH || puppeteer.executablePath(),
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
    return sendJson(res, 200, {
      service: 'browser-run-cdp',
      compatibleWith: 'Cloudflare Browser Run CDP',
      connect: `ws://${req.headers.host || `${HOST}:${PORT}`}/devtools/browser?keep_alive=${DEFAULT_KEEP_ALIVE}`,
      auth: 'Authorization: Bearer <token> atau ?access_token=<token>',
      health: '/health',
      homepage: '/',
    });
  }
  return sendJson(res, 404, { error: 'Not Found' });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 100 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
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

  if (sessions.size >= MAX_SESSIONS) {
    return rejectUpgrade(socket, '429 Too Many Requests', 'Session limit reached', {
      maxSessions: MAX_SESSIONS,
      activeSessions: sessions.size,
    });
  }

  const requested = Number(url.searchParams.get('keep_alive') ?? DEFAULT_KEEP_ALIVE);
  const keepAlive = Number.isFinite(requested)
    ? Math.min(Math.max(Math.trunc(requested), 1000), MAX_KEEP_ALIVE)
    : DEFAULT_KEEP_ALIVE;

  wss.handleUpgrade(req, socket, head, (client) => {
    wss.emit('connection', client, { keepAlive });
  });
});

wss.on('connection', async (client, { keepAlive }) => {
  const sessionId = crypto.randomUUID();
  // Klien CDP mengirim perintah pertama SEGERA setelah WS open.
  // Buffer dari detik pertama agar frame tidak hilang saat Chromium launch.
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
    log(`session=${sessionId} closed (active=${sessions.size})`);
  };

  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      log(`session=${sessionId} keep_alive expired after ${keepAlive}ms`);
      try { client.close(4001, 'keep_alive expired'); } catch {}
      cleanup();
    }, keepAlive);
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
    browser = await puppeteer.launch({
      headless: true,
      executablePath: CHROME_PATH,
      args: CHROME_ARGS,
      defaultViewport: null,
      dumpio: Boolean(process.env.CHROME_DUMPIO),
    });

    if (closed || client.readyState !== WebSocket.OPEN) {
      await cleanup();
      return;
    }

    upstream = new WebSocket(browser.wsEndpoint(), { maxPayload: 100 * 1024 * 1024 });
    await once(upstream, 'open');

    upstream.on('message', (data, isBinary) => forwardToClient(data, isBinary));
    upstream.on('close', (code, reason) => {
      log(`session=${sessionId} upstream closed code=${code} reason=${String(reason)}`);
      try { client.close(1011, 'upstream cdp closed'); } catch {}
      cleanup();
    });
    upstream.on('error', (err) => {
      log(`session=${sessionId} upstream error: ${err.message}`);
      try { client.close(1011, 'upstream cdp error'); } catch {}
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
    log(`session=${sessionId} failed: ${err.message}`);
    try { client.close(1011, 'browser launch failed'); } catch {}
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

server.listen(PORT, HOST, () => {
  console.log('='.repeat(64));
  console.log('Cloudflare Browser Run compatible CDP endpoint');
  console.log(`  HTTP     : http://${HOST}:${PORT}/`);
  console.log(`  WS       : ws://${HOST}:${PORT}/devtools/browser?keep_alive=${DEFAULT_KEEP_ALIVE}`);
  console.log(`  Health   : http://${HOST}:${PORT}/health`);
  console.log(`  API_TOKEN: ${API_TOKEN}`);
  console.log(`  Chrome   : ${CHROME_PATH || puppeteer.executablePath()}`);
  console.log('='.repeat(64));
});
