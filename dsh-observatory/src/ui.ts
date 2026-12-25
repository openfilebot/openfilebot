/**
 * Read-only dashboard page: HTML, CSS, and browser JS.
 * Presentation only — the server hands this string out unchanged and all
 * data still arrives via /snapshot and /health.
 * @module dsh-observatory/ui
 */

export const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenFileBot Fleet — trust &amp; proof control room</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap" rel="stylesheet">
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<style>
:root {
  --surface: #f9f6f1;
  --surface-raised: #fefdfa;
  --surface-deep: #f1ede5;
  --surface-sunk: #e9e3d9;
  --ink: #11141a;
  --fg2: #44484f;
  --fg3: #53575f;
  --fg4: #5f636b;
  --fg5: #8f9299;
  --ember: #d63411;
  --seal: #ff7329;
  --seal-text: #b71d00;
  --seal-wash: rgba(214, 52, 17, .085);
  --seal-edge: rgba(214, 52, 17, .34);
  --ok: #009a4d;
  --ok-wash: rgba(0, 154, 77, .09);
  --ok-edge: rgba(0, 154, 77, .35);
  --amber: #b45309;
  --amber-wash: rgba(180, 83, 9, .09);
  --amber-edge: rgba(180, 83, 9, .35);
  --line: rgba(17, 20, 26, .145);
  --line-soft: rgba(17, 20, 26, .07);
  --line-strong: rgba(17, 20, 26, .62);
  --mono: 'Geist Mono', ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  --sans: 'Geist', system-ui, -apple-system, 'Segoe UI', sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  background: var(--surface);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.skip-link {
  position: absolute; left: -9999px; top: 8px; z-index: 1000;
  background: var(--ink); color: var(--surface);
  font-family: var(--mono); font-size: 11px; letter-spacing: .08em;
  padding: 8px 14px; text-decoration: none; text-transform: uppercase;
}
.skip-link:focus { left: 16px; }
:focus-visible {
  outline: 2px solid var(--ember);
  outline-offset: 2px;
}
.grain {
  position: fixed; inset: 0; z-index: 9999; pointer-events: none;
  opacity: .05; mix-blend-mode: multiply;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='2'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)'/%3E%3C/svg%3E");
}
.masthead {
  position: sticky; top: 0; z-index: 100;
  background: rgba(249, 246, 241, .88);
  backdrop-filter: blur(24px) saturate(1.6);
  -webkit-backdrop-filter: blur(24px) saturate(1.6);
  border-bottom: 1px solid var(--line);
}
.mast-inner {
  max-width: 1200px; margin: 0 auto; padding: 14px 24px;
  display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
}
.wordmark { font-size: 17px; font-weight: 600; letter-spacing: -.03em; white-space: nowrap; }
.wordmark.small { font-size: 13px; }
.vrule { width: 1px; height: 18px; background: var(--line-strong); flex: none; }
.descriptor {
  font-family: var(--mono); font-size: 10px; letter-spacing: .16em;
  color: var(--fg5); text-transform: uppercase; white-space: nowrap;
}
.mast-right { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.badge {
  display: inline-flex; align-items: center;
  font-family: var(--mono); font-size: 9.5px; letter-spacing: .15em;
  padding: 5px 9px; text-transform: uppercase; white-space: nowrap;
  border: 1px solid var(--line); background: var(--surface-deep); color: var(--fg3);
}
.badge.testnet { color: var(--amber); background: var(--amber-wash); border-color: var(--amber-edge); font-weight: 500; }
.badge.mainnet { color: var(--ok); background: var(--ok-wash); border-color: var(--ok-edge); font-weight: 500; }
.badge.mixed { color: var(--amber); background: var(--amber-wash); border-color: var(--amber-edge); }
.xmtp {
  display: inline-flex; align-items: center;
  font-family: var(--mono); font-size: 10px; letter-spacing: .14em;
  color: var(--fg4); text-transform: uppercase; white-space: nowrap;
  cursor: default;
}
.conn-pill {
  display: inline-flex; align-items: center;
  font-family: var(--mono); font-size: 9.5px; letter-spacing: .12em;
  padding: 5px 9px; text-transform: uppercase; white-space: nowrap;
  border: 1px solid var(--line); background: var(--surface-raised); color: var(--fg3);
}
.conn-pill.live { border-color: var(--ok-edge); color: var(--ok); background: var(--ok-wash); }
.conn-pill.stale { border-color: var(--amber-edge); color: var(--amber); background: var(--amber-wash); }
.conn-pill.offline { border-color: var(--seal-edge); color: var(--seal-text); background: var(--seal-wash); }
.refresh-btn {
  font-family: var(--mono); font-size: 10px; letter-spacing: .12em;
  background: var(--surface-raised); border: 1px solid var(--line-strong);
  color: var(--fg2); padding: 5px 10px; cursor: pointer; text-transform: uppercase;
  white-space: nowrap;
}
.refresh-btn:hover { background: var(--seal-wash); color: var(--seal-text); border-color: var(--seal-edge); }
.refresh-btn[disabled] { opacity: .55; cursor: progress; }
.seal-mark {
  font-family: var(--mono); font-size: 9.5px; letter-spacing: .16em;
  color: var(--seal-text); background: var(--seal-wash);
  border: 1px solid var(--seal-edge); padding: 5px 9px;
  text-transform: uppercase; white-space: nowrap;
}
.chips { display: flex; border: 1px solid var(--line-strong); }
.chips button {
  font-family: var(--mono); font-size: 10px; letter-spacing: .14em;
  background: transparent; border: 0; border-left: 1px solid var(--line);
  color: var(--fg3); padding: 6px 12px; cursor: pointer; text-transform: uppercase;
}
.chips button:first-child { border-left: 0; }
.chips button:hover { background: var(--seal-wash); color: var(--seal-text); }
.chips button.active { background: var(--seal); color: #14100c; font-weight: 500; }
main { max-width: 1200px; margin: 0 auto; padding: 24px 24px 72px; }
.toolbar {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  margin-bottom: 20px; padding: 10px 14px;
  border: 1px solid var(--line); background: var(--surface-raised);
}
.filter-wrap {
  display: flex; align-items: center; gap: 6px; flex: 1 1 260px; min-width: 200px;
}
.filter-input {
  flex: 1; min-width: 0;
  font-family: var(--mono); font-size: 12px; color: var(--ink);
  background: var(--surface); border: 1px solid var(--line);
  padding: 6px 10px;
}
.filter-input::placeholder { color: var(--fg5); }
.filter-clear {
  font-family: var(--mono); font-size: 10px; letter-spacing: .1em;
  background: var(--surface-deep); border: 1px solid var(--line);
  color: var(--fg3); padding: 6px 9px; cursor: pointer; text-transform: uppercase;
  display: none;
}
.filter-clear.visible { display: inline-block; }
.filter-clear:hover { border-color: var(--line-strong); color: var(--ink); }
.filter-meta {
  font-family: var(--mono); font-size: 10px; letter-spacing: .1em;
  color: var(--fg4); text-transform: uppercase; white-space: nowrap;
}
.kbd-hints {
  margin-left: auto; display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  font-family: var(--mono); font-size: 10px; color: var(--fg5);
}
.kbd-hints kbd {
  font-family: var(--mono); font-size: 9.5px; color: var(--fg2);
  background: var(--surface-deep); border: 1px solid var(--line);
  padding: 1px 5px;
}
.health-strip {
  display: grid; gap: 10px; margin-bottom: 22px;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
}
.health-cell {
  border: 1px solid var(--line); background: var(--surface-raised);
  padding: 10px 14px; display: flex; flex-direction: column; gap: 2px;
}
.health-k {
  font-family: var(--mono); font-size: 9.5px; letter-spacing: .14em;
  text-transform: uppercase; color: var(--fg5);
}
.health-v {
  font-family: var(--mono); font-size: 13px; font-weight: 500;
  color: var(--ink); font-variant-numeric: tabular-nums;
  display: flex; align-items: center; gap: 4px;
}
.status-banner {
  margin-bottom: 18px; padding: 12px 16px;
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  font-family: var(--mono); font-size: 11px; line-height: 1.5;
}
.status-banner.offline {
  border: 1px solid var(--seal-edge); border-left: 3px solid var(--ember);
  background: var(--seal-wash); color: var(--seal-text);
}
.status-banner.stale {
  border: 1px solid var(--amber-edge); border-left: 3px solid var(--amber);
  background: var(--amber-wash); color: var(--amber);
}
.loading-panel {
  border: 1px dashed var(--line-strong); background: var(--surface-raised);
  padding: 36px 24px; text-align: center;
  font-family: var(--mono); font-size: 11.5px; letter-spacing: .12em;
  color: var(--fg4); text-transform: uppercase;
}
.probe-banner {
  margin-bottom: 24px; padding: 12px 16px;
  border: 1px solid var(--seal-edge); border-left: 3px solid var(--ember);
  background: var(--seal-wash); color: var(--seal-text);
  font-family: var(--mono); font-size: 11px; line-height: 1.5;
}
.probe-banner strong { text-transform: uppercase; letter-spacing: .12em; }
.probe-list { margin: 6px 0 0; padding-left: 18px; color: var(--fg2); }
.section-head {
  display: flex; align-items: baseline; gap: 14px;
  margin-bottom: 14px; padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.folio { font-family: var(--mono); font-size: 11px; color: var(--seal-text); letter-spacing: .1em; font-weight: 500; }
.section-head h2 {
  margin: 0; font-family: var(--mono); font-size: 13px; font-weight: 500;
  letter-spacing: .15em; text-transform: uppercase;
}
.section-meta {
  margin-left: auto; font-family: var(--mono); font-size: 10px;
  letter-spacing: .12em; color: var(--fg5); text-transform: uppercase;
}
.overview-block { margin-bottom: 32px; }
.fleet-grid {
  display: grid; gap: 14px;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
}
.bot-card {
  border: 1px solid var(--line); background: var(--surface-raised);
  padding: 16px; display: flex; flex-direction: column; gap: 10px;
  transition: border-color .16s ease;
}
.bot-card:hover { border-color: var(--line-strong); }
.bot-card-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  border-bottom: 1px solid var(--line-soft); padding-bottom: 8px;
}
.bot-name { font-size: 15px; font-weight: 600; letter-spacing: -.02em; }
.bot-domain { font-family: var(--mono); font-size: 10px; color: var(--fg5); text-transform: uppercase; letter-spacing: .1em; }
.bot-status { font-family: var(--mono); font-size: 10px; text-transform: uppercase; letter-spacing: .08em; display: inline-flex; align-items: center; }
.bot-metric { font-family: var(--mono); font-size: 15px; font-weight: 500; font-variant-numeric: tabular-nums; color: var(--ink); }
.bot-sub { font-family: var(--mono); font-size: 10.5px; color: var(--fg4); }
.bot-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--fg2); }
.bot-task { font-size: 12px; color: var(--fg3); line-height: 1.4; min-height: 1.4em; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.fund-cue {
  font-family: var(--mono); font-size: 10px; color: var(--amber);
  background: var(--amber-wash); border: 1px solid var(--amber-edge);
  padding: 4px 7px; letter-spacing: .03em;
}
.copy-wrap { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; }
.copy-btn {
  font-family: var(--mono); font-size: 10px; color: var(--fg3);
  background: var(--surface-deep); border: 1px solid var(--line);
  padding: 2px 7px; cursor: pointer; white-space: nowrap;
}
.copy-btn:hover { border-color: var(--line-strong); color: var(--ink); }
.copy-btn.copied { border-color: var(--ok-edge); color: var(--ok); background: var(--ok-wash); }
.proof-grid {
  display: grid; gap: 14px;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
}
.proof-card {
  border: 1px solid var(--line-strong); background: var(--surface-raised);
  padding: 16px 18px; display: flex; flex-direction: column; gap: 8px;
}
.proof-label {
  font-family: var(--mono); font-size: 10px; letter-spacing: .14em;
  text-transform: uppercase; color: var(--seal-text); font-weight: 500;
}
.proof-kv {
  display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
  font-size: 12.5px; border-bottom: 1px solid var(--line-soft); padding-bottom: 5px;
}
.proof-kv:last-child { border-bottom: 0; padding-bottom: 0; }
.proof-k { font-family: var(--mono); font-size: 10.5px; color: var(--fg5); text-transform: uppercase; }
.proof-v { font-family: var(--mono); font-size: 12px; color: var(--ink); text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 68%; }
.audit-drawer {
  border-top: 1px solid var(--line-strong); margin-top: 18px; padding-top: 18px;
}
.audit-drawer > summary {
  cursor: pointer; list-style: none;
  display: flex; align-items: center; gap: 12px;
  font-family: var(--mono); font-size: 12px; font-weight: 500;
  letter-spacing: .14em; text-transform: uppercase;
  padding: 12px 16px; background: var(--surface-deep); border: 1px solid var(--line);
  color: var(--fg2);
}
.audit-drawer > summary:hover { border-color: var(--line-strong); color: var(--ink); }
.audit-drawer > summary::before { content: '▸'; font-size: 12px; color: var(--seal-text); }
.audit-drawer[open] > summary::before { content: '▾'; }
.audit-drawer > summary .section-meta { margin-left: auto; }
.audit-body { padding-top: 24px; }
.act { border-top: 1px solid var(--line-strong); padding: 26px 0 34px; }
.act:first-child { border-top: 0; padding-top: 0; }
.act.crop { position: relative; }
.act.crop::before, .act.crop::after {
  content: ''; position: absolute; width: 9px; height: 9px;
  border: 1px solid var(--ink); opacity: .4;
}
.act.crop::before { top: -4px; left: -4px; border-right: 0; border-bottom: 0; }
.act.crop::after { bottom: 14px; right: -4px; border-left: 0; border-top: 0; }
.grid-frame {
  border: 1px solid var(--line); background: var(--surface-raised);
  overflow-x: auto;
}
.act.key .grid-frame, .act.key .empty {
  border-color: var(--line-strong);
  outline: 1px solid var(--line-soft); outline-offset: 4px;
}
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th {
  font-family: var(--mono); font-size: 9.5px; letter-spacing: .15em;
  text-transform: uppercase; color: var(--fg5); text-align: left; font-weight: 500;
  padding: 10px 14px; background: var(--surface-deep);
  border-bottom: 1px solid var(--line); white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
td {
  padding: 11px 14px; border-bottom: 1px solid var(--line-soft);
  vertical-align: middle; color: var(--fg2);
}
tr:last-child td { border-bottom: 0; }
tr:hover td { background: var(--seal-wash); }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.mono { font-family: var(--mono); font-size: 12px; }
.rel-time { font-family: var(--mono); font-size: 11.5px; white-space: nowrap; color: var(--fg2); }
.rel-sub { color: var(--fg5); font-size: 10.5px; margin-left: 5px; }
.trunc {
  font-family: var(--mono); font-size: 12px;
  max-width: 24ch; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; display: inline-block; vertical-align: bottom;
}
.pip {
  display: inline-block; width: 7px; height: 7px; margin-right: 7px;
  vertical-align: middle; position: relative; background: var(--fg5); flex: none;
}
.pip.up { background: var(--ok); }
.pip.down { background: var(--ember); }
.pip.warn { background: var(--amber); }
.pip::after {
  content: ''; position: absolute; inset: -3px; background: inherit;
  animation: breathe 2.6s ease-in-out infinite;
}
@keyframes breathe { 0%, 100% { transform: scale(.7); opacity: .2; } 50% { transform: scale(1.15); opacity: .45; } }
@media (prefers-reduced-motion: reduce) {
  .pip::after { animation: none; opacity: .25; }
}
.bar { display: flex; align-items: center; gap: 10px; min-width: 150px; }
.bar .track {
  flex: 1; height: 6px; background: var(--surface-sunk);
  border: 1px solid var(--line); position: relative;
}
.bar .fill { position: absolute; left: 0; top: 0; bottom: 0; background: var(--ember); }
.bar .pct {
  font-family: var(--mono); font-size: 11px; color: var(--fg3);
  font-variant-numeric: tabular-nums; min-width: 4ch; text-align: right;
}
a.link-rule {
  color: var(--seal-text); text-decoration: none;
  font-family: var(--mono); font-size: 11.5px; letter-spacing: .04em;
  background-image: linear-gradient(var(--ember), var(--ember));
  background-repeat: no-repeat; background-position: 0 100%; background-size: 0 1px;
  transition: background-size .48s cubic-bezier(.2, .7, .2, 1);
}
a.link-rule:hover { background-size: 100% 1px; }
.empty {
  font-family: var(--mono); font-size: 11px; letter-spacing: .15em;
  color: var(--fg5); padding: 24px; text-align: center;
  background: var(--surface-raised); border: 1px dashed var(--line);
  text-transform: uppercase;
}
.chart-frame {
  margin-top: 14px; border: 1px solid var(--line);
  background: var(--surface-raised); padding: 18px 16px 10px;
}
.chart-frame canvas { max-height: 230px; }
footer { border-top: 1px solid var(--line-strong); background: var(--surface-deep); }
.foot-inner {
  max-width: 1200px; margin: 0 auto; padding: 22px 24px;
  display: flex; gap: 18px; align-items: baseline; flex-wrap: wrap;
}
.foot-tag {
  font-family: var(--mono); font-size: 9.5px; letter-spacing: .14em;
  color: var(--fg5); text-transform: uppercase;
}
.foot-tag.dim { color: var(--fg4); }
#generated {
  margin-left: auto; font-family: var(--mono); font-size: 10px;
  letter-spacing: .12em; color: var(--fg5); font-variant-numeric: tabular-nums;
}
@media (max-width: 760px) {
  .descriptor, .seal-mark, .kbd-hints { display: none; }
  .mast-inner { padding: 12px 16px; }
  main { padding: 20px 16px 56px; }
}
</style>
</head>
<body>
<a class="skip-link" href="#root">Skip to dashboard content</a>
<div class="grain" aria-hidden="true"></div>
<header class="masthead">
  <div class="mast-inner">
    <span class="wordmark">OpenFileBot Fleet</span>
    <span class="vrule"></span>
    <span class="descriptor">fleet trust &amp; proof</span>
    <div class="mast-right">
      <span class="badge testnet" id="network-badge">TESTNET</span>
      <span class="conn-pill" id="conn-pill" role="status" aria-live="polite"><span class="pip"></span><span id="conn-label">LOADING</span></span>
      <span class="xmtp" id="runtime-ind" title="runtime posture"><span class="pip up"></span><span id="runtime-label">MAUSBOT ACTIVE</span></span>
      <span class="xmtp" id="xmtp-ind" title="xmtp state" style="display:none"><span class="pip"></span><span id="xmtp-label">xmtp</span></span>
      <span class="seal-mark">read-only · redacted</span>
      <nav class="chips" id="domains" aria-label="domain" style="display:none"></nav>
      <nav class="chips" id="since" aria-label="window">
        <button type="button" data-since="24h" aria-pressed="false">24h</button>
        <button type="button" data-since="7d" class="active" aria-pressed="true">7d</button>
        <button type="button" data-since="30d" aria-pressed="false">30d</button>
      </nav>
      <button type="button" class="refresh-btn" id="refresh-btn" title="Refresh snapshot (r)" aria-label="Refresh snapshot">↻ Refresh</button>
    </div>
  </div>
</header>
<main id="root" aria-busy="true">
  <div class="loading-panel" id="loading-state" role="status">Loading fleet snapshot…</div>
</main>
<footer>
  <div class="foot-inner">
    <span class="wordmark small">OpenFileBot Fleet</span>
    <span class="foot-tag">arkiv · icp · evm · filecoin — no private backend</span>
    <span class="foot-tag dim">redacted at source · no keys · no prompts</span>
    <span id="generated" aria-live="polite"></span>
  </div>
</footer>
<script>
const PANELS = ['identity', 'fleet', 'status', 'goals', 'todos', 'downloads', 'treasury', 'balances', 'burn', 'tokens', 'revenue', 'launches', 'catalog']
const CHARTED = ['balances', 'burn', 'tokens', 'revenue']
const MONEY = ['usd', 'totalValueUsd', 'dailyBurnUsd', 'seedUsd', 'price', 'roi']
const BYTES = ['bytesLeft', 'speed']
const TIMES = ['ts', 'expiresAt']
const COPY_KEYS = new Set(['address', 'owner', 'token', 'tx', 'cid', 'agentId', 'sessionId', 'goalId'])
const DOWN = /stop|exit|fatal|fail|error|backoff|unknown|disconnected|depleted|unfunded/i
const UP = /run|active|connect|download|seed|ok|start|healthy|done|complete|funded/i
const STALE_MS = 90000
const POLL_MS = 15000
const BOT_NAMES = {
  music: 'Harold',
  movies: 'Criterion',
  tv: 'Showrunner',
  games: 'Romulus',
  stepmania: 'Stepper',
}
let since = '7d'
let selectedDomain = 'all'
let currentNetwork = 'testnet'
let filterQuery = ''
let auditDrawerOpen = false
let lastSnap = null
let lastFetchedAt = 0
let offlineError = null
let inflight = false
let charts = []

function botDisplayName(domain) {
  const key = String(domain || '').toLowerCase()
  if (BOT_NAMES[key]) return BOT_NAMES[key]
  if (!key) return 'OpenFileBot'
  return key.charAt(0).toUpperCase() + key.slice(1)
}
function fmtMoney(v, network) {
  const n = Number(v)
  if (!isFinite(n)) return '0'
  if (network === 'mainnet') {
    return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  }
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' units (testnet)'
}
function fmtBytes(v) {
  const n = Number(v)
  if (!isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let x = n
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++ }
  return (x >= 100 ? Math.round(x) : x.toFixed(1)) + ' ' + units[i]
}
function fmtTime(v) {
  const d = new Date(Number(v))
  if (!isFinite(d.getTime())) return '—'
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z'
}
function fmtRelTime(v, now) {
  const ts = Number(v)
  if (!isFinite(ts) || ts <= 0) return 'never'
  const diff = (now || Date.now()) - ts
  const future = diff < 0
  const abs = Math.abs(diff)
  if (abs < 1500) return 'just now'
  const sec = Math.floor(abs / 1000)
  let span
  if (sec < 60) span = sec + 's'
  else if (sec < 3600) span = Math.floor(sec / 60) + 'm'
  else if (sec < 86400) span = Math.floor(sec / 3600) + 'h'
  else span = Math.floor(sec / 86400) + 'd'
  return future ? 'in ' + span : span + ' ago'
}
function makeTimeEl(ts) {
  const t = document.createElement('time')
  const iso = new Date(Number(ts)).toISOString()
  t.dateTime = iso
  t.className = 'rel-time'
  t.title = fmtTime(ts)
  t.textContent = fmtRelTime(ts)
  const sub = document.createElement('span')
  sub.className = 'rel-sub'
  sub.textContent = fmtTime(ts).slice(5, 16) + 'Z'
  t.append(sub)
  return t
}
function isAddr(v) {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)
}
function isTxHash(v) {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v)
}
function isCid(v) {
  return typeof v === 'string' && (/^b[a-z2-7]{30,}$/i.test(v) || /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(v))
}
function shortAddr(v) {
  return v.slice(0, 6) + '…' + v.slice(-4)
}
function shortId(v) {
  const s = String(v)
  if (isAddr(s)) return shortAddr(s)
  if (s.length <= 16) return s
  return s.slice(0, 8) + '…' + s.slice(-6)
}
async function copyText(value) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(value)
    return true
  }
  const ta = document.createElement('textarea')
  ta.value = value
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.append(ta)
  ta.select()
  let ok = false
  try { ok = document.execCommand('copy') } catch { ok = false }
  ta.remove()
  if (!ok) throw new Error('clipboard unavailable')
  return true
}
function makeCopyButton(value, label, ariaLabel) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'copy-btn'
  btn.textContent = label || 'copy'
  btn.title = 'Copy ' + value
  btn.setAttribute('aria-label', ariaLabel || ('Copy ' + value))
  btn.addEventListener('click', async () => {
    try {
      await copyText(value)
      btn.textContent = 'copied'
      btn.classList.add('copied')
      setTimeout(() => {
        btn.textContent = label || 'copy'
        btn.classList.remove('copied')
      }, 1400)
    } catch {
      btn.textContent = 'press ctrl+c'
      setTimeout(() => { btn.textContent = label || 'copy' }, 1800)
    }
  })
  return btn
}
function makeLink(href, label) {
  const a = document.createElement('a')
  a.className = 'link-rule'
  a.href = href
  a.target = '_blank'
  a.rel = 'noopener'
  a.textContent = label || '↗ open'
  a.title = href
  return a
}
function matchesFilter(obj, query) {
  if (!query) return true
  const needle = query.toLowerCase()
  try {
    return JSON.stringify(obj).toLowerCase().includes(needle)
  } catch {
    return String(obj).toLowerCase().includes(needle)
  }
}

