#!/usr/bin/env bash
# Provision Chromium + shared library TANPA root (untuk Google AI Studio / Cloud Run).
# Urutan: vendor/libs (bawaan proyek, offline) -> apt-get download + dpkg-deb -x ke HOME.
# Dipanggil otomatis oleh npm prestart & predev. Idempoten & cepat saat container hangat.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${BROWSER_CDP_HOME:-}" ]; then
  BASE="$BROWSER_CDP_HOME"
else
  BASE=""
  for cand in "$HOME/.browser-run-cdp" "/tmp/browser-run-cdp"; do
    if mkdir -p "$cand" 2>/dev/null && [ -w "$cand" ]; then BASE="$cand"; break; fi
  done
  if [ -z "$BASE" ]; then
    log "FATAL: tidak ada direktori writable untuk BROWSER_CDP_HOME"
    exit 1
  fi
fi
DEBS="$BASE/debs"
ROOTFS="$BASE/root"
APT="$BASE/apt"
BUNDLED_LIBS="$ROOT_DIR/vendor/libs"
BUNDLED_FONT_CONF="$ROOT_DIR/vendor/fonts.conf"
mkdir -p "$BASE" "$DEBS" "$ROOTFS" "$APT/lists/partial" "$APT/cache/archives/partial"
: > "$APT/status"

APT_OPTS=(
  -o "Dir::State::lists=$APT/lists"
  -o "Dir::Cache=$APT/cache"
  -o "Dir::Cache::archives=$APT/cache/archives"
  -o "Dir::State::status=$APT/status"
  -o "Dir::State::extended_states=$APT/extended_states"
)

log() { printf '[ensure-chrome] %s\n' "$*" >&2; }

# ---------------------------------------------------------------------------
# 1. Pastikan binary Chromium ada (diunduh ke HOME, bukan /usr)
# ---------------------------------------------------------------------------
# Paksa cache ke lokasi writable milik kita (abaikan PUPPETEER_CACHE_DIR dari environment
# buildpack yang bisa menunjuk ke path read-only / berbeda).
export PUPPETEER_CACHE_DIR="$BASE/puppeteer"
# Buildpack sering menyetel ini; bypass agar installer tetap mengunduh Chromium saat runtime.
unset PUPPETEER_SKIP_DOWNLOAD PUPPETEER_SKIP_CHROME_DOWNLOAD PUPPETEER_SKIP_FIREFOX_DOWNLOAD

find_chrome() {
  local dir
  for dir in "$PUPPETEER_CACHE_DIR" "$HOME/.cache/puppeteer" "$BASE/root/.cache/puppeteer"; do
    [ -d "$dir" ] || continue
    find "$dir" -type f \
      \( -path '*/chrome-linux64/chrome' -o -path '*/chrome-headless-shell-linux64/chrome-headless-shell' \) \
      -print -quit 2>/dev/null && return 0
  done
  return 0
}

CHROME="${CHROME_PATH:-}"
# Jika CHROME_PATH menunjuk wrapper lama, pakai binary aslinya
if [ -n "$CHROME" ] && [ -x "$CHROME" ]; then
  case "$CHROME" in
    *chrome-wrapper.sh) CHROME="" ;;
  esac
fi
if [ -z "$CHROME" ] || [ ! -x "$CHROME" ]; then
  CHROME="$(find_chrome)"
fi
if [ -z "$CHROME" ]; then
  log "Chromium belum ada -> unduh ke $PUPPETEER_CACHE_DIR (non-root)"
  INSTALL_OUT="$(cd "$ROOT_DIR" && node node_modules/puppeteer/install.mjs 2>&1)" || \
    log "WARN: install.mjs exit $? : ${INSTALL_OUT: -600}"
  [ -n "$INSTALL_OUT" ] && log "installer: $(echo "$INSTALL_OUT" | tail -3 | tr '\n' ' ')"
  CHROME="$(find_chrome)"
fi
if [ -z "$CHROME" ]; then
  # Fallback: CLI @puppeteer/browsers yang eksplisit memakai PUPPETEER_CACHE_DIR
  log "Coba fallback: puppeteer browsers install chrome"
  INSTALL_OUT="$(cd "$ROOT_DIR" && npx --no-install puppeteer browsers install chrome 2>&1)" || \
    log "WARN: browsers install exit $? : ${INSTALL_OUT: -600}"
  [ -n "$INSTALL_OUT" ] && log "installer: $(echo "$INSTALL_OUT" | tail -3 | tr '\n' ' ')"
  CHROME="$(find_chrome)"
