#!/bin/sh
# dsh-acp-wrapper.sh — CLI entrypoint OpenMausBot invokes for every Haven Web3
# DeepSeek Harness engine instance (`dsh-music`, `dsh-movies`, `dsh-tv`,
# `dsh-games`, `dsh-stepmania`, `dsh-guitar`, plus legacy `deepseek`).
#
# - Routes `HAVEN_DOMAIN=<domain>` to isolated `DSH_HOME=/data/domains/<domain>/dsh`
#   and rewrites `--profile acp` -> `--profile acp-<domain>` when that specialist
#   profile is installed, giving each domain genuine plugin-level tool scoping
#   and cryptographic wallet isolation.
# - Preserves stdout untouched for `--version` / `--help` / `--dump-config`
#   probes so OpenMausBot's version check succeeds.
# - Preloads `acp-stdout-guard.mjs` + `no-body-timeout.cjs` on live ACP runs.
set -eu

if [ -n "${HAVEN_DOMAIN:-}" ] && [ -z "${DSH_HOME:-}" ]; then
  export DSH_HOME="/data/domains/${HAVEN_DOMAIN}/dsh"
else
  export DSH_HOME="${DSH_HOME:-/data/dsh}"
fi
export DSH_TELEMETRY_DISABLED=1

if [ -z "${PROWLARR_API_KEY:-}" ] && [ -r /data/keys/prowlarr.key ]; then
  PROWLARR_API_KEY=$(cat /data/keys/prowlarr.key)
  export PROWLARR_API_KEY
fi

# Fill missing model env vars from /data/keys/model.env (written by entrypoint.sh
# when the container starts with MODEL_* / DEEPSEEK_API_KEY) without clobbering
# anything OpenMausBot explicitly injected.
if [ -r /data/keys/model.env ]; then
  SAVED_ENABLE_OFM="${ENABLE_OFM:-}"
  SAVED_OFM_HOME="${OFM_HOME:-}"
  SAVED_OFM_PORT="${OFM_PORT:-}"
  SAVED_OFM_MODEL_ID="${OFM_MODEL_ID:-}"
  SAVED_MODEL_BASE_URL="${MODEL_BASE_URL:-}"
  SAVED_MODEL_ID="${MODEL_ID:-}"
  SAVED_MODEL_API_KEY="${MODEL_API_KEY:-}"
  SAVED_MODEL_API_PROTOCOL="${MODEL_API_PROTOCOL:-}"
  SAVED_MODEL_CONTEXT_WINDOW="${MODEL_CONTEXT_WINDOW:-}"
  SAVED_MODEL_MAX_OUTPUT_TOKENS="${MODEL_MAX_OUTPUT_TOKENS:-}"
  SAVED_MODEL_REASONING_EFFORT="${MODEL_REASONING_EFFORT:-}"
  SAVED_DEEPSEEK_API_KEY="${DEEPSEEK_API_KEY:-}"
  # shellcheck disable=SC1091
  . /data/keys/model.env
  [ -n "$SAVED_ENABLE_OFM" ] && ENABLE_OFM="$SAVED_ENABLE_OFM"
  [ -n "$SAVED_OFM_HOME" ] && OFM_HOME="$SAVED_OFM_HOME"
  [ -n "$SAVED_OFM_PORT" ] && OFM_PORT="$SAVED_OFM_PORT"
  [ -n "$SAVED_OFM_MODEL_ID" ] && OFM_MODEL_ID="$SAVED_OFM_MODEL_ID"
  [ -n "$SAVED_MODEL_BASE_URL" ] && MODEL_BASE_URL="$SAVED_MODEL_BASE_URL"
  [ -n "$SAVED_MODEL_ID" ] && MODEL_ID="$SAVED_MODEL_ID"
  [ -n "$SAVED_MODEL_API_KEY" ] && MODEL_API_KEY="$SAVED_MODEL_API_KEY"
  [ -n "$SAVED_MODEL_API_PROTOCOL" ] && MODEL_API_PROTOCOL="$SAVED_MODEL_API_PROTOCOL"
  [ -n "$SAVED_MODEL_CONTEXT_WINDOW" ] && MODEL_CONTEXT_WINDOW="$SAVED_MODEL_CONTEXT_WINDOW"
  [ -n "$SAVED_MODEL_MAX_OUTPUT_TOKENS" ] && MODEL_MAX_OUTPUT_TOKENS="$SAVED_MODEL_MAX_OUTPUT_TOKENS"
  [ -n "$SAVED_MODEL_REASONING_EFFORT" ] && MODEL_REASONING_EFFORT="$SAVED_MODEL_REASONING_EFFORT"
  [ -n "$SAVED_DEEPSEEK_API_KEY" ] && DEEPSEEK_API_KEY="$SAVED_DEEPSEEK_API_KEY"
  export ENABLE_OFM OFM_HOME OFM_PORT OFM_MODEL_ID \
         MODEL_BASE_URL MODEL_ID MODEL_API_KEY MODEL_API_PROTOCOL \
         MODEL_CONTEXT_WINDOW MODEL_MAX_OUTPUT_TOKENS MODEL_REASONING_EFFORT \
         DEEPSEEK_API_KEY
fi

target_acp_profile="acp"
if [ -n "${HAVEN_DOMAIN:-}" ] && [ -d "${DSH_HOME}/profiles/acp-${HAVEN_DOMAIN}" ]; then
  target_acp_profile="acp-${HAVEN_DOMAIN}"
fi

# Detect ACP stdio invocation and rewrite `acp` -> `acp-<domain>` when scoped.
is_acp=0
is_meta=0
prev=""
set -- "$@"
rewritten=""
while [ "$#" -gt 0 ]; do
  arg="$1"
  shift
  case "$arg" in
    -V|--version|-h|--help|--dump-config|--dump-default-config|--dump-config-schema)
      is_meta=1 ;;
    acp|acp-*)
      if [ "$prev" = "--profile" ] || [ -z "$prev" ]; then
        is_acp=1
        if [ "$arg" = "acp" ]; then
          arg="$target_acp_profile"
        fi
      fi ;;
    --profile=acp)
      is_acp=1
      arg="--profile=${target_acp_profile}" ;;
    --profile=acp-*)
      is_acp=1 ;;
  esac
  prev="$arg"
  # Accumulate safely via newline-safe positional reconstruction below.
  rewritten="${rewritten:+${rewritten}
}${arg}"
done

if [ "$is_acp" = "1" ] && [ "$is_meta" = "0" ]; then
  export NODE_OPTIONS="--import /opt/agent/acp-stdout-guard.mjs --require /opt/agent/no-body-timeout.cjs ${NODE_OPTIONS:-}"
fi

# Restore positional arguments cleanly (handles flags without word-splitting spaces inside arguments).
OLD_IFS="$IFS"
IFS='
'
# shellcheck disable=SC2086
set -- $rewritten
IFS="$OLD_IFS"

exec dsh "$@"