function setConnPosture(state, label, title) {
  const pill = document.getElementById('conn-pill')
  const lbl = document.getElementById('conn-label')
  const pip = pill.querySelector('.pip')
  pill.className = 'conn-pill ' + (state || '')
  pip.className = 'pip ' + (state === 'live' ? 'up' : state === 'offline' ? 'down' : state === 'stale' ? 'warn' : '')
  lbl.textContent = label
  if (title) pill.title = title
}

function renderStatusBanners(snap) {
  const frag = document.createDocumentFragment()
  if (offlineError) {
    const off = document.createElement('div')
    off.className = 'status-banner offline'
    off.id = 'offline-banner'
    off.setAttribute('role', 'alert')
    const msg = document.createElement('span')
    msg.textContent = 'Reconnecting — could not reach /snapshot (' + offlineError + '). Showing last snapshot; retrying every ' + (POLL_MS / 1000) + 's.'
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.className = 'refresh-btn'
    retry.textContent = 'Retry now'
    retry.addEventListener('click', () => load())
    off.append(msg, retry)
    frag.append(off)
  }
  if (snap) {
    if (snap.liveTs === null) {
      const wait = document.createElement('div')
      wait.className = 'status-banner stale'
      wait.id = 'stale-banner'
      wait.setAttribute('role', 'status')
      wait.textContent = 'Waiting for first collector heartbeat — live daemon telemetry has not been recorded yet.'
      frag.append(wait)
    } else if (typeof snap.liveAgeMs === 'number' && snap.liveAgeMs > STALE_MS) {
      const stale = document.createElement('div')
      stale.className = 'status-banner stale'
      stale.id = 'stale-banner'
      stale.setAttribute('role', 'status')
      stale.textContent = 'Collector heartbeat is stale (last update ' + fmtRelTime(snap.liveTs) + ') — check supervisorctl status or container logs.'
      frag.append(stale)
    }
  }
  return frag
}