fi
if [ -z "$CHROME" ] || [ ! -x "$CHROME" ]; then
  log "FATAL: binary Chromium tidak ditemukan | HOME=$HOME | BASE=$BASE | CACHE=$PUPPETEER_CACHE_DIR | writable=$([ -w "$BASE" ] && echo yes || echo no) | node=$(node -v 2>&1) | puppeteer_pkg=$([ -f "$ROOT_DIR/node_modules/puppeteer/package.json" ] && node -p "require('$ROOT_DIR/node_modules/puppeteer/package.json').version" || echo MISSING) | expected=$(cd "$ROOT_DIR" && node -e "import('puppeteer').then(p=>console.log(p.default.executablePath())).catch(e=>console.log('ERR:'+e.message))" 2>&1)"
  exit 1
fi
log "Chrome: $CHROME"

missing_libs() {
  ldd "$CHROME" 2>/dev/null | awk '/not found/ {print $1}' | sort -u
}
chrome_works() {
  LD_LIBRARY_PATH="$1${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$CHROME" --version >/dev/null 2>&1
}

# ---------------------------------------------------------------------------
# 2. Coba library bawaan (vendor/libs) dulu: offline, tanpa root, tanpa apt
# ---------------------------------------------------------------------------
LD_DIR="$ROOTFS/usr/lib/x86_64-linux-gnu"
LD_DIR2="$ROOTFS/lib/x86_64-linux-gnu"
FINAL_LDPATH=""
FONT_EXPORT=""

