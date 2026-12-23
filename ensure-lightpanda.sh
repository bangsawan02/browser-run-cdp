#!/usr/bin/env bash
# Provision Lightpanda (single binary, no root, no Chromium, no vendor .so).
# Dipanggil server secara async saat startup bila binary belum ada,
# dan oleh npm postinstall untuk prebuild ke .browser-cdp-cache.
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
    printf '[ensure-lightpanda] FATAL: tidak ada direktori writable\n' >&2
    exit 1
  fi
fi

BIN_DIR="$BASE/bin"
BIN="$BIN_DIR/lightpanda"
mkdir -p "$BIN_DIR"

log() { printf '[ensure-lightpanda] %s\n' "$*" >&2; }

if [ -x "$BIN" ] && "$BIN" version >/dev/null 2>&1; then
  log "sudah ada: Lightpanda $("$BIN" version) di $BIN"
elif [ -x "$HOME/.local/bin/lightpanda" ] && [ "$BIN" != "$HOME/.local/bin/lightpanda" ]; then
  cp "$HOME/.local/bin/lightpanda" "$BIN" && chmod +x "$BIN"
  log "pakai binary terpasang: $BIN"
else
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) asset="lightpanda-x86_64-linux" ;;
    aarch64|arm64) asset="lightpanda-aarch64-linux" ;;
    *) log "FATAL: arsitektur tidak didukung: $arch"; exit 1 ;;
  esac
  tmp="$BIN.tmp.$$"
  url="https://github.com/lightpanda-io/browser/releases/latest/download/$asset"
  log "unduh $asset dari GitHub releases..."
  if curl -fsSL -o "$tmp" "$url"; then
    chmod +x "$tmp" && mv -f "$tmp" "$BIN"
    log "unduh langsung OK"
  else
    log "unduh langsung gagal ($url), fallback installer resmi..."
    rm -f "$tmp"
    LIGHTPANDA_DIR="$BIN_DIR" bash -c 'curl -fsSL https://pkg.lightpanda.io/install.sh | bash'
    if [ ! -x "$BIN" ] && [ -x "$HOME/.local/bin/lightpanda" ]; then
      cp "$HOME/.local/bin/lightpanda" "$BIN" && chmod +x "$BIN"
    fi
  fi
fi

if [ ! -x "$BIN" ]; then
  log "FATAL: binary Lightpanda tidak ditemukan setelah instalasi"
  exit 1
fi

cat > "$BASE/env.sh" <<EOF
export LIGHTPANDA_PATH="$BIN"
EOF

log "SIAP: Lightpanda $("$BIN" version) di $BIN"
