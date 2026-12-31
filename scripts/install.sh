#!/bin/sh
set -eu

REPO="${AGX_REPO:-74percent/agents-cli}"
VERSION="${AGX_VERSION:-}"
if [ -n "$VERSION" ]; then
  case "$VERSION" in
    v*) ;;
    *) VERSION="v$VERSION" ;;
  esac
  ASSET="agx-$VERSION.tar.gz"
  URL="https://github.com/$REPO/releases/download/$VERSION/$ASSET"
else
  ASSET="agx.tar.gz"
  URL="https://github.com/$REPO/releases/latest/download/$ASSET"
fi

fail() {
  echo "agx installer: $*" >&2
  exit 1
}

command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"
command -v node >/dev/null 2>&1 || fail "Node.js >= 22.19.0 is required"
command -v npm >/dev/null 2>&1 || fail "npm is required"
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)' ||
  fail "Node.js >= 22.19.0 is required"

hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  else
    fail "sha256sum, shasum or openssl is required for checksum verification"
  fi
}

tmp="$(mktemp -d "${TMPDIR:-/tmp}/agx-install.XXXXXX")"
cleanup() {
  rm -rf "$tmp"
}
trap cleanup 0 HUP INT TERM

echo "Downloading agx from GitHub Releases..."
curl -fsSL --proto '=https' --tlsv1.2 "$URL" -o "$tmp/$ASSET" ||
  fail "download failed: $URL"
curl -fsSL --proto '=https' --tlsv1.2 "$URL.sha256" -o "$tmp/$ASSET.sha256" ||
  fail "checksum download failed: $URL.sha256"

expected="$(awk 'NF {print tolower($1); exit}' "$tmp/$ASSET.sha256")"
actual="$(hash_file "$tmp/$ASSET" | tr '[:upper:]' '[:lower:]')"
[ -n "$expected" ] && [ "$expected" = "$actual" ] ||
  fail "checksum verification failed for $ASSET"

tar -xzf "$tmp/$ASSET" -C "$tmp"
[ -f "$tmp/dist/cli.js" ] || fail "release archive is missing dist/cli.js"

echo "Installing agx and initializing the environment..."
node "$tmp/dist/cli.js" init "$@"
