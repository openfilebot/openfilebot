# Single fat agent image: dsh CLI + web3 agent stack + media/torrent binaries.
# All state lives in /data (keys, profile, service data). First boot runs
# instantiation (keys, testnet profile, indexers); every boot starts the
# supervisor tree. See README.md for run instructions.
FROM node:26.15.1-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DSH_TELEMETRY_DISABLED=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CI=true

# OS binaries: torrent clients, media, QR, supervision. libicu72 for the
# self-contained Prowlarr build on slim. python3-mutagen writes the ID3
# CHAP/CTOC chapters ffmpeg cannot emit into MP3 (process.md §1 step 2).
# unzip is used when installing the pinned Bun runtime for optional OFM.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git unzip xz-utils \
      libicu72 \
      qbittorrent-nox \
      ffmpeg qrencode supervisor \
      python3 python3-pip python3-mutagen \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp (pinned, pure Python — works on ARM64 and x64).
ARG YTDLP_VERSION=2026.12.12
RUN pip3 install --no-cache-dir --break-system-packages "yt-dlp==${YTDLP_VERSION}" \
    && yt-dlp --version

# Prowlarr self-contained build (pinned, no dotnet needed).
# TARGETARCH is set automatically by BuildKit (amd64/arm64).
# Prowlarr uses x64 instead of amd64 in their release URLs.
ARG PROWLARR_VERSION=3.2.1.5871
ARG TARGETARCH
RUN case "${TARGETARCH}" in \
      amd64) PROWLARR_ARCH=x64 ;; \
      arm64) PROWLARR_ARCH=arm64 ;; \
      *) echo "Unsupported architecture: ${TARGETARCH}" && exit 1 ;; \
    esac \
    && curl -fsSL -o /tmp/prowlarr.tar.gz \
      "https://github.com/Prowlarr/Prowlarr/releases/download/v${PROWLARR_VERSION}/Prowlarr.master.${PROWLARR_VERSION}.linux-core-${PROWLARR_ARCH}.tar.gz" \
    && mkdir -p /opt/prowlarr && tar -xzf /tmp/prowlarr.tar.gz -C /opt/prowlarr \
    && rm /tmp/prowlarr.tar.gz

# Published CLIs (pinned) + pnpm for profile assembly. dsh gates every
# plugin's @deepseek-ai/dsh-* peers against this runtime version at
# `dsh plugin add` and profile boot, so this pin must equal the stack's peers.
RUN npm i -g @deepseek-ai/dsh@0.4.1-alpha.1 @xmtp/convos-cli@0.10.23 pnpm@12.31.0 \
    && npm cache clean --force

# Agent helper runtime: keys.mjs resolves these from sibling node_modules
# (ESM does not see global installs).
COPY docker/agent.package.json /opt/agent/package.json
RUN cd /opt/agent && npm i --omit=dev --no-audit --no-fund \
    && npm cache clean --force

