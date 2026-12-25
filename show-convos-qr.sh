#!/usr/bin/env bash
# show-convos-qr.sh — Display scannable QR for Convos Production Agent
# Fixes "invalid base64url encoding" — Convos expects a base64url invite token
# at popup.convos.org/v2?i=<slug>, NOT a raw EOA hex address.
#
# Production Convos conversation created via @xmtp/convos-cli (Node 22, env production)
#   conversationId: cfb3c129e6d2eb8121fafdf32cfba897
#   inboxId:        e39220beba324478382487327673837ee6a040592eb8520b85b69afc24a6dd46
#   address:        0x5255B7E1078E09B72888D1fd0C64ce35920Cf735
#
# Usage: ./show-convos-qr.sh [--url-only] [--convo-id <id>] [--env <name>]
#   Scan with Convos app (iOS/Android) — NOT with vanilla XMTP (Converse).
set -euo pipefail

# ── Config ───────────────────────────────────────────────────────────────
DEFAULT_INVITE_URL="https://popup.convos.org/v2?i=CokBCj8BRrnkzQYP9pJPvMCc8alkA-dEUVTci0BmNHVO0yRadCmFcEfHGNcCmgEcw6ve2JGmM0aPn9_R2mxcYQ7MxeMSIOOSIL66MkR4OCSHMnZzg37moEBZLrhSC4W2mvwkpt1GGgpVbUo2WlRJN0J0IhBQcm9kdWN0aW9uIEFnZW50SABSBPCfjq8SQQmdmOdenjqDxzTEhW-3VlebtjSUmInOD-zvdLaG2PhwJu7FnyZG43-W_x70W0-HZdXzit5Eb02k0j0wEZXnrUkB"
INVITE_URL="${INVITE_URL:-$DEFAULT_INVITE_URL}"
CONVO_ID="${CONVO_ID:-cfb3c129e6d2eb8121fafdf32cfba897}"
ENV_NAME="${ENV_NAME:-production}"
URL_ONLY=0

# Vanilla XMTP EOA (legacy, for Converse / xmtp.chat — NOT for Convos app):
VANILLA_ADDRESS="0xa85dD3FbD8C2c831Ef156036F14638CcFf03b44e"
VANILLA_DM="https://convo.space/dm/${VANILLA_ADDRESS}"

