#!/bin/sh
set -eu
umask 077
OS_NAME=$(uname -s)
if [ "$OS_NAME" != Linux ] && [ "$OS_NAME" != Darwin ]; then
  echo "Deployment requires Linux, WSL, or macOS (found $OS_NAME)." >&2
  exit 1
fi
SRC_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=$(command -v node)
NODE_VERSION=$("$NODE_BIN" -v 2>/dev/null || true)
NODE_MAJOR=${NODE_VERSION#v}
NODE_REST=${NODE_MAJOR#*.}
NODE_MAJOR=${NODE_MAJOR%%.*}
NODE_MINOR=${NODE_REST%%.*}
case "$NODE_MAJOR$NODE_MINOR" in
  ''|*[!0-9]*) echo "Invalid Node.js version: $NODE_VERSION" >&2; exit 1 ;;
esac
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 19 ]; }; then
  echo "Requires Node.js >= 22.19.0 (found $NODE_VERSION)" >&2
  exit 1
fi
if [ ! -f "$SRC_DIR/dist/cli.js" ]; then
  echo "Missing dist/cli.js — run 'npm run build' first." >&2
  exit 1
fi

exec "$NODE_BIN" "$SRC_DIR/scripts/deploy.mjs"