function renderHealthSummary(snap) {
  const strip = document.createElement('section')
  strip.className = 'health-strip'
  strip.id = 'health-summary'
  strip.setAttribute('aria-label', 'Fleet health summary')

  const statusRows = Array.isArray(snap.status) ? snap.status : []
  const downRows = statusRows.filter(r => DOWN.test(String(r.state || '')))
  const okCount = Math.max(0, statusRows.length - downRows.length)
  const goals = Array.isArray(snap.goals) ? snap.goals.filter(g => g.phase && g.phase !== 'cleared' && g.phase !== 'completed') : []
  const catalogCount = Array.isArray(snap.catalog) ? snap.catalog.length : 0
  const downloads = Array.isArray(snap.downloads) ? snap.downloads.length : 0

  const cells = [
    {
      k: 'Daemons',
      v: statusRows.length === 0 ? 'awaiting probe' : okCount + '/' + statusRows.length + ' running',
      pip: statusRows.length === 0 ? 'warn' : downRows.length > 0 ? 'down' : 'up',
    },
    {
      k: 'Active Goals',
      v: goals.length + (downloads > 0 ? ' · ' + downloads + ' dl' : ''),
      pip: goals.length > 0 ? 'up' : '',
    },
    {
      k: 'Pinned Catalog',
      v: catalogCount + (catalogCount === 1 ? ' release' : ' releases'),
      pip: catalogCount > 0 ? 'up' : '',
    },
    {
      k: 'Heartbeat',
      v: snap.liveTs ? fmtRelTime(snap.liveTs) : 'waiting',
      title: snap.liveTs ? fmtTime(snap.liveTs) : 'No live.json heartbeat yet',
      pip: !snap.liveTs ? 'warn' : (snap.liveAgeMs > STALE_MS ? 'warn' : 'up'),
    },
  ]

  for (const item of cells) {
    const box = document.createElement('div')
    box.className = 'health-cell'
    const k = document.createElement('span')
    k.className = 'health-k'
    k.textContent = item.k
    const v = document.createElement('span')
    v.className = 'health-v'
    if (item.title) v.title = item.title
    if (item.pip) {
      const p = document.createElement('span')
      p.className = 'pip ' + item.pip
      v.append(p)
    }
    v.append(document.createTextNode(item.v))
    box.append(k, v)
    strip.append(box)
  }
  return strip
}

