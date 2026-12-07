#!/usr/bin/env bash
set -euo pipefail

# Pin Hugo Extended version for Vercel builds
TARGET_HUGO_VERSION="${HUGO_VERSION:-0.163.1}"
TARGET_HUGO_VERSION="${TARGET_HUGO_VERSION#v}"

HUGO_BIN="$(command -v hugo || true)"
NEED_INSTALL=true

if [ -n "$HUGO_BIN" ]; then
  CURRENT_VERSION="$("$HUGO_BIN" version || true)"
  echo "[vercel-build] Found existing Hugo: $CURRENT_VERSION"
  if [[ "$CURRENT_VERSION" =~ v${TARGET_HUGO_VERSION}([^0-9]|$) && "$CURRENT_VERSION" == *"+extended"* ]]; then
    NEED_INSTALL=false
  fi
fi

if [ "$NEED_INSTALL" = true ]; then
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) HUGO_ARCH="amd64" ;;
    aarch64|arm64) HUGO_ARCH="arm64" ;;
    *)
      echo "[vercel-build] Unsupported architecture: $ARCH" >&2
      exit 1
      ;;
  esac

  HUGO_DIR="${TMPDIR:-/tmp}/hugo-extended-${TARGET_HUGO_VERSION}"
  HUGO_BIN="${HUGO_DIR}/hugo"

  if [ ! -x "$HUGO_BIN" ]; then
    mkdir -p "$HUGO_DIR"
    DOWNLOAD_URL="https://github.com/gohugoio/hugo/releases/download/v${TARGET_HUGO_VERSION}/hugo_extended_${TARGET_HUGO_VERSION}_linux-${HUGO_ARCH}.tar.gz"
    echo "[vercel-build] Downloading Hugo Extended v${TARGET_HUGO_VERSION} (${HUGO_ARCH})..."
    curl -fsSL "$DOWNLOAD_URL" | tar -xz -C "$HUGO_DIR" hugo
    chmod +x "$HUGO_BIN"
  fi
fi

if [ ! -d "themes/hugo-theme-reimu/layouts" ]; then
  echo "[vercel-build] Theme submodule missing; initializing git submodules..."
  git submodule update --init --recursive
fi

echo "[vercel-build] Using Hugo: $("$HUGO_BIN" version)"

# Override baseURL dynamically per Vercel environment (production / preview).
# Priority:
#   1. Explicit SITE_BASE_URL env var (optional override)
#   2. Production domain from Vercel (auto-switches from *.vercel.app to nekomi.com.cn once bound)
#   3. Preview deployment URL
#   4. Fallback to https://nekomi.com.cn/
if [ -n "${SITE_BASE_URL:-}" ]; then
  BASE_URL="$SITE_BASE_URL"
elif [ "${VERCEL_ENV:-}" = "production" ] && [ -n "${VERCEL_PROJECT_PRODUCTION_URL:-}" ]; then
  BASE_URL="https://${VERCEL_PROJECT_PRODUCTION_URL}/"
elif [ -n "${VERCEL_URL:-}" ]; then
  BASE_URL="https://${VERCEL_URL}/"
else
  BASE_URL="https://nekomi.com.cn/"
fi

case "$BASE_URL" in
  */) ;;
  *) BASE_URL="${BASE_URL}/" ;;
esac

echo "[vercel-build] Building site with baseURL=${BASE_URL}"
"$HUGO_BIN" --gc --minify --baseURL "$BASE_URL"

echo "[vercel-build] Encoding literal '+' as '%2B' in internal URLs..."
node scripts/encode-plus-urls.mjs public "$BASE_URL"