if [ -d "$BUNDLED_LIBS" ] && [ "${FORCE_DEB_FETCH:-0}" != "1" ]; then
  if [ -z "$(LD_LIBRARY_PATH="$BUNDLED_LIBS${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" missing_libs)" ] \
     && chrome_works "$BUNDLED_LIBS"; then
    FINAL_LDPATH="$BUNDLED_LIBS"
    [ -f "$BUNDLED_FONT_CONF" ] && FONT_EXPORT="export FONTCONFIG_FILE=\"$BUNDLED_FONT_CONF\""
    log "Library bawaan vendor/libs mencukupi (offline)"
  else
    log "vendor/libs tidak cocok dengan distro ini -> fallback ke unduh .deb"
  fi
fi

# ---------------------------------------------------------------------------
# 3. Fallback: unduh .deb tanpa root & ekstrak ke $BASE/root
# ---------------------------------------------------------------------------
if [ -z "$FINAL_LDPATH" ] || [ "${FORCE_DEB_FETCH:-0}" = "1" ]; then
  export LD_LIBRARY_PATH="$LD_DIR:$LD_DIR2${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  if [ -n "$(missing_libs)" ] || [ "${FORCE_DEB_FETCH:-0}" = "1" ]; then
    log "Library hilang: ${FORCE_DEB_FETCH:+force-check }$(missing_libs | tr '\n' ' ')"
    log "Fetch package list (non-root apt lists di $APT/lists)…"
    if ! apt-get "${APT_OPTS[@]}" update -qq 2>"$APT/update.err"; then
      cat "$APT/update.err" >&2
      exit 1
    fi
    grep -v 'cannot remove .*/var/cache/apt/archives/partial' "$APT/update.err" >&2 || true

    pick_pkg() {
      for candidate in $1; do
        if apt-cache "${APT_OPTS[@]}" show "$candidate" >/dev/null 2>&1; then
          printf '%s\n' "$candidate"
          return 0
        fi
      done
      return 1
    }

    declare -A MAP=(
      [libatk-1.0.so.0]="libatk1.0-0t64 libatk1.0-0"
      [libatk-bridge-2.0.so.0]="libatk-bridge2.0-0t64 libatk-bridge2.0-0"
      [libatspi.so.0]="libatspi2.0-0t64 libatspi2.0-0"
      [libcups.so.2]="libcups2t64 libcups2"
      [libasound.so.2]="libasound2t64 libasound2"
      [libgbm.so.1]="libgbm1"
      [libxkbcommon.so.0]="libxkbcommon0"
      [libXcomposite.so.1]="libxcomposite1"
      [libXdamage.so.1]="libxdamage1"
      [libXfixes.so.3]="libxfixes3"
      [libXrandr.so.2]="libxrandr2"
      [libXi.so.6]="libxi6"
      [libXrender.so.1]="libxrender1"
      [libXss.so.1]="libxss1"
      [libnss3.so]="libnss3"
      [libnspr4.so]="libnspr4"
      [libpango-1.0-0.so.0]="libpango-1.0-0"
      [libcairo.so.2]="libcairo2"
      [libdrm.so.2]="libdrm2"
      [libglib-2.0.so.0]="libglib2.0-0t64 libglib2.0-0"
      [libgmodule-2.0.so.0]="libglib2.0-0t64 libglib2.0-0"
      [libgobject-2.0.so.0]="libglib2.0-0t64 libglib2.0-0"
      [libgio-2.0.so.0]="libglib2.0-0t64 libglib2.0-0"
      [libdbus-1.so.3]="libdbus-1-3"
      [libX11.so.6]="libx11-6"
      [libX11-xcb.so.1]="libx11-xcb1"
      [libXext.so.6]="libxext6"
      [libxcb.so.1]="libxcb1"
      [libexpat.so.1]="libexpat1"
      [libfontconfig.so.1]="libfontconfig1"
      [libfreetype.so.6]="libfreetype6"
    )

    TARGET_LIBS=($(missing_libs))
    if [ "${FORCE_DEB_FETCH:-0}" = "1" ]; then
      TARGET_LIBS=("${!MAP[@]}")
    fi

    PKG_LIST=()
    for lib in "${TARGET_LIBS[@]}"; do
      if [ -n "${MAP[$lib]:-}" ]; then
        if p="$(pick_pkg "${MAP[$lib]}")"; then
          PKG_LIST+=("$p")
        else
          log "WARN: paket tidak ditemukan untuk $lib (${MAP[$lib]})"
        fi
      else
        log "WARN: tidak ada pemetaan paket untuk $lib"
      fi
    done
    for extra in fontconfig-config fonts-liberation; do
      if p="$(pick_pkg "$extra")"; then PKG_LIST+=("$p"); fi
    done

    if [ "${#PKG_LIST[@]}" -gt 0 ]; then
      UNIQUE=($(printf '%s\n' "${PKG_LIST[@]}" | sort -u))
      log "Unduh: ${UNIQUE[*]}"
      (cd "$DEBS" && apt-get "${APT_OPTS[@]}" download -y "${UNIQUE[@]}")
      for deb in "$DEBS"/*.deb; do
        dpkg-deb -x "$deb" "$ROOTFS"
      done
    fi
  fi

  if [ -n "$(missing_libs)" ] || ! chrome_works "$LD_DIR:$LD_DIR2"; then
    log "FATAL: library masih belum lengkap: $(missing_libs | tr '\n' ' ')"
    exit 1
  fi

  FINAL_LDPATH="$LD_DIR:$LD_DIR2"
  [ -n "${BUNDLED_LIBS:-}" ] && [ -d "$BUNDLED_LIBS" ] && FINAL_LDPATH="$FINAL_LDPATH:$BUNDLED_LIBS"
  [ -d "$ROOTFS/etc/fonts" ] && FONT_EXPORT="export FONTCONFIG_PATH=\"$ROOTFS/etc/fonts\""
fi

# ---------------------------------------------------------------------------
# 4. Tulis wrapper + env.sh agar server mewarisi LD_LIBRARY_PATH & CHROME_PATH
# ---------------------------------------------------------------------------
cat > "$BASE/chrome-wrapper.sh" <<EOF
#!/bin/sh
export LD_LIBRARY_PATH="$FINAL_LDPATH\${LD_LIBRARY_PATH:+\$LD_LIBRARY_PATH}"
$FONT_EXPORT
exec "$CHROME" "\$@"
EOF
chmod +x "$BASE/chrome-wrapper.sh"

cat > "$BASE/env.sh" <<EOF
export PUPPETEER_CACHE_DIR="$PUPPETEER_CACHE_DIR"
export LD_LIBRARY_PATH="$FINAL_LDPATH\${LD_LIBRARY_PATH:+\$LD_LIBRARY_PATH}"
$FONT_EXPORT
export CHROME_PATH="$BASE/chrome-wrapper.sh"
EOF

log "SIAP: $("$BASE/chrome-wrapper.sh" --version)"