function renderToolbar(matchedCount, totalCount) {
  const q = filterQuery.trim()
  const bar = document.createElement('div')
  bar.className = 'toolbar'
  bar.id = 'filter-bar'

  const wrap = document.createElement('div')
  wrap.className = 'filter-wrap'
  const input = document.createElement('input')
  input.type = 'search'
  input.id = 'filter-input'
  input.className = 'filter-input'
  input.placeholder = 'Filter bots, CIDs, addresses, goals, tokens… (/)'
  input.setAttribute('aria-label', 'Filter dashboard rows and cards')
  input.value = filterQuery

  const clear = document.createElement('button')
  clear.type = 'button'
  clear.id = 'filter-clear'
  clear.className = 'filter-clear' + (q ? ' visible' : '')
  clear.textContent = 'Clear'
  clear.addEventListener('click', () => {
    filterQuery = ''
    renderSnapshot(lastSnap)
    const el = document.getElementById('filter-input')
    if (el) el.focus()
  })

  input.addEventListener('input', () => {
    filterQuery = input.value
    renderSnapshot(lastSnap)
  })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (filterQuery) {
        filterQuery = ''
        renderSnapshot(lastSnap)
      }
      input.blur()
    }
  })
  wrap.append(input, clear)

  const meta = document.createElement('span')
  meta.className = 'filter-meta'
  meta.id = 'filter-count'
  meta.textContent = q ? (matchedCount + ' / ' + totalCount + ' matching') : (totalCount + ' items')

  const hints = document.createElement('span')
  hints.className = 'kbd-hints'
  hints.setAttribute('aria-hidden', 'true')
  hints.innerHTML = '<kbd>/</kbd> filter <kbd>r</kbd> refresh <kbd>1-3</kbd> window <kbd>a</kbd> audit'

  bar.append(wrap, meta, hints)
  return bar
}

