#!/bin/sh
# Entrypoint for the multi-domain Haven Web3 + OpenMausBot GUI container.
#
# Runs under `/usr/bin/tini -s --` as PID 1, instantiates isolated hot HD wallets
# (Index-0 Treasury Inbox + one isolated EVM wallet per active domain + ICP),
# provisions isolated per-domain `DSH_HOME`s (`/data/domains/<domain>/dsh`) and
# tool-scoped `acp-<domain>` profiles (`music`, `movies`, `tv`, `games`, `stepmania`, plus optional `guitar`),
# preseeds Prowlarr/qBittorrent/OpenMausBot fleet instances, reconciles upgrades
# on existing `/data` volumes, hands ownership to `maus`, and execs `supervisord`.
# Secrets stay in `/data` (0600) and are NEVER printed.
set -eu

DATA=/data
export DSH_HOME=/data/dsh
export OMB_DATA_DIR="${OMB_DATA_DIR:-/data/openmausbot}"
export OMB_PORT="${OMB_PORT:-8799}"
export OMB_WEBHOOK_PORT="${OMB_WEBHOOK_PORT:-8800}"
export OMB_LAN="${OMB_LAN:-1}"
export OMB_PUBLIC_URL="${OMB_PUBLIC_URL:-http://localhost:${OMB_PORT}}"
export OMB_SERVER_NAME="${OMB_SERVER_NAME:-Haven Web3 Agent}"
export OMB_CLI_PREFIX="${OMB_CLI_PREFIX:-openmausbot}"

log() { echo "entrypoint: $*"; }
sha256_of() { sha256sum "$1" | cut -d' ' -f1; }

