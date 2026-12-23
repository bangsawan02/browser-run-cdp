#!/usr/bin/env bash
# Provision Chromium + shared library TANPA root (untuk Google AI Studio / Cloud Run).
# Urutan: vendor/libs (bawaan proyek, offline) -> apt-get download + dpkg-deb -x ke HOME.
# Dipanggil otomatis oleh npm prestart & predev. Idempoten & cepat saat container hangat.
set -euo pipefail

log() { printf '[ensure-chrome] %s\n' "$*" >&2; }

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${BROWSER_CDP_HOME:-}" ] && mkdir -p "$BROWSER_CDP_HOME" 2>/dev/null && [ -w "$BROWSER_CDP_HOME" ]; then
  BASE="$BROWSER_CDP_HOME"
else
  BASE=""
  for cand in "${HOME:-}/.browser-run-cdp" "/tmp/browser-run-cdp"; do
    [ -n "$cand" ] && [ "$cand" != "/.browser-run-cdp" ] || continue
    if mkdir -p "$cand" 2>/dev/null && [ -w "$cand" ]; then BASE="$cand"; break; fi
  done
  if [ -z "$BASE" ]; then
    log "FATAL: tidak ada direktori writable untuk BROWSER_CDP_HOME (HOME=${HOME:-})"
    exit 1
  fi
fi
log "BASE=$BASE HOME=${HOME:-}"
DEBS="$BASE/debs"
ROOTFS="$BASE/root"
APT="$BASE/apt"
BUNDLED_LIBS="$ROOT_DIR/vendor/libs"
BUNDLED_FONT_CONF="$ROOT_DIR/vendor/fonts.conf"
mkdir -p "$BASE" "$DEBS" "$ROOTFS" "$APT/lists/partial" "$APT/cache/archives/partial" "$APT/log"
: > "$APT/status"
: > "$APT/extended_states"

APT_OPTS=(
  -o "Dir::State::lists=$APT/lists"
  -o "Dir::Cache=$APT/cache"
  -o "Dir::Cache::archives=$APT/cache/archives"
  -o "Dir::Cache::pkgcache=$APT/pkgcache.bin"
  -o "Dir::Cache::srcpkgcache=$APT/srcpkgcache.bin"
  -o "Dir::State::status=$APT/status"
  -o "Dir::State::extended_states=$APT/extended_states"
  -o "Dir::Log=$APT/log"
  -o "Debug::NoLocking=1"
  -o "APT::Get::List-Cleanup=0"
  -o "Acquire::Languages=none"
  -o "Acquire::ForceIPv4=true"
  -o "Acquire::http::Timeout=20"
  -o "Acquire::Retries=2"
)

# ---------------------------------------------------------------------------
# 1. Pastikan binary Chromium ada (diunduh ke HOME, bukan /usr)
# ---------------------------------------------------------------------------
# Paksa cache ke lokasi writable milik kita (abaikan PUPPETEER_CACHE_DIR dari environment
# buildpack yang bisa menunjuk ke path read-only / berbeda).
export PUPPETEER_CACHE_DIR="$BASE/puppeteer"
# Buildpack sering menyetel ini; bypass agar installer tetap mengunduh Chromium saat runtime.
unset PUPPETEER_SKIP_DOWNLOAD PUPPETEER_SKIP_CHROME_DOWNLOAD PUPPETEER_SKIP_FIREFOX_DOWNLOAD