function renderProbeBanner(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return null
  const banner = document.createElement('div')
  banner.className = 'probe-banner'
  banner.id = 'probe-errors'
  banner.setAttribute('role', 'alert')
  const title = document.createElement('strong')
  title.textContent = 'Probe errors detected (' + errors.length + ')'
  banner.append(title)
  const list = document.createElement('ul')
  list.className = 'probe-list'
  for (const err of errors) {
    const li = document.createElement('li')
    const prefix = err.domain ? '[' + err.domain + '] ' : ''
    li.textContent = prefix + String(err.source || 'probe') + ': ' + String(err.message || 'failed')
    list.append(li)
  }
  banner.append(list)
  return banner
}

function buildFleetItems(snap) {
  const fleet = Array.isArray(snap.fleet) ? snap.fleet : []
  if (fleet.length > 0) return fleet
  return [{
    domain: 'default',
    treasuryState: snap.treasury && snap.treasury.state ? snap.treasury.state : 'unfunded',
    totalValueUsd: snap.treasury && typeof snap.treasury.totalValueUsd === 'number' ? snap.treasury.totalValueUsd : 0,
    runwayDays: snap.treasury && typeof snap.treasury.runwayDays === 'number' ? snap.treasury.runwayDays : 0,
    catalogCount: Array.isArray(snap.catalog) ? snap.catalog.length : 0,
    activeGoals: Array.isArray(snap.goals) ? snap.goals.filter(g => g.phase && g.phase !== 'cleared' && g.phase !== 'completed').length : 0,
    address: snap.identity && snap.identity.owner ? snap.identity.owner : (Array.isArray(snap.balances) && snap.balances[0] ? snap.balances[0].address : undefined),
    balanceSummary: Array.isArray(snap.balances) && snap.balances[0] && snap.balances[0].token ? (snap.balances[0].amount + ' ' + snap.balances[0].token) : undefined,
    activeTask: Array.isArray(snap.todos) && snap.todos[0] && snap.todos[0].activeTask ? snap.todos[0].activeTask : (Array.isArray(snap.goals) && snap.goals[0] ? snap.goals[0].objective : undefined),
    latestReceiptUrl: (snap.identity && snap.identity.explorer) || (Array.isArray(snap.catalog) && snap.catalog[0] ? snap.catalog[0].explorer : undefined),
  }]
}

function renderFleetCards(snap, items, totalCount) {
  const q = filterQuery.trim()
  const wrap = document.createElement('section')
  wrap.className = 'overview-block'
  wrap.id = 'fleet-cards'
  const head = document.createElement('div')
  head.className = 'section-head'
  const folio = document.createElement('span')
  folio.className = 'folio'
  folio.textContent = 'A'
  const h2 = document.createElement('h2')
  h2.textContent = 'Fleet Overview'
  const fleet = Array.isArray(snap.fleet) ? snap.fleet : []
  const meta = document.createElement('span')
  meta.className = 'section-meta'
  if (q) {
    meta.textContent = items.length + ' / ' + totalCount + ' shown'
  } else {
    meta.textContent = fleet.length > 0 ? fleet.length + ' specialists' : 'single-bot view'
  }
  head.append(folio, h2, meta)
  wrap.append(head)

  if (items.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent = '— no fleet bots match "' + q + '" (press Esc to clear) —'
    wrap.append(empty)
    return wrap
  }

  const grid = document.createElement('div')
  grid.className = 'fleet-grid'

  for (const bot of items) {
    const card = document.createElement('article')
    card.className = 'bot-card'

    const cHead = document.createElement('div')
    cHead.className = 'bot-card-head'
    const titleBox = document.createElement('div')
    const name = document.createElement('div')
    name.className = 'bot-name'
    name.textContent = botDisplayName(bot.domain)
    const dom = document.createElement('div')
    dom.className = 'bot-domain'
    dom.textContent = bot.domain
    titleBox.append(name, dom)

    const st = String(bot.treasuryState || 'unfunded')
    const status = document.createElement('span')
    status.className = 'bot-status'
    const pip = document.createElement('span')
    pip.className = 'pip ' + (DOWN.test(st) ? 'down' : UP.test(st) ? 'up' : 'warn')
    status.append(pip, document.createTextNode(st))
    cHead.append(titleBox, status)
    card.append(cHead)

    const metric = document.createElement('div')
    metric.className = 'bot-metric'
    if (bot.balanceSummary) {
      metric.textContent = bot.balanceSummary
    } else if (typeof bot.totalValueUsd === 'number' && bot.totalValueUsd > 0) {
      metric.textContent = fmtMoney(bot.totalValueUsd, currentNetwork)
    } else {
      metric.textContent = currentNetwork === 'mainnet' ? '$0.00' : '0 units (testnet)'
    }
    card.append(metric)

    const addr = bot.address || bot.owner
    const addrRow = document.createElement('div')
    addrRow.className = 'bot-row'
    if (addr) {
      const addrSpan = document.createElement('span')
      addrSpan.className = 'mono'
      addrSpan.textContent = isAddr(addr) ? shortAddr(addr) : String(addr).slice(0, 14) + '…'
      addrSpan.title = addr
      addrRow.append(addrSpan, makeCopyButton(addr, 'copy', 'Copy ' + botDisplayName(bot.domain) + ' address'))
    } else {
      const none = document.createElement('span')
      none.className = 'bot-sub'
      none.textContent = 'wallet pending'
      addrRow.append(none)
    }
    card.append(addrRow)

    if (/unfunded|depleted/i.test(st)) {
      const cue = document.createElement('div')
      cue.className = 'fund-cue'
      cue.textContent = 'Unfunded — run haven-fund to top up'
      card.append(cue)
    }

    const task = document.createElement('div')
    task.className = 'bot-task'
    task.textContent = bot.activeTask || (bot.activeGoals > 0 ? bot.activeGoals + ' active goal(s)' : 'Idle — no active goal')
    card.append(task)

    const foot = document.createElement('div')
    foot.className = 'bot-row'
    const cat = document.createElement('span')
    cat.className = 'bot-sub'
    cat.textContent = (bot.catalogCount || 0) + ' pinned'
    foot.append(cat)
    if (bot.latestReceiptUrl && String(bot.latestReceiptUrl).startsWith('http')) {
      foot.append(makeLink(bot.latestReceiptUrl, '↗ receipt'))
    }
    card.append(foot)

    grid.append(card)
  }

  wrap.append(grid)
  return wrap
}