# Optional Our Free Model (dsh-our-free-model, OFM) standalone loopback gateway
# + pinned Bun runtime (used by OFM's OpenCode free lane). Baked in by default
# (`ARG WITH_OFM=1`) and strictly dormant at runtime unless `-e ENABLE_OFM=1`.
# Pass `--build-arg WITH_OFM=0` for a slimmer image without Bun or `/opt/ofm`.
ARG WITH_OFM=1
ARG OFM_REPO=https://github.com/Ebony-Vinyl/dsh-our-free-model.git
ARG OFM_REF=v3.2.10
ARG BUN_VERSION=1.5.0
ARG BUN_SHA256_AMD64=a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e
ARG BUN_SHA256_ARM64=24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159
RUN if [ "${WITH_OFM}" = "1" ]; then \
      case "${TARGETARCH}" in \
        amd64) BUN_ASSET="bun-linux-x64.zip"; BUN_SHA256="${BUN_SHA256_AMD64}" ;; \
        arm64) BUN_ASSET="bun-linux-aarch64.zip"; BUN_SHA256="${BUN_SHA256_ARM64}" ;; \
        *) echo "Unsupported architecture for Bun: ${TARGETARCH}" && exit 1 ;; \
      esac \
      && curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors \
           -o /tmp/bun.zip \
           "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${BUN_ASSET}" \
      && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
      && unzip -q /tmp/bun.zip -d /tmp/bun-unpack \
      && install -m 0755 /tmp/bun-unpack/*/bun /usr/local/bin/bun \
      && rm -rf /tmp/bun.zip /tmp/bun-unpack \
      && bun --version \
      && git clone -q --depth 1 --branch "${OFM_REF}" "${OFM_REPO}" /opt/ofm \
      && rm -rf /opt/ofm/.git \
      && node --check /opt/ofm/packages/standalone/cli.mjs; \
    fi

# Agent scripts + profile user layer + supervisor tree.
# Strip CR from shell scripts: a Windows checkout (core.autocrlf / OneDrive)
# rewrites them to CRLF, which makes the shebang `#!/bin/sh\r` unresolvable
# and the container fail with "exec /opt/agent/entrypoint.sh: no such file".
# Normalising here keeps the build correct regardless of host git settings.
COPY docker/keys.mjs docker/entrypoint.sh docker/convos-qr.sh \
     docker/setup-indexers.mjs docker/profile.patch.yml \
     docker/ofm-core.mjs docker/ofm-launcher.mjs \
     docker/mausbot/no-body-timeout.cjs \
     docker/supervisord.conf /opt/agent/
RUN sed -i 's/\r$//' /opt/agent/entrypoint.sh /opt/agent/convos-qr.sh \
    && chmod +x /opt/agent/entrypoint.sh /opt/agent/convos-qr.sh /opt/agent/ofm-launcher.mjs \
    && sh -n /opt/agent/entrypoint.sh \
    && sh -n /opt/agent/convos-qr.sh \
    && node --check /opt/agent/ofm-core.mjs \
    && node --check /opt/agent/ofm-launcher.mjs

# Web3 agent stack workspace root (for in-image install + build).
COPY package.json pnpm-workspace.yaml tsconfig.base.json .npmrc /opt/stack/
# Web3 agent stack source (node_modules/lib excluded via .dockerignore).
# One COPY per package: multi-source COPY merges directory contents.
COPY dsh-wallet/ /opt/stack/dsh-wallet/
COPY dsh-wallet-ethereum/ /opt/stack/dsh-wallet-ethereum/
COPY dsh-wallet-tools/ /opt/stack/dsh-wallet-tools/
COPY dsh-treasury/ /opt/stack/dsh-treasury/
COPY dsh-channel-xmtp/ /opt/stack/dsh-channel-xmtp/
COPY dsh-storage-synapse/ /opt/stack/dsh-storage-synapse/
COPY dsh-arkiv/ /opt/stack/dsh-arkiv/
COPY dsh-erc8004/ /opt/stack/dsh-erc8004/
COPY dsh-bankr-launch/ /opt/stack/dsh-bankr-launch/
COPY dsh-haven-aol/ /opt/stack/dsh-haven-aol/
COPY dsh-persona/ /opt/stack/dsh-persona/
# dsh-tool-prowlarr / dsh-tool-gazelle / dsh-tool-download live in the sibling dsh-arr repo;
# clone it in-image (like haven-aol below) rather than COPY from ../dsh-arr,
# which is outside this build context. Point DSH_ARR_REPO at dsh-arr's
# remote (or a local path mirror) and DSH_ARR_REF at the desired ref.
# Clone lands at /opt/dsh-arr and is kept: the copies under /opt/stack
# resolve file:../dsh-arr/... only via the workspace install below; the
# in-clone build resolves dsh-tool-download's file:../dsh-tool-prowlarr.
ARG DSH_ARR_REPO=https://github.com/openfilebot/dsh-arr.git
ARG DSH_ARR_REF=dece3f432c7993776a56667d7f1630524be59552
# Pre-build the clone (dsh-tool-download snapshots dsh-tool-prowlarr's lib/
# via its file: dep), then copy all three sibling packages into /opt/stack
# and join them to the stack workspace so pnpm installs their peers.
RUN git init -q /opt/dsh-arr && cd /opt/dsh-arr \
    && git remote add origin "$DSH_ARR_REPO" \
    && git fetch -q --depth 1 origin "$DSH_ARR_REF" && git checkout -q FETCH_HEAD \
    && pnpm install --no-frozen-lockfile --ignore-scripts \
    && pnpm -r --workspace-concurrency=1 run build \
    && cp -a /opt/dsh-arr/dsh-tool-prowlarr /opt/stack/dsh-tool-prowlarr \
    && cp -a /opt/dsh-arr/dsh-tool-gazelle /opt/stack/dsh-tool-gazelle \
    && cp -a /opt/dsh-arr/dsh-tool-download /opt/stack/dsh-tool-download \
    && rm -rf /opt/stack/dsh-tool-prowlarr/node_modules /opt/stack/dsh-tool-gazelle/node_modules /opt/stack/dsh-tool-download/node_modules
RUN sed -i '/^  - dsh-goal-autonomy$/a\  - dsh-tool-prowlarr\n  - dsh-tool-gazelle\n  - dsh-tool-download' /opt/stack/pnpm-workspace.yaml \
    && grep -A2 'dsh-goal-autonomy' /opt/stack/pnpm-workspace.yaml
COPY dsh-observatory/ /opt/stack/dsh-observatory/
COPY dsh-exactly-once/ /opt/stack/dsh-exactly-once/
COPY dsh-agent-herald/ /opt/stack/dsh-agent-herald/
COPY dsh-goal-autonomy/ /opt/stack/dsh-goal-autonomy/
COPY dsh-geo/ /opt/stack/dsh-geo/

# haven-aol source: dsh-haven-aol depends on it via
# file:../../haven-aol/packages/typescript, which resolves to /opt/haven-aol
# from /opt/stack. Pinned to the commit the stack was developed against.
ARG HAVEN_AOL_REF=bdccfa958f4bb536e3cda30081db1a07a1ea9fb5
RUN git init -q /opt/haven-aol && cd /opt/haven-aol \
    && git remote add origin https://github.com/openfilebot/haven-aol.git \
    && git fetch -q --depth 1 origin ${HAVEN_AOL_REF} && git checkout -q FETCH_HEAD \
    && rm -rf .git \
    && cd packages/typescript && npm ci --no-audit --no-fund --ignore-scripts \
    && npm run build && npm prune --omit=dev \
    && npm cache clean --force

# dsh-bankr-launch depends on @bankr/launch-sdk from npm (pinned in its
# package.json) — no sibling clone needed, unlike haven-aol above.

# Build the stack in-image (lib/ is dockerignored out of the context, so the
# profile links would otherwise point at unbuilt sources). Plugin imports
# resolve from /opt/stack, not from the global dsh install. Peers live in
# devDependencies, so do not `pnpm prune --prod` — that removes cordis and
# every bundle fails to import.
RUN cd /opt/stack && pnpm install --no-frozen-lockfile --ignore-scripts \
    && pnpm -r --workspace-concurrency=1 build

# Profile skeleton: base bundles + all stack packages + xmtp runtime dep.
# Built once here; first boot copies it into /data, and a later image whose
# skeleton id differs (new dsh CLI, stack lockfile, or profile manifest)
# replaces the volume's install artifacts on boot (entrypoint.sh,
# refresh_profile_install). Never rebuilt with pnpm at runtime.
# Do not `pnpm store prune` here. With no project in cwd it drops the store
# packages /opt/stack/node_modules still links.
ENV DSH_HOME=/opt/dsh-skel
# dsh-exactly-once installs first so its tools/execute wrapper registers
# outermost: redelivered calls replay before any other wrapper runs.
RUN dsh plugin --profile agent add \
      /opt/stack/dsh-exactly-once \
      /opt/stack/dsh-wallet /opt/stack/dsh-wallet-ethereum \
      /opt/stack/dsh-wallet-tools /opt/stack/dsh-treasury \
      /opt/stack/dsh-channel-xmtp /opt/stack/dsh-storage-synapse \
      /opt/stack/dsh-arkiv /opt/stack/dsh-erc8004 \
      /opt/stack/dsh-bankr-launch /opt/stack/dsh-haven-aol \
      /opt/stack/dsh-persona /opt/stack/dsh-tool-prowlarr \
      /opt/stack/dsh-tool-gazelle \
      /opt/stack/dsh-tool-download /opt/stack/dsh-observatory \
      /opt/stack/dsh-agent-herald /opt/stack/dsh-goal-autonomy /opt/stack/dsh-geo \
    && dsh plugin --profile agent add @xmtp/node-sdk@8.0.0 \
    && dsh --profile agent --dump-default-config > /dev/null \
    && node --input-type=module -e "await import('/opt/stack/dsh-wallet/lib/index.js'); await import('/opt/stack/dsh-geo/lib/index.js'); await import('/opt/stack/dsh-channel-xmtp/lib/index.js'); await import('/opt/stack/dsh-tool-gazelle/lib/index.js'); await import('/opt/stack/dsh-tool-download/lib/index.js'); await import('/opt/stack/dsh-observatory/lib/index.js'); await import('/opt/stack/dsh-exactly-once/lib/index.js'); await import('/opt/stack/dsh-agent-herald/lib/index.js'); console.log('stack import gate: OK')" \
    && { dsh --version; \
         sha256sum /opt/dsh-skel/profiles/agent/package.json /opt/stack/pnpm-lock.yaml; \
         [ ! -f /opt/dsh-skel/profiles/agent/pnpm-lock.yaml ] || sha256sum /opt/dsh-skel/profiles/agent/pnpm-lock.yaml; \
       } | sha256sum | cut -d' ' -f1 > /opt/dsh-skel/.skel-id \
    && echo "profile skeleton id: $(cat /opt/dsh-skel/.skel-id)"

EXPOSE 8787
VOLUME /data
ENTRYPOINT ["/opt/agent/entrypoint.sh"]

LABEL org.opencontainers.image.title="dsh web3 agent (all-in-one)" \
      org.opencontainers.image.description="DeepSeek Harness + web3 agent stack + Prowlarr/torrent/media binaries. Hot internal wallets, testnet defaults."