# Resolve active specialist domains from `/opt/agent/domains.mjs` (honors HAVEN_DOMAINS).
ACTIVE_DOMAINS_SPACE=$(node --input-type=module -e '
  import { resolveActiveDomains } from "/opt/agent/domains.mjs";
  console.log(resolveActiveDomains(process.env).map(d => d.id).join(" "));
')
ACTIVE_DOMAINS_CSV=$(printf '%s' "$ACTIVE_DOMAINS_SPACE" | tr ' ' ',')

SKEL_ID_SRC=/opt/dsh-skel/.skel-id
PATCH_BASE_SRC=/opt/agent/profile.acp.patch.yml
PATCH_MUSIC_SRC=/opt/agent/profile.acp.music.patch.yml

# Compose the domain-specific `cordis.patch.yml` (`music` and legacy `acp` include `tool-gazelle`).
compose_patch_file() {
  domain_tag="$1"
  dst_file="$2"
  cp "$PATCH_BASE_SRC" "$dst_file"
  if [ "$domain_tag" = "music" ] || [ "$domain_tag" = "acp" ]; then
    printf '\n' >> "$dst_file"
    cat "$PATCH_MUSIC_SRC" >> "$dst_file"
  fi
}

# Repoint dangling relative pnpm `link:` symlinks in a profile to `/opt/stack`.
relink_stack() {
  for link in "$1"/node_modules/dsh-*; do
    if [ -L "$link" ] && [ ! -e "$link" ]; then
      base=$(basename "$link")
      if [ -d "/opt/stack/$base" ]; then
        ln -sfn "/opt/stack/$base" "$link"
      else
        echo "entrypoint: cannot re-link $base (missing from /opt/stack)" >&2
        return 1
      fi
    fi
  done
}

# Write or sync `.credentials.yaml` for a specific DSH_HOME with ONLY that wallet's EVM key.
write_isolated_credentials() {
  target_dsh_home="$1"
  key_file="$2"
  mkdir -p "$target_dsh_home"
  creds="$target_dsh_home/.credentials.yaml"
  evm_val=$(tr -d '\r\n' < "$key_file")
  if [ ! -f "$creds" ]; then
    umask 077
    cat > "$creds" <<EOF
version: 1
refs:
  AGENT_EVM_KEY: "$evm_val"
  LMSTUDIO_API_KEY: "lmstudio-local-not-a-secret"
EOF
  fi
  unset evm_val
  chmod 600 "$creds"
  sync_dsh_credentials_deepseek "$creds"
  sync_geo_credential "$creds"
}

# Shared, optional Geo relay key: `/data/keys/geo-agent-token` (0600) or
# GEO_AGENT_TOKEN_FILE. Only a reference lands in profiles (tokenRef
# GEO_AGENT_TOKEN); the value goes into each domain's `.credentials.yaml` only.
# Missing or empty file => skipped (Geo stays unconfigured, nothing breaks).
sync_geo_credential() {
  creds="$1"
  geo_file="${GEO_AGENT_TOKEN_FILE:-/data/keys/geo-agent-token}"
  [ -f "$creds" ] && [ -s "$geo_file" ] || return 0
  GEO_TOKEN_FILE="$geo_file" node -e '
    const fs = require("fs");
    const path = process.argv[1];
    const tok = fs.readFileSync(process.env.GEO_TOKEN_FILE, "utf8").trim();
    if (!/^geo_agt_[A-Za-z0-9_-]+$/.test(tok)) { console.error("entrypoint: geo-agent-token is not a geo_agt_ key; skipped"); process.exit(0); }
    let text = fs.readFileSync(path, "utf8");
    const line = `  GEO_AGENT_TOKEN: "${tok}"`;
    text = /^\s*GEO_AGENT_TOKEN[ \t]*:/m.test(text)
      ? text.replace(/^\s*GEO_AGENT_TOKEN[ \t]*:.*$/m, line)
      : text.replace(/^(\s*refs:\s*\n)/m, `$1${line}\n`);
    fs.writeFileSync(path, text, { mode: 0o600 });
  ' "$creds"
  chmod 600 "$creds"
}

# Ensure `.credentials.yaml` carries DEEPSEEK_API_KEY & LMSTUDIO_API_KEY so
# OpenMausBot's `deepseekAgent` driver marks each domain engine authenticated.
sync_dsh_credentials_deepseek() {
  creds="$1"
  [ -f "$creds" ] || return 0
  node -e '
    const fs = require("fs");
    const path = process.argv[1];
    let text = fs.readFileSync(path, "utf8");
    if (!/^\s*refs:/m.test(text)) {
      text = `version: 1\nrefs:\n${text.trimEnd().split("\n").map((l) => (/^\s/.test(l) ? l : `  ${l}`)).join("\n")}\n`;
    }
    if (!/^\s*LMSTUDIO_API_KEY[ \t]*:/m.test(text)) {
      text = text.replace(/^(\s*refs:\s*\n)/m, "$1  LMSTUDIO_API_KEY: \"lmstudio-local-not-a-secret\"\n");
    }
    const realKey = (process.env.DEEPSEEK_API_KEY || "").trim();
    const hasSpark = Boolean((process.env.MODEL_BASE_URL || "").trim());
    const hasLine = /^[ \t]*DEEPSEEK_API_KEY[ \t]*:/m.test(text);
    if (realKey) {
      const line = `DEEPSEEK_API_KEY: ${JSON.stringify(realKey)}`;
      text = hasLine ? text.replace(/^[ \t]*DEEPSEEK_API_KEY[ \t]*:.*$/m, line) : `${text.trimEnd()}\n${line}\n`;
    } else if (hasSpark && !hasLine) {
      text = `${text.trimEnd()}\nDEEPSEEK_API_KEY: "spark-provider-active"\n`;
    }
    fs.writeFileSync(path, text, { mode: 0o600 });
  ' "$creds"
  chmod 600 "$creds"
}

# Install or upgrade a single DSH profile (`acp` or `acp-<domain>`) inside `target_dsh_home`.
reconcile_one_profile() {
  domain_tag="$1"          # e.g. "music", "stepmania", or "acp" (legacy)
  target_dsh_home="$2"     # e.g. "/data/domains/music/dsh" or "/data/dsh"
  profile_name="$3"        # e.g. "acp-music" or "acp"
  skel_profile_dir="/opt/dsh-skel/profiles/$profile_name"
  profile_dir="$target_dsh_home/profiles/$profile_name"
  skel_stamp="$target_dsh_home/.skel-id-$profile_name"
  patch_stamp="$target_dsh_home/.patch-sha256-$profile_name"
  patch_dst="$profile_dir/cordis.patch.yml"
  composed_tmp="/tmp/.composed-patch-$profile_name.yml"
  compose_patch_file "$domain_tag" "$composed_tmp"

  # 1. Install profile skeleton if missing (first boot or newly added domain on upgrade).
  if [ ! -d "$profile_dir" ]; then
    log "installing $profile_name profile into $target_dsh_home..."
    mkdir -p "$target_dsh_home/profiles"
    # Use hardlinks (`cp -al`) when `/data/dsh/profiles` is on the same `/data` volume
    # where possible, falling back to `cp -a` across filesystems (`/opt/dsh-skel` -> `/data`).
    cp -a "$skel_profile_dir" "$profile_dir"
    cp "$composed_tmp" "$patch_dst"
    sha256_of "$composed_tmp" > "$patch_stamp"
    relink_stack "$profile_dir" || exit 3
    [ ! -f "$SKEL_ID_SRC" ] || cp "$SKEL_ID_SRC" "$skel_stamp"
  else
    # 2. Refresh profile skeleton if `.skel-id` changed.
    if [ -f "$SKEL_ID_SRC" ]; then
      new_skel=$(cat "$SKEL_ID_SRC")
      cur_skel=$(cat "$skel_stamp" 2>/dev/null || true)
      if [ "$new_skel" != "$cur_skel" ]; then
        case "${PROFILE_INSTALL_POLICY:-auto}" in
          keep)
            log "WARNING: $profile_name predates image; PROFILE_INSTALL_POLICY=keep, leaving it" ;;
          auto)
            log "refreshing $profile_name skeleton (${cur_skel:-unstamped} -> $new_skel)..."
            staged="$target_dsh_home/profiles/.${profile_name}.new"
            backup="$target_dsh_home/profiles/.${profile_name}.bak-$(date +%Y%m%d%H%M%S)"
            rm -rf "$staged"
            cp -a "$skel_profile_dir" "$staged"
            for keep in cordis.patch.yml compatibility.json; do
              [ ! -f "$profile_dir/$keep" ] || cp -p "$profile_dir/$keep" "$staged/$keep"
            done
            relink_stack "$staged" || { rm -rf "$staged"; exit 3; }
            rm -rf "$target_dsh_home"/profiles/."${profile_name}".bak-*
            mv "$profile_dir" "$backup"
            mv "$staged" "$profile_dir"
            if DSH_HOME="$target_dsh_home" HAVEN_DOMAIN="${domain_tag#acp}" dsh --profile "$profile_name" --dump-config > /dev/null 2>"/data/logs/dump-config-${profile_name}.err.log"; then
              cp "$SKEL_ID_SRC" "$skel_stamp"
            else
              rm -rf "$profile_dir"
              mv "$backup" "$profile_dir"
              echo "entrypoint: refreshed $profile_name failed validation; restored backup" >&2
              exit 3
            fi ;;
          *)
            echo "entrypoint: unknown PROFILE_INSTALL_POLICY=${PROFILE_INSTALL_POLICY} (auto|keep)" >&2
            exit 3 ;;
        esac
      fi
    fi

    # 3. Refresh `cordis.patch.yml` according to PROFILE_PATCH_POLICY (auto|keep|replace).
    if [ ! -f "$patch_dst" ]; then
      cp "$composed_tmp" "$patch_dst"
      sha256_of "$composed_tmp" > "$patch_stamp"
    else
      policy="${PROFILE_PATCH_POLICY:-auto}"
      new_sha=$(sha256_of "$composed_tmp")
      cur_sha=$(sha256_of "$patch_dst")
      if [ "$new_sha" = "$cur_sha" ]; then
        printf '%s\n' "$new_sha" > "$patch_stamp"
      else
        prev_stamp=$(cat "$patch_stamp" 2>/dev/null || true)
        do_patch=1
        case "$policy" in
          keep) do_patch=0 ;;
          replace) do_patch=1 ;;
          auto)
            if [ -n "$prev_stamp" ] && [ "$cur_sha" != "$prev_stamp" ]; then
              log "WARNING: $profile_name patch was edited since install; NOT refreshing it"
              do_patch=0
            fi ;;
          *)
            echo "entrypoint: unknown PROFILE_PATCH_POLICY=$policy (auto|keep|replace)" >&2
            exit 3 ;;
        esac
        if [ "$do_patch" = "1" ]; then
          p_bak="$patch_dst.bak-$(date +%Y%m%d%H%M%S)"
          cp "$patch_dst" "$p_bak"
          cp "$composed_tmp" "$patch_dst"
          if DSH_HOME="$target_dsh_home" HAVEN_DOMAIN="${domain_tag#acp}" dsh --profile "$profile_name" --dump-config > /dev/null 2>"/data/logs/dump-config-${profile_name}.err.log"; then
            printf '%s\n' "$new_sha" > "$patch_stamp"
            log "$profile_name user layer refreshed"
          else
            cp "$p_bak" "$patch_dst"
            log "WARNING: refreshed $profile_name patch failed validation; restored $p_bak"
          fi
        fi
      fi
    fi
  fi
  rm -f "$composed_tmp"
}