function renderProofStrip(snap) {
  const wrap = document.createElement('section')
  wrap.className = 'overview-block'
  wrap.id = 'proof-strip'
  const head = document.createElement('div')
  head.className = 'section-head'
  const folio = document.createElement('span')
  folio.className = 'folio'
  folio.textContent = 'B'
  const h2 = document.createElement('h2')
  h2.textContent = 'Verifiable Proofs & Receipts'
  head.append(folio, h2)
  wrap.append(head)

  const grid = document.createElement('div')
  grid.className = 'proof-grid'

  const idCard = document.createElement('div')
  idCard.className = 'proof-card'
  const idLabel = document.createElement('div')
  idLabel.className = 'proof-label'
  idLabel.textContent = 'ERC-8004 Identity'
  idCard.append(idLabel)
  if (snap.identity) {
    const id = snap.identity
    const rows = [
      ['Agent ID', id.agentId || '—', id.agentId],
      ['Chain', id.chain || 'sepolia', null],
      ['Owner', id.owner ? (isAddr(id.owner) ? shortAddr(id.owner) : id.owner) : '—', id.owner],
    ]
    for (const [k, v, copyVal] of rows) {
      const kv = document.createElement('div')
      kv.className = 'proof-kv'
      const ks = document.createElement('span')
      ks.className = 'proof-k'
      ks.textContent = k
      const vs = document.createElement('span')
      vs.className = 'proof-v'
      if (copyVal) {
        const cw = document.createElement('span')
        cw.className = 'copy-wrap'
        const valSpan = document.createElement('span')
        valSpan.textContent = String(v)
        valSpan.title = String(copyVal)
        cw.append(valSpan, makeCopyButton(String(copyVal), 'copy', 'Copy ' + k))
        vs.append(cw)
      } else {
        vs.textContent = String(v)
      }
      kv.append(ks, vs)
      idCard.append(kv)
    }
    const links = document.createElement('div')
    links.className = 'bot-row'
    if (id.explorer && String(id.explorer).startsWith('http')) {
      links.append(makeLink(id.explorer, '↗ identity tx'))
    }
    if (id.tokenGateway && String(id.tokenGateway).startsWith('http')) {
      links.append(makeLink(id.tokenGateway, '↗ agent card'))
    }
    if (id.owner) links.append(makeCopyButton(id.owner, 'copy owner', 'Copy identity owner address'))
    idCard.append(links)
  } else {
    const empty = document.createElement('div')
    empty.className = 'bot-sub'
    empty.textContent = 'No ERC-8004 identity registration recorded yet.'
    idCard.append(empty)
  }
  grid.append(idCard)

  const recCard = document.createElement('div')
  recCard.className = 'proof-card'
  const recLabel = document.createElement('div')
  recLabel.className = 'proof-label'
  recLabel.textContent = 'Filecoin & Arkiv Release Receipts'
  recCard.append(recLabel)
  const receipts = []
  if (Array.isArray(snap.launches)) {
    for (const r of snap.launches.slice(0, 3)) {
      if (r.explorer) receipts.push({ label: (r.symbol || 'launch') + (r.chain ? ' · ' + r.chain : ''), href: r.explorer, copyVal: r.tx || r.token })
    }
  }
  if (Array.isArray(snap.catalog)) {
    for (const c of snap.catalog.slice(0, 4)) {
      const href = c.explorer || (c.cid && !String(c.cid).startsWith('sha256:') ? 'https://ipfs.io/ipfs/' + c.cid : null)
      if (href) receipts.push({ label: (c.domain ? c.domain + ' · ' : '') + String(c.cid).slice(0, 12) + '…', href, copyVal: c.cid })
    }
  }
  if (receipts.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'bot-sub'
    empty.textContent = 'No pinned Filecoin or Arkiv receipts in this window yet.'
    recCard.append(empty)
  } else {
    for (const item of receipts) {
      const kv = document.createElement('div')
      kv.className = 'proof-kv'
      const ks = document.createElement('span')
      ks.className = 'proof-k'
      ks.textContent = item.label
      const actions = document.createElement('span')
      actions.className = 'copy-wrap'
      if (item.copyVal) actions.append(makeCopyButton(String(item.copyVal), 'copy', 'Copy receipt identifier'))
      actions.append(makeLink(item.href, '↗ verify'))
      kv.append(ks, actions)
      recCard.append(kv)
    }
  }
  grid.append(recCard)

  wrap.append(grid)
  return wrap
}