print_help() {
  cat <<EOF
show-convos-qr.sh — Display a scannable base64url invite QR for the Convos production agent

Usage:
  ./show-convos-qr.sh [--url-only] [--convo-id <id>] [--env <production|dev>]

Options:
  --url-only         Print only the Convos invite URL (handy for scripts / clipboard)
  --convo-id <id>    Override conversation ID (default: ${CONVO_ID})
  --env <name>       XMTP/Convos environment (default: ${ENV_NAME})
  -h, --help         Show this help message and exit

Environment overrides:
  CONVO_ID           Conversation ID passed to \`convos conversation invite\`
  INVITE_URL         Fallback Convos invite URL (https://popup.convos.org/v2?i=...)
  ENV_NAME           XMTP/Convos environment (default: production)

Note: Scan with the Convos app (https://convos.org). For vanilla XMTP clients (Converse/Convo),
      run ./show-xmtp-qr.sh instead.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      print_help
      exit 0
      ;;
    --url-only)
      URL_ONLY=1
      shift
      ;;
    --convo-id)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        echo "show-convos-qr.sh: --convo-id requires a conversation ID. Fix: ./show-convos-qr.sh --help" >&2
        exit 2
      fi
      CONVO_ID="$2"
      shift 2
      ;;
    --env)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        echo "show-convos-qr.sh: --env requires a value (production|dev). Fix: ./show-convos-qr.sh --help" >&2
        exit 2
      fi
      ENV_NAME="$2"
      shift 2
      ;;
    *)
      echo "show-convos-qr.sh: unknown option '$1'. Fix: run './show-convos-qr.sh --help' for usage." >&2
      exit 2
      ;;
  esac
done

if [ "$URL_ONLY" = "1" ]; then
  printf '%s\n' "$INVITE_URL"
  exit 0
fi

# NVM wiring so the script works even if called from a Node-26 shell
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  # shellcheck disable=SC1090
  . "$NVM_DIR/nvm.sh"
  nvm use 22 >/dev/null 2>&1 || true
fi

# ── Header ───────────────────────────────────────────────────────────────
echo ""
echo "  Convos Production Agent — scan to chat"
echo "  ────────────────────────────────────────────"
echo "  Convo ID  : ${CONVO_ID}"
echo "  Network   : ${ENV_NAME} (XMTP production, Convos singleton inbox)"
echo "  Invite    : ${INVITE_URL}"
echo "  Tag       : UmJ6ZTI7Bt"
echo ""
echo "  Vanilla XMTP (for Converse / xmtp.chat, NOT Convos):"
echo "    ${VANILLA_DM}  (${VANILLA_ADDRESS})"
echo ""

has_cmd() { command -v "$1" >/dev/null 2>&1; }

# ── Render Convos invite QR via convos-cli (authoritative, matches app) ──
if has_cmd convos; then
  echo "  QR (Convos invite — popup.convos.org/v2?i= — base64url, scan with Convos app):"
  echo ""
  # convos prints QR to stderr and URL to stdout; we want both
  convos conversation invite "$CONVO_ID" --env "$ENV_NAME" 2>&1 | grep -v "WARN CORE" || true
  echo ""
  echo "  ✓ Above QR is base64url-valid. Previous hex address QR would always give"
  echo "    'invalid base64url encoding' in Convos — that's fixed now."
  echo ""
elif has_cmd qrencode; then
  echo "  QR (qrencode ANSIUTF8 fallback):"
  echo ""
  qrencode -t ANSIUTF8 -m 2 -o - "$INVITE_URL"
  echo ""
  echo "  Invite URL: $INVITE_URL"
  echo ""
elif has_cmd npx && has_cmd node; then
  # fallback: generic qrcode-terminal via npx/node22
  echo "  QR (fallback qrcode-terminal):"
  echo ""
  if echo "$INVITE_URL" | npx --yes -p qrcode-terminal qrcode-terminal 2>/dev/null | grep -q "▄▄"; then
    echo "$INVITE_URL" | npx --yes -p qrcode-terminal qrcode-terminal 2>/dev/null
  else
    npm install --prefix /tmp/qr-test --silent qrcode-terminal 2>/dev/null
    node -e "var q=require('/tmp/qr-test/node_modules/qrcode-terminal'); q.generate(process.argv[1], {small:false})" "$INVITE_URL"
  fi
  echo ""
  echo "  Invite URL: $INVITE_URL"
  echo ""
else
  echo "  No QR renderer found (checked: convos, qrencode, npx/node)." >&2
  echo "  Fix: install one of:" >&2
  echo "    sudo apt-get install qrencode          # native ANSI QR" >&2
  echo "    npm i -g @xmtp/convos-cli              # authoritative Convos CLI" >&2
  echo "" >&2
  echo "  Or copy this invite link directly into Convos:" >&2
  echo "    $INVITE_URL" >&2
  exit 1
fi

# ── Footer ───────────────────────────────────────────────────────────────
echo "  ────────────────────────────────────────────"
echo "  How to use (Convos):"
echo "    1. Open Convos (https://convos.org) on your phone"
echo "    2. Tap + → Scan QR (or paste invite link)"
echo "    3. Send a message — agent replies if running"
echo ""
echo "  Start / check the agent:"
echo "    convos agent serve $CONVO_ID --env $ENV_NAME"
echo "    # detached (keeps running):"
echo "    setsid -f convos agent serve $CONVO_ID --env $ENV_NAME </dev/null >>/tmp/convos-agent.log 2>&1"
echo "    convos conversations list --env $ENV_NAME --json"
echo ""
echo "  Troubleshooting:"
echo "    • 'invalid base64url' = you scanned the old hex QR. Use the QR above (popup.convos.org/v2?i=...)."
echo "    • No reply? Agent not running. Start it with the command above."
echo "    • Vanilla XMTP users: use Converse → ${VANILLA_DM}"
echo ""