find_chrome() {
  local dir found=""
  local dirs=("$PUPPETEER_CACHE_DIR")
  if [ "${PREBUILD_INTO_BASE:-0}" != "1" ]; then
    dirs+=("$ROOT_DIR/.browser-cdp-cache/puppeteer" "${HOME:-}/.cache/puppeteer" "$BASE/root/.cache/puppeteer")
  fi
  for dir in "${dirs[@]}"; do
    [ -d "$dir" ] || continue
    found="$(find "$dir" -type f -path '*/chrome-headless-shell-linux64/chrome-headless-shell' -print -quit 2>/dev/null || true)"
    if [ -n "$found" ] && [ -x "$found" ]; then
      printf '%s' "$found"
      return 0
    fi
  done
  for dir in "${dirs[@]}"; do
    [ -d "$dir" ] || continue
    found="$(find "$dir" -type f -path '*/chrome-linux64/chrome' -print -quit 2>/dev/null || true)"
    if [ -n "$found" ] && [ -x "$found" ]; then
      printf '%s' "$found"
      return 0
    fi
  done
  if [ "${PREBUILD_INTO_BASE:-0}" != "1" ] && [ -d "$ROOT_DIR/node_modules/puppeteer" ]; then
    found="$(cd "$ROOT_DIR" && node -e "import('puppeteer').then(p => { try { console.log(p.default.executablePath() || ''); } catch {} })" 2>/dev/null || true)"
    if [ -n "$found" ] && [ -x "$found" ]; then
      printf '%s' "$found"
      return 0
    fi
  fi
  return 0
}

chrome_exit_code() {
  local bin="$1"
  local extra_ld="${2:-}"
  local rc=0
  if [ -n "$extra_ld" ]; then
    LD_LIBRARY_PATH="$extra_ld${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$bin" --version >/dev/null 2>&1 || rc=$?
  else
    "$bin" --version >/dev/null 2>&1 || rc=$?
  fi
  return "$rc"
}

missing_libs_for() {
  ldd "$1" 2>/dev/null | awk '/not found/ {print $1}' | sort -u
}

is_corrupt_binary() {
  local bin="$1"
  [ -x "$bin" ] || return 0
  if [ -z "$(missing_libs_for "$bin")" ]; then
    local rc=0
    chrome_exit_code "$bin" "" || rc=$?
    # 139=SIGSEGV, 135=SIGBUS, 132=SIGILL, 126/127=exec format/truncated
    if [ "$rc" -eq 139 ] || [ "$rc" -eq 135 ] || [ "$rc" -eq 132 ] || [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ]; then
      return 0
    fi
  fi
  return 1
}