function cell(td, key, value) {
  if (value == null || value === '') return
  if ((key === 'explorer' || key === 'tokenGateway' || key === 'latestReceiptUrl') && String(value).startsWith('http')) {
    td.append(makeLink(String(value), '↗ open'))
    return
  }
  if (key === 'state') {
    const s = String(value)
    const pip = document.createElement('span')
    pip.className = 'pip ' + (DOWN.test(s) ? 'down' : UP.test(s) ? 'up' : '')
    td.append(pip, document.createTextNode(s))
    return
  }
  if (key === 'progress' && typeof value === 'number') {
    const pct = Math.max(0, Math.min(1, value))
    const pctInt = Math.round(pct * 100)
    const bar = document.createElement('div')
    bar.className = 'bar'
    bar.setAttribute('role', 'progressbar')
    bar.setAttribute('aria-valuemin', '0')
    bar.setAttribute('aria-valuemax', '100')
    bar.setAttribute('aria-valuenow', String(pctInt))
    bar.setAttribute('aria-label', 'Progress ' + pctInt + '%')
    const track = document.createElement('div')
    track.className = 'track'
    const fill = document.createElement('div')
    fill.className = 'fill'
    fill.style.width = (pct * 100).toFixed(1) + '%'
    track.append(fill)
    const label = document.createElement('span')
    label.className = 'pct'
    label.textContent = pctInt + '%'
    bar.append(track, label)
    td.append(bar)
    return
  }
  if (MONEY.includes(key) && typeof value === 'number') {
    td.className = td.className + ' num'
    td.textContent = fmtMoney(value, currentNetwork)
    return
  }
  if (BYTES.includes(key) && typeof value === 'number') {
    td.className = td.className + ' num'
    td.textContent = fmtBytes(value) + (key === 'speed' ? '/s' : '')
    return
  }
  if (TIMES.includes(key) && typeof value === 'number') {
    td.append(makeTimeEl(value))
    return
  }
  if (typeof value === 'string' && (isAddr(value) || isTxHash(value) || isCid(value) || (COPY_KEYS.has(key) && value.length >= 6))) {
    const wrap = document.createElement('span')
    wrap.className = 'copy-wrap'
    const span = document.createElement('span')
    span.className = 'trunc'
    span.textContent = shortId(value)
    span.title = value
    wrap.append(span, makeCopyButton(value, 'copy', 'Copy ' + key))
    td.append(wrap)
    return
  }
  if (typeof value === 'number') {
    td.className = td.className + ' num'
    td.textContent = String(value)
    return
  }
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  if (text.length > 24) {
    const span = document.createElement('span')
    span.className = 'trunc'
    span.textContent = text
    span.title = text
    td.append(span)
  } else {
    td.textContent = text
  }
}

function table(rows, totalUnfiltered) {
  const q = filterQuery.trim()
  const frame = document.createElement('div')
  frame.className = 'grid-frame'
  if (!rows.length) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent = q && totalUnfiltered > 0
      ? '— no matching rows for "' + q + '" —'
      : '— no rows in this window —'
    return empty
  }
  const t = document.createElement('table')
  const thead = document.createElement('thead')
  const keys = [...new Set(rows.flatMap(Object.keys))]
  const head = document.createElement('tr')
  for (const key of keys) {
    const th = document.createElement('th')
    th.scope = 'col'
    th.textContent = key
    head.append(th)
  }
  thead.append(head)
  t.append(thead)
  const tbody = document.createElement('tbody')
  for (const row of rows) {
    const tr = document.createElement('tr')
    for (const key of keys) {
      const td = document.createElement('td')
      cell(td, key, row[key])
      tr.append(td)
    }
    tbody.append(tr)
  }
  t.append(tbody)
  frame.append(t)
  return frame
}

function chart(name, rows) {
  const frame = document.createElement('div')
  frame.className = 'chart-frame'
  if (typeof Chart === 'undefined') return frame
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-label', name + ' time series chart')
  canvas.setAttribute('role', 'img')
  frame.append(canvas)
  const labels = rows.map(row => fmtTime(row.ts || 0).slice(5))
  const data = rows.map(row => row.usd ?? row.amount ?? row.tokens ?? 0)
  const c = new Chart(canvas, {
    type: 'line',
    data: {
      labels,
      datasets: [{
        label: name,
        data,
        borderColor: '#d63411',
        backgroundColor: 'rgba(255, 115, 41, .09)',
        borderWidth: 1.5,
        pointRadius: 2.5,
        pointStyle: 'rect',
        pointBackgroundColor: '#d63411',
        fill: true,
        tension: 0,
      }],
    },
    options: {
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: '#11141a',
          titleFont: { family: 'Geist Mono', size: 10 },
          bodyFont: { family: 'Geist Mono', size: 11 },
          displayColors: false,
          cornerRadius: 0,
          padding: 8,
        },
      },
      scales: {
        x: {
          grid: { color: 'rgba(17, 20, 26, .07)' },
          ticks: { color: '#8f9299', font: { family: 'Geist Mono', size: 9 }, maxRotation: 0, maxTicksLimit: 7 },
        },
        y: {
          grid: { color: 'rgba(17, 20, 26, .07)' },
          ticks: {
            color: '#8f9299',
            font: { family: 'Geist Mono', size: 9 },
            callback: function (v) {
              const n = Number(v)
              if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1) + 'm'
              if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + 'k'
              return n
            },
          },
        },
      },
    },
  })
  charts.push(c)
  return frame
}

function section(index, name, rows, totalCount) {
  const sec = document.createElement('section')
  let cls = 'act'
  if (name === 'status' || name === 'identity') cls += ' key'
  if (name === 'status' || name === 'treasury' || name === 'identity') cls += ' crop'
  sec.className = cls

  const head = document.createElement('div')
  head.className = 'section-head'
  const folio = document.createElement('span')
  folio.className = 'folio'
  folio.textContent = String(index + 1).padStart(2, '0')
  const h2 = document.createElement('h2')
  h2.textContent = name === 'identity' ? 'ERC-8004 Identity' : name === 'fleet' ? 'Specialist Domains' : name === 'goals' ? 'Autonomous Goals' : name === 'todos' ? 'Todo stages' : name
  const q = filterQuery.trim()
  const meta = document.createElement('span')
  meta.className = 'section-meta'
  meta.textContent = q && totalCount !== rows.length
    ? rows.length + ' / ' + totalCount + ' rows'
    : rows.length + (rows.length === 1 ? ' row' : ' rows')
  head.append(folio, h2, meta)
  sec.append(head)
  sec.append(table(rows, totalCount))
  if (CHARTED.includes(name) && rows.length && typeof Chart !== 'undefined') sec.append(chart(name, rows))
  return sec
}

function renderDomainChips(domains) {
  const nav = document.getElementById('domains')
  if (!Array.isArray(domains) || domains.length === 0) {
    nav.style.display = 'none'
    return
  }
  nav.style.display = 'flex'
  nav.replaceChildren()
  for (const dom of ['all', ...domains]) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = dom
    const active = dom === selectedDomain
    if (active) b.className = 'active'
    b.setAttribute('aria-pressed', active ? 'true' : 'false')
    b.addEventListener('click', () => {
      selectedDomain = dom
      load()
    })
    nav.append(b)
  }
}

