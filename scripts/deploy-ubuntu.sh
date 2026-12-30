#!/bin/sh
set -eu
SRC_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DEST="$HOME/.agents/cli"
NODE_BIN=$(command -v node)
case "$("$NODE_BIN" -v)" in
  v26.*) ;;
  *) echo "需要 Node.js 26.x（当前 $("$NODE_BIN" -v)）" >&2; exit 1 ;;
esac

mkdir -p "$DEST/lib/assets" "$DEST/bin" "$DEST/apps" "$DEST/config" "$DEST/credentials" "$DEST/logs" "$DEST/staging" "$DEST/backups" "$DEST/lock"
cp "$SRC_DIR"/src/*.mjs "$DEST/lib/"
cp "$SRC_DIR"/assets/* "$DEST/lib/assets/"
chmod 700 "$DEST" "$DEST/credentials" "$DEST/logs" "$DEST/staging" "$DEST/backups" "$DEST/lock"
chmod 600 "$DEST/lib/assets/codex-deepseek-models.json" 2>/dev/null || true
"$NODE_BIN" --input-type=module -e "import { ensureRootDirs, ensureLaunchers } from 'file://$DEST/lib/manager.mjs'; ensureRootDirs(); ensureLaunchers();"
echo "已同步到 $DEST（源码：$SRC_DIR）"
echo "入口：$DEST/bin/agents"
