#!/usr/bin/env bash
# Register elys-nm-host as a Chrome native-messaging host.
#
# Usage:
#   ./scripts/install-native-host.sh <EXTENSION_ID>
#
# <EXTENSION_ID> is shown on chrome://extensions after you load the unpacked
# extension in elys-edge/extension. The host binary is built by:
#   cargo build -p elys-nm-host --release
set -euo pipefail

HOST_NAME="app.elys.nm_host"
EXT_ID="${1:-}"

if [[ -z "$EXT_ID" ]]; then
  echo "usage: $0 <EXTENSION_ID>" >&2
  echo "find the id on chrome://extensions (developer mode)" >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$REPO_ROOT/target/release/elys-nm-host"
if [[ ! -x "$BIN" ]]; then
  echo "binary not found: $BIN" >&2
  echo "build it first: cargo build -p elys-nm-host --release" >&2
  exit 1
fi

case "$(uname -s)" in
  Darwin) TARGET_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts" ;;
  Linux)  TARGET_DIR="$HOME/.config/google-chrome/NativeMessagingHosts" ;;
  *)      echo "unsupported OS; see Chrome native-messaging docs for the path" >&2; exit 1 ;;
esac

mkdir -p "$TARGET_DIR"
MANIFEST="$TARGET_DIR/$HOST_NAME.json"

cat > "$MANIFEST" <<JSON
{
  "name": "$HOST_NAME",
  "description": "ELYS native messaging host",
  "path": "$BIN",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
JSON

echo "wrote $MANIFEST"
echo "host -> $BIN"
echo "Restart Chrome, then reload the extension."