function updateHeaderPosture(snap) {
  currentNetwork = snap.network === 'mainnet' ? 'mainnet' : snap.network === 'mixed' ? 'mixed' : 'testnet'
  const netBadge = document.getElementById('network-badge')
  netBadge.className = 'badge ' + currentNetwork
  netBadge.textContent = currentNetwork.toUpperCase()

  const rt = document.getElementById('runtime-ind')
  const rtLabel = document.getElementById('runtime-label')
  const hasDown = Array.isArray(snap.status) && snap.status.some(r => DOWN.test(String(r.state || '')))
  rt.querySelector('.pip').className = 'pip ' + (hasDown ? 'down' : 'up')
  rtLabel.textContent = hasDown ? 'DEGRADED' : 'MAUSBOT ACTIVE'

  const x = document.getElementById('xmtp-ind')
  const st = snap.xmtp && snap.xmtp.status ? String(snap.xmtp.status) : ''
  if (st) {
    x.style.display = 'inline-flex'
    rt.style.display = 'none'
    x.querySelector('.pip').className = 'pip ' + (DOWN.test(st) ? 'down' : UP.test(st) ? 'up' : '')
    document.getElementById('xmtp-label').textContent = 'xmtp · ' + st
    x.title = snap.xmtp.reason ? snap.xmtp.reason : 'xmtp status'
  } else {
    x.style.display = 'none'
    rt.style.display = 'inline-flex'
  }

  if (offlineError) {
    setConnPosture('offline', 'OFFLINE', 'Last fetch failed: ' + offlineError)
  } else if (snap.liveTs === null) {
    setConnPosture('stale', 'WAITING', 'Collector has not written live.json yet')
  } else if (typeof snap.liveAgeMs === 'number' && snap.liveAgeMs > STALE_MS) {
    setConnPosture('stale', 'STALE', 'Last heartbeat ' + fmtRelTime(snap.liveTs))
  } else {
    setConnPosture('live', 'LIVE', snap.liveTs ? 'Heartbeat ' + fmtTime(snap.liveTs) : 'Connected')
  }
}

function updateGeneratedFooter() {
  const el = document.getElementById('generated')
  if (!lastSnap) return
  const ts = lastSnap.generatedAt || lastFetchedAt
  el.textContent = 'updated ' + fmtRelTime(ts) + ' · ' + fmtTime(ts)
}

function renderSnapshot(snap) {
  const prevActive = document.activeElement
  const wasFiltering = prevActive && prevActive.id === 'filter-input'
  const prevSelStart = wasFiltering ? prevActive.selectionStart : null
  const prevSelEnd = wasFiltering ? prevActive.selectionEnd : null
  const root = document.getElementById('root')
  root.setAttribute('aria-busy', 'false')
  for (const c of charts) c.destroy()
  charts = []
  root.replaceChildren()

  root.append(renderStatusBanners(snap))
  if (!snap) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent = '— waiting for observatory /snapshot —'
    root.append(empty)
    return
  }

  const q = filterQuery.trim()
  const allFleet = buildFleetItems(snap)
  const filteredFleet = allFleet.filter(bot => matchesFilter({ ...bot, displayName: botDisplayName(bot.domain) }, q))

  const panelRows = []
  let totalAuditRows = 0
  let matchedAuditRows = 0
  PANELS.forEach((name, i) => {
    if (name === 'fleet' && (!Array.isArray(snap.fleet) || snap.fleet.length === 0)) return
    const rawRows = Array.isArray(snap[name]) ? snap[name] : snap[name] ? [snap[name]] : []
    const rows = q ? rawRows.filter(r => matchesFilter(r, q)) : rawRows
    totalAuditRows += rawRows.length
    matchedAuditRows += rows.length
    panelRows.push({ i, name, rows, total: rawRows.length })
  })

  root.append(renderHealthSummary(snap))
  root.append(renderToolbar(filteredFleet.length + matchedAuditRows, allFleet.length + totalAuditRows))

  const banner = renderProbeBanner(snap.probeErrors)
  if (banner) root.append(banner)

  root.append(renderFleetCards(snap, filteredFleet, allFleet.length))
  root.append(renderProofStrip(snap))

  const drawer = document.createElement('details')
  drawer.className = 'audit-drawer'
  drawer.id = 'audit-drawer'
  if (auditDrawerOpen || (q && matchedAuditRows > 0)) drawer.open = true
  drawer.addEventListener('toggle', () => { auditDrawerOpen = drawer.open })

  const summary = document.createElement('summary')
  summary.textContent = 'Raw Audit Ledger & Runtime Tables'
  const count = document.createElement('span')
  count.className = 'section-meta'
  count.textContent = q
    ? matchedAuditRows + ' / ' + totalAuditRows + ' matching across ' + PANELS.length + ' panels'
    : PANELS.length + ' panels · ' + totalAuditRows + ' rows'
  summary.append(count)
  drawer.append(summary)

  const body = document.createElement('div')
  body.className = 'audit-body'
  for (const p of panelRows) {
    body.append(section(p.i, p.name, p.rows, p.total))
  }
  drawer.append(body)
  root.append(drawer)

  if (wasFiltering) {
    const nextInput = document.getElementById('filter-input')
    if (nextInput) {
      nextInput.focus()
      if (prevSelStart !== null && prevSelEnd !== null) {
        nextInput.setSelectionRange(prevSelStart, prevSelEnd)
      }
    }
  }

  updateGeneratedFooter()
}

async function load() {
  if (inflight) return
  inflight = true
  const refreshBtn = document.getElementById('refresh-btn')
  if (refreshBtn) refreshBtn.disabled = true
  if (!lastSnap) setConnPosture('', 'LOADING', 'Fetching /snapshot')
  try {
    const q = '/snapshot?since=' + encodeURIComponent(since) + (selectedDomain !== 'all' ? '&domain=' + encodeURIComponent(selectedDomain) : '')
    const res = await fetch(q)
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const snap = await res.json()
    offlineError = null
    lastSnap = snap
    lastFetchedAt = Date.now()
    updateHeaderPosture(snap)
    renderDomainChips(snap.domains || [])
    renderSnapshot(snap)
  } catch (err) {
    offlineError = err && err.message ? err.message : 'network error'
    setConnPosture('offline', 'OFFLINE', 'Could not reach /snapshot: ' + offlineError)
    renderSnapshot(lastSnap)
  } finally {
    inflight = false
    if (refreshBtn) refreshBtn.disabled = false
  }
}

function setSince(nextSince) {
  since = nextSince
  const chips = document.querySelectorAll('#since button')
  chips.forEach(x => {
    const active = x.dataset.since === since
    x.classList.toggle('active', active)
    x.setAttribute('aria-pressed', active ? 'true' : 'false')
  })
  load()
}

const chips = document.querySelectorAll('#since button')
chips.forEach(btn => btn.addEventListener('click', () => setSince(btn.dataset.since)))

document.getElementById('refresh-btn').addEventListener('click', () => load())

document.addEventListener('keydown', (e) => {
  const tag = (e.target && e.target.tagName || '').toLowerCase()
  if (tag === 'input' || tag === 'textarea' || (e.target && e.target.isContentEditable)) return
  if (e.metaKey || e.ctrlKey || e.altKey) return
  if (e.key === '/') {
    const inp = document.getElementById('filter-input')
    if (inp) { e.preventDefault(); inp.focus(); inp.select() }
  } else if (e.key === 'r' || e.key === 'R') {
    e.preventDefault()
    load()
  } else if (e.key === '1') {
    setSince('24h')
  } else if (e.key === '2') {
    setSince('7d')
  } else if (e.key === '3') {
    setSince('30d')
  } else if (e.key === 'a' || e.key === 'A') {
    const d = document.getElementById('audit-drawer')
    if (d) { d.open = !d.open; auditDrawerOpen = d.open }
  }
})

setInterval(() => {
  if (!document.hidden) load()
}, POLL_MS)
setInterval(() => {
  if (!document.hidden && lastSnap) updateGeneratedFooter()
}, 10000)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load()
})

load()
</script>
</body>
</html>
`