mkdir -p /data/logs /data/keys /data/downloads /data/downloads/torrents \
  /data/home /data/observatory /data/observatory/domains \
  /data/prowlarr /data/gazelle /data/home/.config/qBittorrent \
  /data/haven-aol /data/synapse /data/domains /data/ofm \
  "$OMB_DATA_DIR" /data/openmausbot-home

# Optional Our Free Model (OFM) shared standalone loopback gateway (`ENABLE_OFM=1`).
# Off by default; when enabled, pre-seeds `/data/ofm/settings.json` (0600,
# managed distribution, loopback-only) and populates MODEL_BASE_URL, MODEL_ID,
# and MODEL_API_KEY (forwardKey) across active domain harnesses unless overridden.
case "$(printf '%s' "${ENABLE_OFM:-}" | tr '[:upper:]' '[:lower:]')" in
  1|true|yes|on)
    if [ ! -f "${OFM_CLI_PATH:-/opt/ofm/packages/standalone/cli.mjs}" ]; then
      echo "entrypoint: ENABLE_OFM=1 requested, but /opt/ofm is not installed in this image (built with WITH_OFM=0)" >&2
      exit 3
    fi
    eval "$(node /opt/agent/ofm-launcher.mjs --print-env)"
    log "Our Free Model (OFM) opt-in enabled -> ${MODEL_BASE_URL} (model: ${MODEL_ID})"
    ;;
