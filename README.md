# browser-run-cdp

Headless Chromium + endpoint **Chrome DevTools Protocol (CDP)** yang meniru mekanisme
[Cloudflare Browser Run CDP](https://developers.cloudflare.com/browser-run/cdp/),
lengkap dengan **homepage interaktif** untuk dipublish ke Google AI Studio (`*.ai.studio` / Cloud Run).

## Mekanisme (paritas dengan Cloudflare)

| Aspek | Cloudflare Browser Run | Proyek ini |
|---|---|---|
| Endpoint WS | `wss://api.cloudflare.com/client/v4/accounts/{id}/browser-run/devtools/browser` | `wss://<host>/devtools/browser` (alias `/browser-run/devtools/browser`) |
| Autentikasi | `Authorization: Bearer <API_TOKEN>` | sama; token pribadi = `aistudio` (atau set `API_TOKEN`) |
| Browser playground | – | `?access_token=<token>` (wajib karena WS browser tak bisa set header) |
| `keep_alive` | `?keep_alive=600000` (ms) | sama, idle timer di-reset tiap frame CDP |
| Sesi | satu browser per koneksi WS | satu proses Chromium headless per koneksi WS |
| Protokol | frame CDP mentah | proxy frame WS transparan ke `browser.wsEndpoint()` |
| Klien | `puppeteer-core.connect`, `playwright.connectOverCDP`, `chrome-devtools-mcp` | sama, tanpa adaptor |

## Instalasi

```bash
cd /workspaces/codespaces-blank/browser-cdp
npm install
npm start     # otomatis menjalankan prestart -> ensure-chrome.sh
```

`ensure-chrome.sh` **tidak butuh root** (untuk AI Studio / Cloud Run), offline-first:
- `vendor/libs/` sudah berisi 73 `.so` (20 MB) — termasuk 11 library yang dulu bikin
  Chrome gagal launch (`libatk-1.0.so.0`, `libatk-bridge-2.0.so.0`, `libcups.so.2`,
  `libxkbcommon.so.0`, `libasound.so.2`, `libgbm.so.1`, `libXcomposite.so.1`,
  `libXdamage.so.1`, `libXfixes.so.3`, `libXrandr.so.2`, `libatspi.so.0`) + font Liberation
  di `vendor/fonts/` dan `vendor/fonts.conf`. Dipakai lebih dulu tanpa network & tanpa apt.
- Jika glibc distro lain tidak cocok (diverifikasi lewat `ldd` + `chrome --version`),
  fallback otomatis: `apt-get download` + `dpkg-deb -x` ke `$BROWSER_CDP_HOME/root`
  (tetap tanpa root, apt lists/cache diarahkan ke HOME).
- Chromium diunduh ke `$BROWSER_CDP_HOME/puppeteer` jika belum ada.
- Menulis `chrome-wrapper.sh` (sets `LD_LIBRARY_PATH` + `FONTCONFIG_FILE`/`FONTCONFIG_PATH`,
  lalu `exec chrome`) dan `env.sh`; server membaca `CHROME_PATH` dari `env.sh`.

**Startup Cloud Run / AI Studio:** `server.mjs` langsung bind `PORT` (`0.0.0.0`),
lalu menjalankan `ensure-chrome.sh` secara asinkron di belakang — tidak ada
`prestart`/`predev` yang memblokir startup probe. Status provisioning terlihat di
`/health` (`chromeReady: provisioning | ready | error`); koneksi CDP yang datang
saat provisioning belum selesai akan menunggu maksimal 25 detik, atau ditolak 503.
Bisa juga dipanggil manual lewat `npm run ensure:chrome`. Idempoten.

Buka `http://localhost:3000/` untuk homepage (status, snippet kode, playground CDP).

Variabel lingkungan:
- `PORT` (default `3000`; Cloud Run menyetel `8080`)
- `HOST` (default `0.0.0.0`, wajib untuk container)
- `API_TOKEN` (default `aistudio`)
- `KEEP_ALIVE_MS` (default `600000`), `MAX_KEEP_ALIVE_MS` (default `3600000`)
- `MAX_SESSIONS` (default `4`, batas Chromium paralel)
- `CHROME_PATH`, `CHROME_EXTRA_ARGS`, `CHROME_DUMPIO=1` (debug stderr Chromium)
- `BROWSER_CDP_HOME` (default `$HOME/.browser-run-cdp`, lokasi Chrome + libs + env.sh)
- `FORCE_DEB_FETCH=1` (uji paksa unduh `.deb` walau library sistem sudah ada)

Endpoint: `/` homepage, `/health` status JSON, `/api` info JSON, `/devtools/browser` WS CDP.

## Publish ke ai.studio

1. Server listen di `0.0.0.0` + `process.env.PORT`; `npm start` menjalankan
   `prestart` (`ensure-chrome.sh`) yang menyiapkan Chrome + library tanpa root.
2. Publish dari AI Studio Build mode → Cloud Run; atur `API_TOKEN` sebagai secret server-side
   kalau ingin mengganti default `aistudio`. Tidak perlu `sudo` atau `Dockerfile` kustom.
3. Homepage otomatis mendeteksi host (`https://...ai.studio` → `wss://...ai.studio`)
   dan menampilkan endpoint + playground yang langsung bisa dipakai.

## Pakai

```bash
npm test
npm run example https://example.com
```

Atau dari klien mana pun:

```js
import puppeteer from 'puppeteer-core';
const browser = await puppeteer.connect({
  browserWSEndpoint: 'wss://<host>/devtools/browser?keep_alive=600000',
  headers: { Authorization: 'Bearer aistudio' },
});
```

Lihat tab **Contoh pemakaian** di homepage untuk Puppeteer, Playwright, Raw CDP,
konfigurasi `chrome-devtools-mcp`, dan cURL.

## Kirim cookie ke target URL

Karena frame CDP dilewatkan mentah, semua perintah cookie CDP (`Network.setCookies`,
`Network.setCookie`, `Network.getCookies`, `Storage.setCookies`) bekerja langsung.
Di homepage tersedia kolom **Cookie** (`a=b; c=d` atau JSON array `CookieParam`):
cookie disuntik lewat `Network.setCookies` sebelum `Page.navigate`, lalu ikut terkirim
di header HTTP `Cookie` ke target.

```js
const cdp = await page.createCDPSession();
await cdp.send('Network.enable');
await cdp.send('Network.setCookies', {
  cookies: [{ name: 'sid', value: 'abc123', url: 'https://example.com', path: '/' }],
});
await page.goto('https://example.com');
```

Cookie hidup hanya di proses Chromium sesi itu dan hilang saat koneksi WS ditutup.

## Catatan keamanan

Ini instance pribadi dengan token statis (`aistudio` by default). Jika dipublish publik,
ganti `API_TOKEN` ke nilai acak yang panjang: URL `?access_token=` mudah bocor lewat
log/history, sedangkan `Authorization: Bearer` tidak masuk URL. Batas `MAX_SESSIONS`
menjaga agar Cloud Run tidak kehabisan memori.


## Engine: Moli (rombak)

Engine browser sekarang **Moli** (binary Zig, satu file, hanya butuh libc/libm) —
tidak ada lagi Chromium, Puppeteer sebagai browser, maupun `vendor/libs` (73+ `.so` dihapus).
Provisioning: `ensure-moli.sh` mengunduh binary ke `$BROWSER_CDP_HOME/bin/moli`
(non-root, tanpa apt) dan menulis `env.sh` berisi `LIGHTPANDA_PATH`. Server men-spawn
`moli serve` per sesi di port bebas dan mem-proxikan frame CDP seperti sebelumnya,
sehingga kontrak eksternal (`puppeteer-core.connect`, `connectOverCDP`, MCP) tidak berubah.

Catatan batasan Moli: tidak ada rendering piksel Blink — hasil `Page.captureScreenshot`
berasal dari layout aproksimasinya (bukan pixel-accurate), dan sebagian Web API/SPA berat
tidak ter-cover. Untuk scraping/DOM/agen hemat RAM ini jauh lebih ringan (idle serve ±12MB RSS
terukur di codespace); untuk render visual persis, Chromium tetap menjadi rujukan.

## Ubuntu 22.04 (Jammy) devcontainer

Repo ini menyertakan .devcontainer/devcontainer.json berbasis mcr.microsoft.com/devcontainers/base:ubuntu22.04 agar lingkungan codespace cocok dengan machine AI Studio (Jammy, glibc 2.35). File di vendor/moli-libs adalah salinan dari paket Ubuntu 22.04 (jammy/jammy-updates), sehingga semua simbol GLIBC yang dibutuhkan tidak melebihi 2.35.
