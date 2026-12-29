#!/usr/bin/env bash
# User-local installation for Linux and macOS.
set -euo pipefail
SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v node >/dev/null || { echo 'Node.js >= 23.6 is required.' >&2; exit 1; }
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 23 || major === 23 && minor >= 6 ? 0 : 1)' ||
  { echo 'Node.js >= 23.6 is required.' >&2; exit 1; }
VERSION="$(node -p 'require(process.argv[1]).version' "$SOURCE/package.json")"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$ ]] || exit 1
ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/light-harness"
BIN="$HOME/.local/bin"
TARGET="$ROOT/versions/$VERSION"
SHIM="$BIN/light-harness"
mkdir -p "$ROOT/versions" "$BIN"
if [ -e "$SHIM" ] && ! sed -n '2p' "$SHIM" | LC_ALL=C grep -Fxq '# light-harness managed shim'; then
  echo "Command already exists: $SHIM" >&2
  exit 1
fi
LOCK="$ROOT/versions/.install-lock"
if ! mkdir "$LOCK"; then
  echo "Another Light Harness installation is using $ROOT" >&2
  exit 1
fi
STAGE=""
TEMP_SHIM=""
cleanup() {
  if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then rm -rf -- "$STAGE"; fi
  if [ -n "$TEMP_SHIM" ] && [ -f "$TEMP_SHIM" ]; then rm -f -- "$TEMP_SHIM"; fi
  rmdir -- "$LOCK"
}
trap cleanup EXIT
if [ ! -e "$TARGET" ]; then
  STAGE="$(mktemp -d "$ROOT/versions/.install-XXXXXXXX")"
  cp -R "$SOURCE/src" "$STAGE/"
  cp "$SOURCE/package.json" "$SOURCE/LICENSE" "$STAGE/"
  touch "$STAGE/.installed"
  mv "$STAGE" "$TARGET"
elif [ ! -f "$TARGET/.installed" ]; then
  echo "Installation directory exists without a completion marker: $TARGET" >&2
  exit 1
fi
TEMP_SHIM="$(mktemp "$BIN/.light-harness-XXXXXXXX")"
printf '#!/usr/bin/env bash\n# light-harness managed shim\nexec node %q "$@"\n' "$TARGET/src/cli.ts" > "$TEMP_SHIM"
chmod 755 "$TEMP_SHIM"
mv -f "$TEMP_SHIM" "$SHIM"
printf 'Light Harness %s: %s\n' "$VERSION" "$SHIM"
