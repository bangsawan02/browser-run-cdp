#!/usr/bin/env bash
# Provision Moli (single binary, no root, no Chromium).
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
    printf '[ensure-moli] FATAL: tidak ada direktori writable\n' >&2
    exit 1
  fi
fi

BIN_DIR="$BASE/bin"
BIN="$BIN_DIR/moli"
mkdir -p "$BIN_DIR"
if [ -d "$ROOT_DIR/vendor/moli-libs" ]; then export LD_LIBRARY_PATH="$ROOT_DIR/vendor/moli-libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"; fi
if [ -f "$ROOT_DIR/vendor/moli-fonts/fonts.conf" ]; then export FONTCONFIG_FILE="$ROOT_DIR/vendor/moli-fonts/fonts.conf"; fi

log() { printf '[ensure-moli] %s\n' "$*" >&2; }
works() { [ -x "$1" ] && "$1" --version >/dev/null 2>&1; }

if works "$BIN"; then
  log "sudah ada: $("$BIN" --version | head -1) di $BIN"
elif works "$HOME/.local/bin/moli"; then
  cp "$HOME/.local/bin/moli" "$BIN" && chmod +x "$BIN"
  log "pakai binary terpasang: $BIN"
else
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) asset="moli-x86_64-unknown-linux-gnu.tar.gz" ;;
    aarch64|arm64) asset="moli-aarch64-unknown-linux-gnu.tar.gz" ;;
    *) log "FATAL: arsitektur tidak didukung: $arch"; exit 1 ;;
  esac
  tmpd="$(mktemp -d)"
  trap 'rm -rf "$tmpd"' EXIT
  url="https://github.com/lexmount/moli/releases/latest/download/$asset"
  log "unduh $asset dari GitHub releases..."
  if curl -fsSL -o "$tmpd/pkg.tar.gz" "$url" && tar -xzf "$tmpd/pkg.tar.gz" -C "$tmpd"; then
    found="$(find "$tmpd" -maxdepth 3 -name moli -type f | head -1)"
    if [ -n "$found" ]; then
      cp "$found" "$BIN" && chmod +x "$BIN"
      log "unduh langsung OK"
    fi
  fi
  if ! works "$BIN"; then
    log "fallback installer resmi..."
    curl --proto '=https' --tlsv1.2 -fsSL https://github.com/lexmount/moli/releases/latest/download/moli-installer.sh | sh
    if [ -x "$HOME/.local/bin/moli" ]; then
      cp "$HOME/.local/bin/moli" "$BIN" && chmod +x "$BIN"
    fi
  fi
fi

if ! works "$BIN"; then
  log "FATAL: binary Moli tidak ditemukan setelah instalasi"
  exit 1
fi

cat > "$BASE/env.sh" <<EOF
export MOLI_PATH="$BIN"
if [ -d "$ROOT_DIR/vendor/moli-libs" ]; then export LD_LIBRARY_PATH="$ROOT_DIR/vendor/moli-libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"; fi
if [ -f "$ROOT_DIR/vendor/moli-fonts/fonts.conf" ]; then export FONTCONFIG_FILE="$ROOT_DIR/vendor/moli-fonts/fonts.conf"; fi
EOF

log "SIAP: $("$BIN" --version | head -1) di $BIN"