esac

if [ -n "${MODEL_BASE_URL:-}" ] && [ -z "${MODEL_ID:-}" ]; then
  echo "entrypoint: MODEL_BASE_URL is set, so MODEL_ID is also required" >&2
  exit 3
fi

if [ -n "${MODEL_BASE_URL:-}" ] && [ -z "${MODEL_API_KEY:-}" ]; then
  MODEL_API_KEY='local-endpoint-no-key'
  export MODEL_API_KEY
  log "MODEL_API_KEY not set; using a local placeholder (harmless for LM Studio and similar servers)"
fi

FIRST_BOOT=0
if [ ! -f "$DATA/.instantiated" ]; then
  FIRST_BOOT=1
  if [ "${ACCEPT_HOT_WALLET_RISK:-}" != "yes" ]; then
    cat >&2 <<'EOF'
Refusing to instantiate: this container generates HOT wallets whose keys live
inside /data and are managed by the domain agents, not you.

  - Keys are NOT exportable by design; anyone with the volume (or container
    access) can spend everything.
  - Deposit ONLY what you are comfortable losing.
  - All chain defaults are TESTNETS (Sepolia, Base Sepolia, Filecoin
    calibration, Arkiv Rabdi, calibration USDFC). Mainnet requires explicit reconfiguration.

Re-run with -e ACCEPT_HOT_WALLET_RISK=yes to accept and instantiate.
EOF
    exit 3
  fi

  PROWLARR_KEY=$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')
  printf '%s' "$PROWLARR_KEY" > /data/keys/prowlarr.key
  chmod 600 /data/keys/prowlarr.key

  log "preseeding Prowlarr and qBittorrent configs..."
  cat > /data/prowlarr/config.xml <<EOF
<Config>
  <BindAddress>127.0.0.1</BindAddress>
  <Port>9696</Port>
  <SslPort>6969</SslPort>
  <EnableSsl>False</EnableSsl>
  <LaunchBrowser>False</LaunchBrowser>
  <ApiKey>$PROWLARR_KEY</ApiKey>
  <AuthenticationMethod>None</AuthenticationMethod>
  <AuthenticationRequired>Enabled</AuthenticationRequired>
  <UrlBase></UrlBase>
  <InstanceName>Prowlarr</InstanceName>
  <LogLevel>info</LogLevel>
</Config>
EOF
  chmod 600 /data/prowlarr/config.xml
  cat > /data/home/.config/qBittorrent/qBittorrent.conf <<'EOF'
[LegalNotice]
Accepted=true

[Preferences]
WebUI\Enabled=true
WebUI\Port=8080
WebUI\LocalHostAuth=false
WebUI\AuthSubnetWhitelistEnabled=true
WebUI\AuthSubnetWhitelist=127.0.0.1/32
Downloads\SavePath=/data/downloads/torrents
EOF
  unset PROWLARR_KEY
fi

# Idempotently derive/reconcile the multi-domain HD wallet hierarchy (on both
# fresh boots and existing single-wallet volume upgrades: preserves legacy `evm.key`
# for `music` / Harold while deriving isolated keys for new domains + Treasury Inbox).
log "reconciling isolated per-domain HD wallets ($ACTIVE_DOMAINS_CSV)..."
node /opt/agent/keys.mjs --no-xmtp --domains "$ACTIVE_DOMAINS_CSV" /data/keys > /dev/null

