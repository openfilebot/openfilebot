# Haven Web3 Agent + OpenMausBot GUI (`havencto/openfilebot-mausbot`)

All-in-one single-container image bundling the **OpenMausBot Web / Desktop / Mobile GUI**, **five default isolated DeepSeek Harness (`dsh`) specialist domain instantiations** (`music`, `movies`, `tv`, `games`, `stepmania`, plus optional `guitar`), **per-domain HD EVM wallets + Treasury Inbox disperse CLI (`haven-fund`)**, **Prowlarr**, **qBittorrent**, **`yt-dlp`**, **`ffmpeg`**, and the multi-domain **Observatory** status dashboard.

Designed for single-container runtimes with **no `docker compose` required** (`wslc`, plain `docker run`, or `podman run`). OpenMausBot is the sole communication surface and wallet owner (no XMTP/Convos).

> Looking for the smaller headless **Convos / XMTP** variant (no GUI)? See [`havencto/openfilebot`](https://hub.docker.com/r/havencto/openfilebot).

## Quickstart (single command)

```sh
docker run -d --name openfilebot \
  --shm-size=512m \
  -p 0.0.0.0:8799:8799 \
  -p 0.0.0.0:8787:8787 \
  -v haven-data:/data \
  -e ACCEPT_HOT_WALLET_RISK=yes \
  -e MODEL_BASE_URL=https://your-openai-compatible-endpoint/v1 \
  -e MODEL_ID=your-model-id \
  -e MODEL_API_KEY=your-key \
  -e OMB_PUBLIC_URL=http://192.168.1.50:8799 \
  havencto/openfilebot-mausbot:latest

docker logs -f openfilebot
```

`-p 8799:8799` publishes on **all host interfaces** (`0.0.0.0`), so a phone on the same network can reach the GUI at `http://<host-lan-ip>:8799`. `OMB_PUBLIC_URL` must be that same address — without it, OpenMausBot considers itself reachable from this machine only and prints a code with **no phone link or QR**.

On first boot the logs print:
1. Your generated **hot testnet wallet addresses** (EVM address + ICP principal — keys stay in `/data/keys` with mode `0600` and are never printed).
2. A one-time **OpenMausBot sign-in link & QR** (`http://<host-lan-ip>:8799/pair#code=...`). Open it on the phone (scan the QR, or paste the link into the OpenMausBot desktop/mobile app).

Mint a fresh pairing code any time (single use, ten minutes):

```sh
docker exec openfilebot openmausbot pair
# If the container was started without OMB_PUBLIC_URL, pass it here:
docker exec openfilebot openmausbot pair --public-url http://192.168.1.50:8799
```

The phone app error **"Couldn't reach your computer"** means it cannot connect to the address in the pairing link/QR — almost always a loopback-only publish (`127.0.0.1:8799:8799`) or a missing/stale `OMB_PUBLIC_URL`.

## Model options

- **Any OpenAI-compatible endpoint (`spark` provider)**: pass `MODEL_BASE_URL` and `MODEL_ID`. `MODEL_API_KEY` is optional — local servers such as LM Studio need no key and get a harmless placeholder. `MODEL_API_PROTOCOL` defaults to `openai-completions` (`openai-responses` / `anthropic-messages` also accepted).
- **Zero-key Our Free Model opt-in (`ENABLE_OFM=1`)**: pass `-e ENABLE_OFM=1` (off by default). Starts **one shared loopback OFM standalone gateway** (`127.0.0.1:18900`, persistent `/data/ofm`, `distribution: "managed"`, + pinned Bun runtime) shared across all 5 domain `acp-<domain>` harnesses, defaulting to `combo:recommended-free` (override with `OFM_MODEL_ID` or `MODEL_ID`). Because hot wallet addresses and tool outputs appear in LLM context and free pools carry upstream privacy/rate-limit policies, OFM stays strictly dormant unless `ENABLE_OFM=1` is passed.
- **DeepSeek API directly**: omit `MODEL_BASE_URL` and pass `-e DEEPSEEK_API_KEY=sk-...`.
- **Configure in GUI**: omit model env vars, boot with `-e ACCEPT_HOT_WALLET_RISK=yes`, and add providers under **Settings → AI → Providers**.

| Env | Meaning | Default |
|---|---|---|
| `ENABLE_OFM` | Opt in (`1` / `true`) to shared local Our Free Model gateway (`127.0.0.1:18900`) | `0` (strictly off) |
| `OFM_MODEL_ID` | Default OFM model or combo when `ENABLE_OFM=1` and `MODEL_ID` is unset | `combo:recommended-free` |
| `OFM_PORT` | Loopback port for the shared OFM standalone gateway | `18900` |
| `MODEL_BASE_URL` | OpenAI-compatible base URL (enables `spark`) | unset → native DeepSeek (or `http://127.0.0.1:18900/v1` when `ENABLE_OFM=1`) |
| `MODEL_ID` | Model id served by that endpoint | required with `MODEL_BASE_URL` (`combo:recommended-free` when `ENABLE_OFM=1`) |
| `MODEL_API_KEY` | Bearer key; optional for local endpoints | `local-endpoint-no-key` |
| `MODEL_API_PROTOCOL` | pi-ai API family | `openai-completions` |
| `MODEL_CONTEXT_WINDOW` | Context window DSH should assume | `131072` |
| `MODEL_MAX_OUTPUT_TOKENS` | Max completion tokens | `32768` |
| `MODEL_REASONING_EFFORT` | `none` / `low` / `medium`; enables reasoning verbs | unset (no reasoning options) |
| `LMSTUDIO_BASE_URL` | Extra selectable `lmstudio` provider (LM Studio, OpenAI-compatible) | `http://host.wslc.internal:1234/v1` |
| `LMSTUDIO_MODEL_ID` | Model id offered by `lmstudio` | `bonsai27b` |
| `LMSTUDIO_CONTEXT_WINDOW` | Context window for the local model | `65536` |

`MODEL_REASONING_EFFORT` maps to Upstage's verbs (`off→none`, `low→low`, `medium→medium`); other endpoints may use different strings, so leave it unset unless you know yours accepts `reasoning_effort`.

### Local endpoints (LM Studio etc.) — read this first

`127.0.0.1` **inside** the container is the container itself, not your host. Use the host's address as seen from the container, and bind LM Studio to `0.0.0.0:1234`:

- **wslc** (verified): `-e MODEL_BASE_URL=http://host.wslc.internal:1234/v1`
- **Docker on Linux**: add `--add-host host.docker.internal:host-gateway`, then `-e MODEL_BASE_URL=http://host.docker.internal:1234/v1`
- **podman / Linux**: run with `--network host`, then `-e MODEL_BASE_URL=http://127.0.0.1:1234/v1`

Example (wslc):

```sh
wslc run -d --name openfilebot \
  -p 0.0.0.0:8799:8799 -p 0.0.0.0:8787:8787 -v haven-data:/data \
  -e ACCEPT_HOT_WALLET_RISK=yes \
  -e MODEL_BASE_URL=http://host.wslc.internal:1234/v1 \
  -e MODEL_ID=bonsai27b \
  havencto/openfilebot-mausbot:latest
```

Local-model turns are protected: pi-ai sends neither `store` nor the `developer` role, uses `max_tokens`, has one-hour idle/total provider timeouts, and the agent process preloads a one-hour undici body-timeout override. MausBot's turn timers are seeded to 60 minutes (`OMB_TURN_STALL_MS`, `OPENMAUS_ACP_PROMPT_IDLE_TIMEOUT_MS`, `rooms.turnTimeoutMinutes`); its OpenAI-compatible driver streaming idle timeout is also raised to one hour (`OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS`, default three minutes — without this a reasoning model that goes quiet mid-stream dies with "Streaming idle timeout elapsed"). `OMB_TOOL_STALL_MS` keeps its two-hour default. Set `MODEL_CONTEXT_WINDOW=65536` for a 64K local model instead of the 128K default.

The image installs Harold via `bot-focus.mjs` (supervisord program `mausbot-bot-focus`, runs once per boot after `openmausbot` is up) — the only install path. The sole source of truth is the playbook at `/opt/playbooks/harold/bot.md` (repo: `playbooks/harold/`): bot-focus parses its name, standing instructions, avatar, and skills, then creates Harold via `POST /api/bots` if missing (avatar uploaded via `POST /api/attachments`, skills via `POST /api/bots/{id}/skill-template`) or patches an unfocused Harold via `PATCH /api/bots/{id}` with the soul and a `toolScope` deny list for MausBot's own app-management tools. A Harold that already matches the playbook is left untouched, so edits in Settings persist; set `OMB_BOT_FOCUS_OFF=1` to skip. There is no manual or CLI install step.

A second provider, `lmstudio`, is always present in the model dropdown (default `bonsai27b`) so a local model can be selected without changing the default. To point it at a different LM Studio host, set `LMSTUDIO_BASE_URL`, e.g. `-e LMSTUDIO_BASE_URL=http://192.168.1.70:1234/v1`. The endpoint must accept TCP from the container; LM Studio has to be bound to `0.0.0.0:1234` ("Serve on Local Network"), and the host firewall must allow inbound TCP 1234. The DSH default stays `spark/<MODEL_ID>` (Upstage by default).

Environment lives in the container config, not the `/data` volume — re-pass the same `-e` flags when recreating after an image upgrade (the model settings are persisted in `/data/keys/model.env` for the agent, but the container still needs its env on recreate).

## Ports & surfaces

| Port | Service | Publish? |
|---|---|---|
| `8799` | OpenMausBot Web GUI & API | Yes — `-p 8799:8799` (not `127.0.0.1:8799:8799` if phones must connect) |
| `8787` | Observatory read-only status & spend dashboard | Optional (`-p 8787:8787`) |
| `9696` | Prowlarr indexer bridge (`127.0.0.1` only) | **Do not `-p`** |
| `8080` | qBittorrent WebUI (`127.0.0.1` only) | **Do not `-p`** |
| `18900` | Our Free Model gateway (`127.0.0.1` only, active only when `ENABLE_OFM=1`) | **Do not `-p`** |

For phone/other-device pairing, publish `8799` on the host LAN interface and set `-e OMB_PUBLIC_URL=http://<your-lan-ip>:8799` (http is accepted for private addresses). In bridge mode `OMB_LAN=1` alone advertises the container's own `172.x` address, which a phone cannot reach — use `OMB_PUBLIC_URL` instead. With `--network host` (Linux Docker), `OMB_LAN=1` works and uses the host's real private address.

## What's inside

- **OpenMausBot** (`ghcr.io/milind-soni/openmausbot`) with **Haven Web3 (`dsh`)** pre-configured as the default engine (approval cards, multi-bot rooms, mobile/desktop pairing, built-in Chromium browser).
- **DeepSeek Harness (`@deepseek-ai/dsh`)** `acp` profile preloaded with 15 web3 plugins: `dsh-wallet`, `dsh-wallet-ethereum`, `dsh-wallet-tools`, `dsh-treasury`, `dsh-storage-synapse`, `dsh-arkiv`, `dsh-erc8004`, `dsh-bankr-launch`, `dsh-haven-aol`, `dsh-persona`, `dsh-tool-prowlarr`, `dsh-tool-download`, `dsh-observatory`, `dsh-exactly-once`, `dsh-agent-herald`.
- **Media pipeline**: Prowlarr (pre-seeded public indexers), `qbittorrent-nox`, `yt-dlp`, `ffmpeg`, `python3-mutagen`.

## Multi-Domain Specialist Fleet & Isolated Wallets

On boot, OpenMausBot is pre-wired with **five default DSH harness engine instances and an optional sixth for guitar**, each running in its own isolated `DSH_HOME` (`/data/domains/<domain>/dsh`), with its own tool-scoped profile (`acp-<domain>`), domain prompt cartridge (`domain.md`), and isolated hot EVM wallet (`/data/keys/evm-<domain>.key`):

| Domain (`HAVEN_DOMAIN`) | OpenMausBot Bot | Engine Instance | DSH Profile & Exclusive Tools | Arkiv `grp` | Default Economy |
|---|---|---|---|---|---|
| `music` | **Harold** | `dsh-music` | `acp-music` (+ `dsh-tool-gazelle`, `ffmpeg`, `python3-mutagen`) | `haven.audio.full` | Music DataDAO `v3` + `v4`/`v1` drops |
| `movies` | **Criterion** | `dsh-movies` | `acp-movies` (`ffprobe`, lossless MP4 `+faststart`) | `haven.video.full` | Cinema DataDAO `v3` / `v1` premieres |
| `tv` | **Showrunner** | `dsh-tv` | `acp-tv` (episodic `SxxExx` + atomic `arkiv_create_entities` `v4` drips) | `haven.video.drip.series` / `.part` | TV DataDAO `v3` + `v4` season drips |
| `games` | **Romulus** | `dsh-games` | `acp-games` (`7z`, `unzip`, `zstd`, CRC32/SHA-256 `MANIFEST.json`) | `haven.game.full` | Game Vault `v3` + `v1`/`v4` releases |
| `guitar` (opt-in) | **Fretboard** | `dsh-guitar` | `acp-guitar` ([rhythm configuration](../rhythm/README.md): `rhythm_search` shared with Stepper) | `haven.guitar.full` | Guitar chart releases |
| `stepmania` | **Stepper** | `dsh-stepmania` | `acp-stepmania` (+ `dsh-rhythm`: `rhythm_search` and automatic pack validation) | `haven.game.stepmania` | Rhythm DataDAO `v3` + `v4` tournament packs |

- **Subset selection**: Set `-e HAVEN_DOMAINS=music,stepmania` to enable only selected domains (defaults to the five non-guitar domains).
- **Patrol gating**: Autonomous patrol crons are staggered across domains (`05`, `20`, `35`, `50`, `10` past the 6h window); restrict patrols with `-e HAVEN_PATROL_DOMAINS=music` or disable with `-e HAVEN_PATROL_DOMAINS=none`.
- **Single-address funding & fan-out (`haven-fund`)**: First boot generates a BIP-39 master mnemonic (`/data/keys/master.mnemonic`, `0600`), an **Index-0 Treasury Inbox** wallet (`evm-treasury.address`), and per-domain wallets (`evm-<domain>.address`). Fund individual domains directly OR fund the Treasury Inbox once and disperse evenly across all domain agents:

```sh
docker exec openfilebot haven-fund addresses
docker exec openfilebot haven-fund status
docker exec openfilebot haven-fund disperse
```

- **Volume upgrades & BYOK**: Upgrading an existing single-agent `/data` volume automatically adopts the existing `/data/keys/evm.key` for `music` (**Harold**) so prior funds, Filecoin Pay deposits, Arkiv records, and Bankr fees stay intact while deriving fresh isolated keys for the new domains. Override any domain key at first boot via `-e AGENT_EVM_KEY_<DOMAIN>=0x...` (e.g. `AGENT_EVM_KEY_STEPMANIA`).

## Installing Domain Bots (playbooks)

The image bakes in all six playbooks under `/opt/playbooks/{music,movies,tv,games,stepmania,guitar}` (plus `/opt/playbooks/harold` compatibility). On boot, `bot-focus` parses each active domain's `bot.md`, creates/patches its OpenMausBot bot, uploads its WebP avatar, installs its `SKILL.md` templates, and binds `modelSelection.instanceId` to `dsh-<domain>`. Existing user edits in OpenMausBot Settings persist untouched.

**Upgrading an existing Stepper:** The profile refresh replaces the tool bundle, but saved bot instructions and skill templates can persist. In Settings, compare Stepper’s instructions with [the canonical bot](../../playbooks/stepmania/bot.md) and merge the [acquisition, verification and release templates](../../playbooks/stepmania/skills/) into any customized copies. The only acquisition sequence is `rhythm_search` followed by `download_file` with the selected ref. Do not reset the wallet or domain data.

## Security & testnet posture

- **Hot wallets**: keys live in `/data/keys` (`0600`) and are managed by the agent. Refuses to instantiate without `ACCEPT_HOT_WALLET_RISK=yes`. Bring your own key with `-e AGENT_EVM_KEY=0x...` (64 hex chars).
- **Testnet defaults**: Sepolia, Base Sepolia, Filecoin Calibration, Arkiv Rabdi. Deposit only testnet funds or amounts you can afford to lose.
- **Persistent state**: everything lives in the `/data` volume (wallets, `dsh` profile/sessions, OpenMausBot chats/settings, Prowlarr indexers, downloads, logs). Existing `havencto/openfilebot:latest` volumes upgrade in place.

Source & full documentation: [Haven-hvn/openfilebot](https://github.com/Haven-hvn/openfilebot).

## Geo (public reads on by default; authoring optional)

Public Geo discovery and graph traversal (`dsh-geo` over `@geoprotocol/geo-sdk`) work anonymously out of the box. For authenticated quota, private workspaces, or authoring, drop one shared key at `/data/keys/geo-agent-token` (0600; mint it at geobrowser.io/settings/agents). The entrypoint copies it into each domain's `.credentials.yaml`; a missing file leaves Geo in anonymous public-read mode. The plugin is read-only unless `-e GEO_ALLOW_WRITES=true`, and clean one-entity `geo-edit/v1` branches are proposed automatically (capped per day) unless `-e GEO_AUTO_PROPOSE=false`. A write-capable key is a wider secret than a read-only one.
