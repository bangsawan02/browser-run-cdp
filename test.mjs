import assert from 'node:assert/strict';
import http from 'node:http';
import puppeteer from 'puppeteer-core';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const API_TOKEN = process.env.API_TOKEN;
const BASE = `http://${HOST}:${PORT}`;

assert.ok(API_TOKEN, 'API_TOKEN wajib diset');

const health = await fetch(`${BASE}/health`).then((r) => r.json());
assert.equal(health.status, 'ok');
assert.equal(health.auth, 'bearer or access_token');
assert.equal(health.engine, 'lightpanda');
console.log('health:', health);

// 1. Tanpa token harus ditolak
let unauthorized = false;
try {
  await puppeteer.connect({ browserWSEndpoint: `ws://${HOST}:${PORT}/devtools/browser` });
} catch {
  unauthorized = true;
}
assert.equal(unauthorized, true, 'endpoint harus menolak koneksi tanpa Bearer token');
console.log('auth  : 401 OK');

// 2. Koneksi CDP + evaluasi JS + screenshot
const browser = await puppeteer.connect({
  browserWSEndpoint: `ws://${HOST}:${PORT}/devtools/browser?keep_alive=60000`,
  headers: { Authorization: `Bearer ${API_TOKEN}` },
});

const version = await browser.version();
console.log('browser:', version);
assert.match(version, /Chrome|HeadlessChrome/);

const page = await browser.newPage();
await page.setContent('<html><head><title>cdp-ok</title></head><body><h1>spectre</h1></body></html>');
assert.equal(await page.title(), 'cdp-ok');
assert.equal(await page.$eval('h1', (el) => el.textContent), 'spectre');
const png = await page.screenshot();
assert.ok(png.length > 100, 'screenshot harus menghasilkan data PNG');

const during = await fetch(`${BASE}/health`).then((r) => r.json());
assert.equal(during.activeSessions, 1, 'harus ada 1 sesi aktif');
console.log('cdp   : title/eval/screenshot OK, activeSessions =', during.activeSessions);

await browser.close();

// 3. Auth via ?access_token= (dipakai playground browser yang tak bisa set header)
const queryBrowser = await puppeteer.connect({
  browserWSEndpoint: `ws://${HOST}:${PORT}/devtools/browser?keep_alive=60000&access_token=${encodeURIComponent(API_TOKEN)}`,
});
assert.match(await queryBrowser.version(), /Chrome|HeadlessChrome/);
const qpage = await queryBrowser.newPage();
await qpage.setContent('<title>query-token-ok</title>');
assert.equal(await qpage.title(), 'query-token-ok');
await queryBrowser.close();
console.log('query token: OK');

// 4. Suntik cookie via raw CDP dan pastikan sampai ke header Cookie target URL
const echo = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ path: req.url, cookie: req.headers.cookie || null }));
});
await new Promise((r) => echo.listen(0, '127.0.0.1', r));
const echoUrl = `http://127.0.0.1:${echo.address().port}`;

const cookieBrowser = await puppeteer.connect({
  browserWSEndpoint: `ws://${HOST}:${PORT}/devtools/browser?keep_alive=60000`,
  headers: { Authorization: `Bearer ${API_TOKEN}` },
});
try {
  const cpage = await cookieBrowser.newPage();
  const cdp = await cpage.createCDPSession();
  await cdp.send('Network.enable');
  await cdp.send('Network.setCookies', {
    cookies: [{ name: 'sid', value: 'spectre-42', url: echoUrl, path: '/' }],
  });
  await cpage.goto(`${echoUrl}/target`, { waitUntil: 'domcontentloaded' });
  const received = JSON.parse(await cpage.$eval('body', (el) => el.textContent));
  assert.equal(received.cookie, 'sid=spectre-42', 'cookie harus diterima target URL');
  console.log('cookie    : OK ->', received.cookie);
} finally {
  await cookieBrowser.close();
  await new Promise((r) => echo.close(r));
}

// 5. Setelah close, sesi harus dibersihkan
await new Promise((r) => setTimeout(r, 400));
const after = await fetch(`${BASE}/health`).then((r) => r.json());
assert.equal(after.activeSessions, 0, 'sesi harus dibersihkan setelah browser.close()');
console.log('tear-down: activeSessions =', after.activeSessions);
console.log('ALL TESTS PASSED');
