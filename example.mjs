import puppeteer from 'puppeteer-core';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const API_TOKEN = process.env.API_TOKEN;
const KEEP_ALIVE = Number(process.env.KEEP_ALIVE_MS || 600_000);

if (!API_TOKEN) {
  console.error('Set API_TOKEN (printed by server on startup, or set in .env)');
  process.exit(1);
}

// Sama persis dengan pola Cloudflare Browser Run:
// browserWSEndpoint + Authorization: Bearer + keep_alive
const browserWSEndpoint = `ws://${HOST}:${PORT}/devtools/browser?keep_alive=${KEEP_ALIVE}`;

const browser = await puppeteer.connect({
  browserWSEndpoint,
  headers: { Authorization: `Bearer ${API_TOKEN}` },
});

try {
  const page = await browser.newPage();
  const target = process.argv[2] || 'https://example.com';
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  console.log('URL  :', page.url());
  console.log('Title:', await page.title());
  await page.screenshot({ path: 'screenshot.png' });
  console.log('Saved: screenshot.png');
} finally {
  await browser.close();
}