if [ ! -f /data/keys/prowlarr.key ]; then
  PROWLARR_KEY=$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')
  printf '%s' "$PROWLARR_KEY" > /data/keys/prowlarr.key
  chmod 600 /data/keys/prowlarr.key
  unset PROWLARR_KEY
fi

export PROWLARR_API_KEY
PROWLARR_API_KEY=$(cat /data/keys/prowlarr.key)

# Persist model.env (0600) before syncing credentials & validating profiles.
node /opt/agent/seed-openmausbot.mjs --write-model-env /data/keys/model.env

# 1. Legacy `/data/dsh` (`acp` profile) kept aligned for backward compatibility.
write_isolated_credentials /data/dsh /data/keys/evm.key
reconcile_one_profile "acp" /data/dsh "acp"

# 2. Isolated per-domain `DSH_HOME`s (`/data/domains/<domain>/dsh`) + `acp-<domain>` profiles.
for dom in $ACTIVE_DOMAINS_SPACE; do
  dom_root="/data/domains/$dom"
  mkdir -p "$dom_root/dsh" "$dom_root/synapse" "$dom_root/haven-aol" "$dom_root/work" \
           "/data/downloads/$dom" "/data/observatory/domains/$dom"
  write_isolated_credentials "$dom_root/dsh" "/data/keys/evm-${dom}.key"
  reconcile_one_profile "$dom" "$dom_root/dsh" "acp-${dom}"
  if [ "$FIRST_BOOT" = "1" ]; then
    if ! DSH_HOME="$dom_root/dsh" HAVEN_DOMAIN="$dom" dsh --profile "acp-${dom}" --dump-config > /dev/null 2>"/data/logs/dump-config-acp-${dom}.err.log"; then
      echo "entrypoint: acp-${dom} profile composition invalid; see /data/logs/dump-config-acp-${dom}.err.log" >&2
      exit 3
    fi
  fi
done

if [ "$FIRST_BOOT" = "1" ]; then
  touch "$DATA/.instantiated"
  TREASURY_ADDR=$(cat /data/keys/evm-treasury.address)
  ICP_PRINCIPAL=$(cat /data/keys/icp.principal)
  cat <<EOF

================================================================
Haven Multi-Domain Web3 Fleet + OpenMausBot instantiated.
HOT isolated wallets live in /data/keys (0600, never exported):

  Treasury Inbox (Index 0 — fund once & disperse):
    $TREASURY_ADDR
EOF
  for dom in $ACTIVE_DOMAINS_SPACE; do
    d_addr=$(cat "/data/keys/evm-${dom}.address")
    printf '  Domain %-10s: %s\n' "$dom" "$d_addr"
  done
  cat <<EOF
  ICP principal:    $ICP_PRINCIPAL

Fund with TESTNET assets only (Sepolia / Base Sepolia ETH, Filecoin
calibration tFIL + calibration USDFC), either directly per domain or
by funding Treasury Inbox once and running:
  docker exec <container> haven-fund disperse

Surfaces:
  OpenMausBot GUI:  $OMB_PUBLIC_URL  (pairing link prints below once up)
  Observatory:      http://localhost:8787
  Wallet status:    docker exec <container> haven-fund status
  Mint pair code:   docker exec <container> openmausbot pair
================================================================
EOF
fi

# Seed OpenMausBot config on first GUI boot, and idempotently reconcile any new
# `dsh-<domain>` instances into existing volumes without clobbering user edits.
node /opt/agent/seed-openmausbot.mjs --reconcile-fleet "$OMB_DATA_DIR" > /dev/null

# Hand runtime state ownership to `maus` without recursively scanning large
# completed downloads on every restart.
chown maus:maus /data /data/downloads /data/downloads/torrents
for dom in $ACTIVE_DOMAINS_SPACE; do
  chown maus:maus "/data/downloads/$dom"
done
chown -R maus:maus /data/logs /data/keys /data/dsh /data/domains /data/home \
  /data/observatory /data/prowlarr /data/gazelle /data/haven-aol /data/synapse /data/ofm \
  "$OMB_DATA_DIR" /data/openmausbot-home

if [ -f /opt/playbooks/harold/bot.md ]; then
  log "Domain playbooks (/opt/playbooks/{music,movies,tv,games,stepmania,guitar}/bot.md; legacy /opt/playbooks/harold/bot.md) — bot-focus installs & binds all active domain bots on boot."
fi

log "starting supervisor tree..."
exec /usr/bin/supervisord -c /opt/agent/supervisord.conf