download_fast_headless_shell() {
  local ver=""
  ver="$(cd "$ROOT_DIR" && node -e "import('puppeteer').then(p => { const m = String(p.default.executablePath()||'').match(/linux-([0-9.]+)/); if (m) console.log(m[1]); })" 2>/dev/null || true)"
  [ -n "$ver" ] || return 1
  command -v curl >/dev/null 2>&1 || return 1

  local url="https://storage.googleapis.com/chrome-for-testing-public/${ver}/linux64/chrome-headless-shell-linux64.zip"
  local zip="$BASE/chrome-headless-shell-${ver}.zip.part"
  local parent="$PUPPETEER_CACHE_DIR/chrome-headless-shell"
  local dest="$parent/linux-${ver}"
  local stage="$parent/.linux-${ver}.tmp"

  rm -rf "$stage" "$zip"
  mkdir -p "$parent" "$stage"

  log "Mengunduh chrome-headless-shell ${ver} via curl…"
  if ! curl -fSL --retry 2 --connect-timeout 15 --max-time 240 -o "$zip" "$url" 2>&1; then
    log "WARN: curl download gagal"
    rm -rf "$stage" "$zip"
    return 1
  fi

  log "Mengekstrak arsip chrome-headless-shell…"
  if command -v unzip >/dev/null 2>&1; then
    if ! unzip -qo "$zip" -d "$stage"; then
      log "WARN: unzip gagal"
      rm -rf "$stage" "$zip"
      return 1
    fi
  elif command -v python3 >/dev/null 2>&1; then
    if ! python3 -m zipfile -e "$zip" "$stage"; then
      log "WARN: python3 zipfile gagal"
      rm -rf "$stage" "$zip"
      return 1
    fi
    chmod +x "$stage/chrome-headless-shell-linux64/chrome-headless-shell" 2>/dev/null || true
  elif [ -f "$ROOT_DIR/node_modules/extract-zip/index.js" ]; then
    log "Ekstrak via Node extract-zip…"
    if ! (cd "$ROOT_DIR" && node -e "import('extract-zip').then(m => m.default(process.argv[1], { dir: process.argv[2] }))" "$zip" "$stage"); then
      log "WARN: extract-zip gagal"
      rm -rf "$stage" "$zip"
      return 1
    fi
  else
    log "WARN: unzip/python3/extract-zip tidak tersedia"
    rm -rf "$stage" "$zip"
    return 1
  fi

  rm -f "$zip"
  if [ ! -f "$stage/chrome-headless-shell-linux64/chrome-headless-shell" ]; then
    log "WARN: binary tidak ditemukan setelah ekstrak"
    rm -rf "$stage"
    return 1
  fi
  chmod +x "$stage/chrome-headless-shell-linux64/chrome-headless-shell"
  rm -rf "$dest"
  mv "$stage" "$dest"
  log "Ekstrak selesai: $dest/chrome-headless-shell-linux64/chrome-headless-shell"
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
if [ -n "$CHROME" ] && is_corrupt_binary "$CHROME"; then
  log "WARN: binary Chromium korup/segfault ($CHROME) — menghapus untuk unduh ulang"
  case "$CHROME" in
    "$PUPPETEER_CACHE_DIR"/*) rm -rf "$(dirname "$(dirname "$CHROME")")" ;;
  esac
  CHROME=""
fi
if [ -z "$CHROME" ]; then
  download_fast_headless_shell || true
  CHROME="$(find_chrome)"
fi
if [ -z "$CHROME" ]; then
  log "Fallback: unduh chrome-headless-shell via puppeteer CLI (atomic staging)"
  STAGE_CACHE="$BASE/puppeteer.staging"
  rm -rf "$STAGE_CACHE"
  mkdir -p "$STAGE_CACHE"
  : > "$BASE/install.log"
  if (cd "$ROOT_DIR" && PUPPETEER_CACHE_DIR="$STAGE_CACHE" timeout 240 ./node_modules/.bin/puppeteer browsers install chrome-headless-shell 2>&1 | tee "$BASE/install.log" >&2); then
    mkdir -p "$PUPPETEER_CACHE_DIR/chrome-headless-shell"
    cp -a "$STAGE_CACHE/chrome-headless-shell/." "$PUPPETEER_CACHE_DIR/chrome-headless-shell/" 2>/dev/null || true
    rm -rf "$STAGE_CACHE"
  else
    log "WARN: puppeteer CLI gagal/timeout: $(tail -c 400 "$BASE/install.log" | tr '\r\n' ' ')"
    rm -rf "$STAGE_CACHE"
  fi
  CHROME="$(find_chrome)"
fi
if [ -z "$CHROME" ] || [ ! -x "$CHROME" ]; then
  log "FATAL: binary Chromium tidak ditemukan | HOME=${HOME:-} | BASE=$BASE | CACHE=$PUPPETEER_CACHE_DIR | writable=$([ -w "$BASE" ] && echo yes || echo no) | node=$(node -v 2>&1) | puppeteer_pkg=$([ -f "$ROOT_DIR/node_modules/puppeteer/package.json" ] && node -p "require('$ROOT_DIR/node_modules/puppeteer/package.json').version" || echo MISSING) | expected=$(cd "$ROOT_DIR" && node -e "import('puppeteer').then(p=>console.log(p.default.executablePath())).catch(e=>console.log('ERR:'+e.message))" 2>&1)"
  exit 1
fi
log "Chrome: $CHROME"

missing_libs() {
  missing_libs_for "$CHROME"
}
chrome_works() {
  chrome_exit_code "$CHROME" "${1:-}"
}

# ---------------------------------------------------------------------------
# 2. Cek library sistem dulu -> lalu vendor/libs -> lalu apt-get download
# ---------------------------------------------------------------------------
LD_DIR="$ROOTFS/usr/lib/x86_64-linux-gnu"
LD_NSS="$LD_DIR/nss"
LD_DIR2="$ROOTFS/lib/x86_64-linux-gnu"
LD_ALL="$LD_DIR:$LD_NSS:$LD_DIR2"
FINAL_LDPATH=""
FONT_EXPORT=""
USE_SYSTEM_LIBS=0

nss_ready_in() {
  [ -f "/usr/lib/x86_64-linux-gnu/nss/libsoftokn3.so" ] \
    || [ -f "/lib/x86_64-linux-gnu/nss/libsoftokn3.so" ] \
    || [ -f "$1/libsoftokn3.so" ]
}

all_missing_libs() {
  {
    missing_libs_for "$CHROME"
    if [ -f "$LD_NSS/libsoftokn3.so" ]; then
      missing_libs_for "$LD_NSS/libsoftokn3.so"
    fi
  } | sort -u
}

prebuild_libs_ready() {
  local req
  for req in \
    libasound.so.2 \
    libatk-1.0.so.0 \
    libatk-bridge-2.0.so.0 \
    libatspi.so.0 \
    libdbus-1.so.3 \
    libdrm.so.2 \
    libexpat.so.1 \
    libgbm.so.1 \
    libglib-2.0.so.0 \
    libnspr4.so \
    libnss3.so \
    libsqlite3.so.0 \
    libwayland-server.so.0 \
    libX11.so.6 \
    libXau.so.6 \
    libxcb.so.1 \
    libxcb-randr.so.0 \
    libXcomposite.so.1 \
    libXdamage.so.1 \
    libXdmcp.so.6 \
    libXext.so.6 \
    libXfixes.so.3 \
    libXi.so.6 \
    libxkbcommon.so.0 \
    libXrandr.so.2 \
    libXrender.so.1 \
    libbsd.so.0 \
    libmd.so.0; do
    [ -e "$LD_DIR/$req" ] || [ -e "$LD_DIR2/$req" ] || return 1
  done
  [ -e "$LD_NSS/libsoftokn3.so" ] || return 1
  [ -z "$(LD_LIBRARY_PATH="$LD_ALL${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" all_missing_libs)" ] \
    && chrome_works "$LD_ALL"
}

bundled_libs_ready() {
  [ -d "$BUNDLED_LIBS" ] || return 1
  nss_ready_in "$BUNDLED_LIBS" || return 1
  [ -z "$(LD_LIBRARY_PATH="$BUNDLED_LIBS${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" missing_libs)" ] || return 1
  if [ -f "$BUNDLED_LIBS/libsoftokn3.so" ]; then
    [ -z "$(LD_LIBRARY_PATH="$BUNDLED_LIBS${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" missing_libs_for "$BUNDLED_LIBS/libsoftokn3.so")" ] || return 1
  fi
  chrome_works "$BUNDLED_LIBS"
}

# Prioritaskan vendor/libs (offline, Ubuntu 22.04 / GLIBC <= 2.34) sebelum apt-get.
# Saat postinstall (PREBUILD_INTO_BASE=1), selalu pakai vendor/libs jika valid agar
# chrome-wrapper.sh portabel untuk Cloud Run tanpa mengandalkan library container build.
PREBUILD_SKIP_APT=0
if [ "${FORCE_DEB_FETCH:-0}" != "1" ] && bundled_libs_ready; then
  if [ "${PREBUILD_INTO_BASE:-0}" = "1" ] || [ -n "$(missing_libs)" ] || ! nss_ready_in "$LD_NSS" || ! chrome_works ""; then
    FINAL_LDPATH="$BUNDLED_LIBS"
    [ -f "$BUNDLED_FONT_CONF" ] && FONT_EXPORT="export FONTCONFIG_FILE=\"$BUNDLED_FONT_CONF\""
    PREBUILD_SKIP_APT=1
    log "Library bawaan vendor/libs mencukupi (offline)"
  else
    USE_SYSTEM_LIBS=1
    log "Library sistem sudah mencukupi"
  fi
elif { [ "${PREBUILD_LIBS:-0}" = "1" ] || [ "${PREBUILD_LIBS:-0}" = "auto" ]; } && [ "${FORCE_DEB_FETCH:-0}" != "1" ]; then
  if prebuild_libs_ready; then
    FINAL_LDPATH="$LD_ALL"
    [ -d "$ROOTFS/etc/fonts" ] && FONT_EXPORT="export FONTCONFIG_PATH=\"$ROOTFS/etc/fonts\""
    PREBUILD_SKIP_APT=1
    log "Library .deb sudah ter-bundle di $ROOTFS (cache valid)"
  else
    HAS_UBUNTU=0; HAS_DEBIAN=0
    grep -rq "archive.ubuntu.com\|security.ubuntu.com" /etc/apt/sources.list /etc/apt/sources.list.d/ 2>/dev/null && HAS_UBUNTU=1 || true
    grep -rq "deb.debian.org" /etc/apt/sources.list /etc/apt/sources.list.d/ 2>/dev/null && HAS_DEBIAN=1 || true
    if [ "$HAS_UBUNTU" -eq 1 ] && [ "$HAS_DEBIAN" -eq 1 ]; then
      if grep -q "archive.ubuntu.com\|security.ubuntu.com" /etc/apt/sources.list 2>/dev/null; then
        APT_OPTS+=(
          -o "Dir::Etc::sourcelist=/etc/apt/sources.list"
          -o "Dir::Etc::sourceparts=-"
        )
        log "PREBUILD_LIBS: memakai repo Ubuntu jammy saja untuk bake ke $ROOTFS"
        FORCE_DEB_FETCH=1
      elif [ "${PREBUILD_LIBS:-0}" = "1" ]; then
        log "PREBUILD_LIBS=1: bake library .deb ke $ROOTFS"
        FORCE_DEB_FETCH=1
      fi
    elif [ "$HAS_UBUNTU" -eq 1 ] || [ "${PREBUILD_LIBS:-0}" = "1" ]; then
      log "PREBUILD_LIBS: bake library .deb ke $ROOTFS untuk Cloud Run"
      FORCE_DEB_FETCH=1
    fi
  fi
fi

if [ "$PREBUILD_SKIP_APT" = "1" ] || [ "$USE_SYSTEM_LIBS" = "1" ]; then
  :
elif [ "${FORCE_DEB_FETCH:-0}" != "1" ] && [ -z "$(missing_libs)" ] && nss_ready_in "$LD_NSS" && chrome_works ""; then
  USE_SYSTEM_LIBS=1
  log "Library sistem sudah mencukupi"
elif [ -d "$BUNDLED_LIBS" ] && [ "${FORCE_DEB_FETCH:-0}" != "1" ]; then
  log "vendor/libs tidak cocok dengan distro ini -> fallback ke unduh .deb"
fi

# ---------------------------------------------------------------------------
# 3. Fallback: unduh .deb tanpa root & ekstrak ke $BASE/root
# ---------------------------------------------------------------------------
if [ "$USE_SYSTEM_LIBS" != "1" ] && { [ -z "$FINAL_LDPATH" ] || [ "${FORCE_DEB_FETCH:-0}" = "1" ]; }; then
  export LD_LIBRARY_PATH="$LD_ALL${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  if [ -n "$(missing_libs)" ] || [ "${FORCE_DEB_FETCH:-0}" = "1" ]; then
    log "Library hilang: ${FORCE_DEB_FETCH:+force-check }$(missing_libs | tr '\n' ' ')"
    log "Fetch package list (non-root apt lists di $APT/lists)…"
    APT_RC=0
    (timeout 120 apt-get "${APT_OPTS[@]}" update 2>&1 || exit $?) \
      | grep -v "cannot remove '/var/cache/apt/" >&2 || APT_RC=${PIPESTATUS[0]}
    if [ "$APT_RC" -ne 0 ]; then
      log "FATAL: apt-get update gagal (exit=$APT_RC)"
      exit 1
    fi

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
      [libnssutil3.so]="libnss3"
      [libsmime3.so]="libnss3"
      [libnspr4.so]="libnspr4"
      [libplc4.so]="libnspr4"
      [libplds4.so]="libnspr4"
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
      [libxcb-randr.so.0]="libxcb-randr0"
      [libxcb-render.so.0]="libxcb-render0"
      [libxcb-shm.so.0]="libxcb-shm0"
      [libxcb-dri3.so.0]="libxcb-dri3-0"
      [libxcb-present.so.0]="libxcb-present0"
      [libxcb-sync.so.1]="libxcb-sync0"
      [libxcb-xfixes.so.0]="libxcb-xfixes0"
      [libxshmfence.so.1]="libxshmfence1"
      [libpciaccess.so.0]="libpciaccess0"
      [libglapi.so.0]="libglapi-mesa"
      [libXau.so.6]="libxau6"
      [libXdmcp.so.6]="libxdmcp6"
      [libexpat.so.1]="libexpat1"
      [libfontconfig.so.1]="libfontconfig1"
      [libfreetype.so.6]="libfreetype6"
      [libwayland-server.so.0]="libwayland-server0"
      [libpcre2-8.so.0]="libpcre2-8-0"
      [libffi.so.8]="libffi8"
      [libbsd.so.0]="libbsd0"
      [libmd.so.0]="libmd0"
      [libsystemd.so.0]="libsystemd0"
      [libgcrypt.so.20]="libgcrypt20"
      [libgpg-error.so.0]="libgpg-error0"
      [liblz4.so.1]="liblz4-1"
      [libcap.so.2]="libcap2"
      [libmount.so.1]="libmount1"
      [libblkid.so.1]="libblkid1"
      [libselinux.so.1]="libselinux1"
      [libsqlite3.so.0]="libsqlite3-0"
      [libz.so.1]="zlib1g"
    )

    for pass in 1 2 3 4 5 6; do
      TARGET_LIBS=($(all_missing_libs))
      if [ "$pass" -eq 1 ] && [ "${FORCE_DEB_FETCH:-0}" = "1" ]; then
        TARGET_LIBS=(
          libasound.so.2 libatk-1.0.so.0 libatk-bridge-2.0.so.0 libatspi.so.0
          libdbus-1.so.3 libdrm.so.2 libexpat.so.1 libgbm.so.1
          libglib-2.0.so.0 libnspr4.so libnss3.so libsqlite3.so.0
          libwayland-server.so.0 libX11.so.6 libXau.so.6 libxcb.so.1
          libxcb-randr.so.0 libXcomposite.so.1 libXdamage.so.1 libXdmcp.so.6
          libXext.so.6 libXfixes.so.3 libXi.so.6 libxkbcommon.so.0
          libXrandr.so.2 libXrender.so.1 libbsd.so.0 libmd.so.0
        )
      fi
      [ "${#TARGET_LIBS[@]}" -eq 0 ] && [ "$pass" -gt 1 ] && break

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
      if [ "$pass" -eq 1 ]; then
        for extra in fontconfig-config fonts-liberation libnss3 libnspr4 libsqlite3-0 libdrm2 libwayland-server0 libxau6 libxcb-randr0 libxdmcp6 libxi6 libxrender1 libbsd0 libmd0; do
          if p="$(pick_pkg "$extra")"; then PKG_LIST+=("$p"); fi
        done
      fi

      [ "${#PKG_LIST[@]}" -eq 0 ] && break
      UNIQUE=($(printf '%s\n' "${PKG_LIST[@]}" | sort -u))
      log "Unduh (pass $pass): ${UNIQUE[*]}"
      if ! (cd "$DEBS" && timeout 120 apt-get "${APT_OPTS[@]}" download -y "${UNIQUE[@]}" 2>&1 | grep -v "cannot remove '/var/cache/apt/" >&2); then
        log "WARN: apt-get download pass $pass gagal/sebagian"
      fi
      for deb in "$DEBS"/*.deb; do
        [ -f "$deb" ] || continue
        dpkg-deb -x "$deb" "$ROOTFS"
        rm -f "$deb"
      done
    done
  fi

  if [ -n "$(all_missing_libs)" ] || ! nss_ready_in "$LD_NSS" || ! chrome_works "$LD_ALL"; then
    log "FATAL: library masih belum lengkap: $(all_missing_libs | tr '\n' ' ') (nss=$(nss_ready_in "$LD_NSS" && echo ok || echo MISSING_libsoftokn3.so))"
    exit 1
  fi

  FINAL_LDPATH="$LD_ALL"
  [ -d "$ROOTFS/etc/fonts" ] && FONT_EXPORT="export FONTCONFIG_PATH=\"$ROOTFS/etc/fonts\""
fi

# ---------------------------------------------------------------------------
# 4. Tulis wrapper + env.sh agar server mewarisi LD_LIBRARY_PATH & CHROME_PATH
# ---------------------------------------------------------------------------
LD_EXPORT=""
if [ -n "$FINAL_LDPATH" ]; then
  LD_EXPORT="export LD_LIBRARY_PATH=\"$FINAL_LDPATH\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}\""
fi
CACHE_EXPORT=""
if [ -d "$PUPPETEER_CACHE_DIR" ]; then
  CACHE_EXPORT="export PUPPETEER_CACHE_DIR=\"$PUPPETEER_CACHE_DIR\""
fi

REL_CHROME="$CHROME"
case "$CHROME" in
  "$BASE"/*) REL_CHROME="\$BASE/${CHROME#"$BASE"/}" ;;
esac

WRAP_LD=""
if [ -n "$FINAL_LDPATH" ]; then
  if [ "$FINAL_LDPATH" = "$LD_ALL" ]; then
    WRAP_LD="export LD_LIBRARY_PATH=\"\$BASE/root/usr/lib/x86_64-linux-gnu:\$BASE/root/usr/lib/x86_64-linux-gnu/nss:\$BASE/root/lib/x86_64-linux-gnu\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}\""
  elif [ "$FINAL_LDPATH" = "$BUNDLED_LIBS" ] && [ "$BASE" = "$ROOT_DIR/.browser-cdp-cache" ]; then
    WRAP_LD="export LD_LIBRARY_PATH=\"\$(dirname \"\$BASE\")/vendor/libs\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}\""
  else
    WRAP_LD="export LD_LIBRARY_PATH=\"$FINAL_LDPATH\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}\""
  fi
fi

WRAP_FONT="$FONT_EXPORT"
if [ -n "$FONT_EXPORT" ]; then
  case "$FONT_EXPORT" in
    *"$BASE"/root/etc/fonts*) WRAP_FONT="export FONTCONFIG_PATH=\"\${FONTCONFIG_PATH:-\$BASE/root/etc/fonts}\"" ;;
    *"$BUNDLED_FONT_CONF"*)
      if [ "$BASE" = "$ROOT_DIR/.browser-cdp-cache" ]; then
        WRAP_FONT="export FONTCONFIG_FILE=\"\${FONTCONFIG_FILE:-\$(dirname \"\$BASE\")/vendor/fonts.conf}\""
      else
        WRAP_FONT="export FONTCONFIG_FILE=\"\${FONTCONFIG_FILE:-$BUNDLED_FONT_CONF}\""
      fi
      ;;
  esac
fi

cat > "$BASE/chrome-wrapper.sh" <<EOF
#!/bin/sh
BASE="\$(cd "\$(dirname "\$0")" && pwd)"
$WRAP_LD
$WRAP_FONT
exec "$REL_CHROME" "\$@"
EOF
chmod +x "$BASE/chrome-wrapper.sh"

cat > "$BASE/env.sh" <<EOF
$CACHE_EXPORT
$LD_EXPORT
$FONT_EXPORT
export CHROME_PATH="$BASE/chrome-wrapper.sh"
EOF

if [ "${PREBUILD_INTO_BASE:-0}" = "1" ]; then
  rm -rf "$APT" "$DEBS" "$BASE/install.log"
fi

log "SIAP: $("$BASE/chrome-wrapper.sh" --version)"
