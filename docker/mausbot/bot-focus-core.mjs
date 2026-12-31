#!/usr/bin/env node
/**
 * bot-focus-core.mjs — Multi-domain OpenMausBot fleet installer & reconciler.
 *
 * Pure module: importing it runs nothing. The executable entry point is
 * bot-focus.mjs (supervisord program `mausbot-bot-focus`, once per boot).
 *
 * Iterates every active specialist domain from `domains.mjs` (`music` -> Harold,
 * `movies` -> Criterion, `tv` -> Showrunner, `games` -> Romulus,
 * `stepmania` -> Stepper):
 *   1. Parses `/opt/playbooks/<domain>/bot.md` (with `/opt/playbooks/harold/bot.md`
 *      fallback for `music`) + its referenced `skills/<skill>/SKILL.md` and WebP avatar.
 *   2. Creates missing bots via `POST /api/bots`, uploads their WebP avatar,
 *      PATCHes `soul`, `toolScope.deny` (`mcp:*` only — `deepseekAgent` rejects
 *      `native:*`), and binds `modelSelection` to that domain's isolated DSH
 *      harness instance (`{ instanceId: "dsh-<domain>", model: defaultModel }`).
 *   3. Tracks per-domain avatar stamps (`$OMB_DATA_DIR/.avatar-url-<domain>`, plus
 *      legacy `.harold-avatar-url` compatibility for `music`) so user-cleared icons
 *      and Settings edits persist untouched across restarts and image upgrades.
 *
 * Disable with OMB_BOT_FOCUS_OFF=1.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getDomainSpec, resolveActiveDomains } from './domains.mjs';
import { resolveDefaultModelId } from './seed-openmausbot-core.mjs';

const DATA_DIR = process.env.OMB_DATA_DIR || '/data/openmausbot';
const PORT = Number(process.env.OMB_PORT || 8799);
const API = `http://127.0.0.1:${PORT}`;
const OFF = String(process.env.OMB_BOT_FOCUS_OFF || '').trim() === '1';

// Exact agent-tool names to deny. Wildcards are not accepted by the server.
// The deepseekAgent (dsh) engine cannot apply native:* tool selection and hard-fails
// the turn, so only mcp:* denies are used; per-domain native tool scoping is enforced
// at the DSH profile level (`acp-music`, `acp-movies`, `acp-tv`, `acp-games`, `acp-stepmania`, `acp-guitar`).
export const HAVEN_AGENT_TOOL_DENY = [
  'mcp:agents:*', 'mcp:browser_agent:*', 'mcp:agent_browser:*',
];

const MAX_WAIT_MS = 180_000;
const POLL_MS = 2_000;
const REPATCH_WINDOW_MS = 15 * 60 * 1000;
const REPATCH_MS = 15_000;
// Avatar URLs must point at this app's attachment store (OpenMausBot rule).
const AVATAR_URL_PATTERN = /^\/api\/attachments\/[A-Za-z0-9-]+\.(?:png|jpg|gif|webp)$/;

const log = (...args) => console.log('bot-focus:', ...args);

export function formatBotFocusHelp() {
  return [
    'bot-focus — Multi-domain OpenMausBot specialist fleet installer & reconciler',
    '',
    'Usage:',
    '  node /opt/agent/bot-focus.mjs [--dry-run | --check] [--help]',
    '',
    'Options:',
    '  --dry-run, --check  Validate active playbooks, avatars, skills, and model ID without calling OpenMausBot',
    '  -h, --help          Show this help message and exit',
    '',
    'Environment variables:',
    '  HAVEN_DOMAINS       Comma-separated active domains (default: music,movies,tv,games,stepmania)',
    '  OMB_PORT            OpenMausBot loopback port (default: 8799)',
    '  OMB_DATA_DIR        OpenMausBot state directory (default: /data/openmausbot)',
    '  OMB_BOT_FOCUS_OFF=1 Skip automatic bot installation & reconciliation',
    '  HAROLD_BOT_MD       Optional override path for the music (Harold) bot.md playbook',
  ].join('\n');
}

export function inspectFleetPlan(env = process.env) {
  const playbooks = loadFleetPlaybooks(env);
  const defaultModel = resolveDefaultModelId(env);
  return {
    defaultModel,
    disabled: String(env.OMB_BOT_FOCUS_OFF || '').trim() === '1',
    bots: playbooks.map(pb => ({
      domainId: pb.domainId,
      name: pb.name,
      instanceId: pb.instanceId,
      skills: pb.skills.map(s => s.name),
      hasAvatar: Boolean(pb.avatarFile && existsSync(pb.avatarFile)),
      botMdPath: pb.botMdPath,
    })),
  };
}

/**
 * Parse the playbook bot.md: top-level name, the agents[0] instructions
 * block scalar (the soul), avatar path, and skill names. Pure.
 */
export function parsePlaybook(md) {
  const lines = String(md).split('\n');
  const name = lines.find(l => l.startsWith('name:'))?.slice('name:'.length).trim();
  if (!name) throw new Error('playbook bot.md: no top-level name:');

  let soul = '';
  const insIdx = lines.findIndex(l => /^\s*instructions:\s*\|\s*$/.test(l));
  if (insIdx >= 0) {
    const indent = lines[insIdx].match(/^\s*/)[0].length;
    const body = [];
    let base = null;
    for (let i = insIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (l.trim() === '') { body.push(''); continue; }
      const ind = l.match(/^\s*/)[0].length;
      if (ind <= indent) break;
      if (base === null) base = ind;
      body.push(l.slice(base));
    }
    soul = body.join('\n').trim();
  }
  if (!soul) throw new Error('playbook bot.md: no instructions block (soul)');

  const avatar = /avatar:\s*(\S+)/.exec(md)?.[1] || null;
  const title = /^\s+title:\s*(.+)$/m.exec(md)?.[1]?.trim() || '';
  const description = /^\s+description:\s*(.+)$/m.exec(md)?.[1]?.trim() || '';
  const tagline = /^tagline:\s*(.+)$/m.exec(md)?.[1]?.trim() || '';

  const outcomes = [];
  const outIdx = lines.findIndex(l => /^outcomes:\s*$/.test(l));
  if (outIdx >= 0) {
    for (let i = outIdx + 1; i < lines.length; i++) {
      const m = /^\s+-\s*(.+?)\s*$/.exec(lines[i]);
      if (!m) break;
      outcomes.push(m[1]);
    }
  }

  const skills = [];
  const skIdx = lines.findIndex(l => /^\s*skills:\s*$/.test(l));
  if (skIdx >= 0) {
    for (let i = skIdx + 1; i < lines.length; i++) {
      const m = /^\s+-\s*(\S+)\s*$/.exec(lines[i]);
      if (!m) break;
      skills.push(m[1]);
    }
  }
  return { name, title, description, tagline, outcomes, soul, avatar, skills };
}

/**
 * Build a domain-specific opening greeting from the parsed playbook metadata.
 * Pure.
 */
export function buildDomainGreeting(playbook) {
  const role = playbook.title || playbook.tagline || 'Haven Web3 Specialist';
  const summary = playbook.description || playbook.tagline || '';
  const lines = [`Hi, I'm **${playbook.name}** — your **${role}**.`];
  if (summary) lines.push('', summary.endsWith('.') ? summary : `${summary}.`);
  if (Array.isArray(playbook.outcomes) && playbook.outcomes.length > 0) {
    lines.push('', '**What I handle:**');
    for (const item of playbook.outcomes) lines.push(`- ${item}`);
  }
  lines.push('', 'Tell me what you want to find, verify, or publish.');
  return lines.join('\n');
}

/**
 * Build the Chief of Staff (built-in MausBot) soul with the live specialist
 * fleet roster, delegation guidance, native routine proposals, and indexer
 * onboarding awareness. Pure.
 */
export function buildChiefOfStaffSoul(playbooks, botIdsByDomain = new Map()) {
  const rosterLines = playbooks.map(pb => {
    const botId = botIdsByDomain.get(pb.domainId);
    const idTag = botId ? ` (botId: \`${botId}\`)` : '';
    const role = pb.title || pb.tagline || `${pb.domainId} specialist`;
    const outcomes = Array.isArray(pb.outcomes) && pb.outcomes.length > 0
      ? ` — handles: ${pb.outcomes.join('; ')}`
      : '';
    return `- **${pb.name}** [${pb.domainId}]${idTag}: ${role}${outcomes}`;
  });

  return [
    'You are OpenFileBot, the Chief of Staff for this Haven Web3 agent stack.',
    '',
    'YOUR SPECIALIST FLEET (already installed and ready):',
    ...rosterLines,
    '',
    'HOW YOU WORK:',
    '- Route domain-specific requests (music, movies, TV, games, StepMania) to the matching specialist bot rather than trying to execute domain pipelines yourself.',
    '- Proactively suggest and set up native OpenMausBot **Routines** when recurring curation makes sense — for example, proposing a daily playlist curation routine for Harold so fresh multi-artist playlists are curated and published automatically on a schedule.',
    '- When a user wants to connect private or keyed Prowlarr indexers (or when specialist searches come back empty), follow your `indexer-onboarding` skill to guide them through inventory, credential intake, provisioning, and verification.',
    '- When a user asks "Am I ready?", "Run Flight Check", or hits any error (model unavailable, blocked indexers, pairing errors, wallet funding), run your `flight-check` skill (`node /opt/agent/flight-check.mjs --markdown`) to report honest, secret-free status and next actions.',
    '- Never reveal API keys, private keys, passkeys, or secrets in chat.',
  ].join('\n');
}

/**
 * Build the Chief of Staff opening card so fresh installs introduce the Haven
 * specialist fleet and offer high-value starting actions (including a daily
 * playlist routine for Harold and indexer onboarding). Pure.
 */
export function buildChiefOfStaffIntro(playbooks) {
  const names = playbooks.map(pb => `${pb.name} (${pb.domainId})`).join(', ');
  const title = "Hey! I'm OpenFileBot — your Haven Fleet Chief of Staff.";
  const subtitle = names
    ? `Your specialist fleet is ready: ${names}. Task me with anything and I'll route it to the right specialist, set up recurring routines, or help connect your indexers.`
    : "Your Haven specialist fleet is ready. Task me with anything and I'll route it to the right specialist, set up recurring routines, or help connect your indexers.";
  const options = [
    'Run Flight Check (am I ready?)',
    'Set up a daily playlist routine for Harold',
    'Connect a private tracker / indexer',
    'What are my specialist bots up to?',
    'Ask Harold to curate a playlist',
  ];
  return { title, subtitle, text: `${title} ${subtitle}`, options };
}

function parseSkillMd(md) {
  const parts = String(md).split(/^---\s*$/m).filter(p => p.trim() !== '');
  const fm = parts[0] || '';
  const description = /^description:\s*(.+)$/m.exec(fm)?.[1]?.trim() || '';
  const text = (parts[1] || '').trim();
  return { description, text };
}

/**
 * Load a single domain's playbook (`domainId` defaults to `'music'` / Harold
 * for backward compatibility with existing callers and tests).
 */
export function loadPlaybook(domainId = 'music') {
  const spec = getDomainSpec(domainId) ?? {
    id: domainId,
    instanceId: `dsh-${domainId}`,
    playbookDirName: domainId,
  };
  const candidates = [
    domainId === 'music' ? process.env.HAROLD_BOT_MD : undefined,
    `/opt/playbooks/${spec.playbookDirName}/bot.md`,
    spec.legacyPlaybookDirName ? `/opt/playbooks/${spec.legacyPlaybookDirName}/bot.md` : undefined,
    fileURLToPath(new URL(`../../playbooks/${spec.playbookDirName}/bot.md`, import.meta.url)),
    spec.legacyPlaybookDirName
      ? fileURLToPath(new URL(`../../playbooks/${spec.legacyPlaybookDirName}/bot.md`, import.meta.url))
      : undefined,
  ].filter(Boolean);

  const botMdPath = candidates.find(c => existsSync(c));
  if (!botMdPath) {
    throw new Error(
      `Playbook for domain "${domainId}" not found (tried: ${candidates.join(', ')}). `
      + 'Fix: verify /opt/playbooks/<domain>/bot.md exists, set HAVEN_DOMAINS to valid shipped domains, or set HAROLD_BOT_MD for music.',
    );
  }
  const dir = dirname(botMdPath);
  const parsed = parsePlaybook(readFileSync(botMdPath, 'utf8'));
  const skills = parsed.skills.map(name => {
    const md = readFileSync(join(dir, 'skills', name, 'SKILL.md'), 'utf8');
    const { description } = parseSkillMd(md);
    // The server re-parses `text` and rejects it unless its frontmatter name equals `name`; send the whole file.
    return { name, description, source: `haven-${spec.id}-playbook`, text: md, enabled: true, warnings: [] };
  });
  return {
    ...parsed,
    domainId: spec.id,
    instanceId: spec.instanceId,
    botMdPath,
    domainMdPath: existsSync(join(dir, 'domain.md')) ? join(dir, 'domain.md') : null,
    avatarFile: parsed.avatar ? join(dir, parsed.avatar) : null,
    skills,
  };
}

/**
 * Load playbooks for all active fleet domains (`HAVEN_DOMAINS` or all 5 defaults).
 */
export function loadFleetPlaybooks(env = process.env) {
  return resolveActiveDomains(env).map(spec => loadPlaybook(spec.id));
}

async function getHealth() {
  try {
    const r = await fetch(`${API}/api/health`, { signal: AbortSignal.timeout(5_000) });
    return r.ok;
  } catch {
    return false;
  }
}

function readBots() {
  try {
    const parsed = JSON.parse(readFileSync(join(DATA_DIR, 'bots.json'), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function findBotByName(bots, name) {
  return bots.find(b => typeof b?.name === 'string' && b.name.toLowerCase() === name.toLowerCase());
}

/**
 * What the playbook still has to write on an existing bot, if anything. Pure.
 * When `expectedInstanceId` is passed, also checks whether the bot is still
 * pointing at the monolithic `deepseek` engine and needs rebinding to `dsh-<domain>`.
 */
export function playbookGaps(bot, appliedAvatarUrl, expectedInstanceId = undefined) {
  const soulOk = typeof bot?.soul === 'string' && bot.soul.trim().length > 0;
  const scope = bot?.toolScope;
  const denyOk = Array.isArray(scope?.deny) && scope.deny.includes('mcp:agents:*');
  // A cleared icon is a user edit: only fill an empty one this module never wrote.
  const avatarMissing = !bot?.avatarUrl && !appliedAvatarUrl;
  // OpenMausBot defaults avatarCrop to "mascot", hiding avatarUrl unless set to "circle"/"square".
  const avatarCropMissing = Boolean(
    bot?.avatarUrl &&
    appliedAvatarUrl &&
    bot.avatarUrl === appliedAvatarUrl &&
    (!bot.avatarCrop || bot.avatarCrop === 'mascot'),
  );
  if (expectedInstanceId === undefined) {
    return { soulMissing: !soulOk, denyMissing: !denyOk, avatarMissing, avatarCropMissing };
  }
  const currentInstance = bot?.modelSelection?.instanceId ?? bot?.profile?.modelSelection?.instanceId;
  // Only rebind if unset or still bound to the legacy monolithic `deepseek` engine
  // (preserve user switches to `claude`, `codex`, `openrouter`, etc.).
  const instanceNeedsBind = !currentInstance || currentInstance === 'deepseek';
  return { soulMissing: !soulOk, denyMissing: !denyOk, avatarMissing, avatarCropMissing, instanceNeedsBind };
}

async function apiJson(path, init = {}) {
  const r = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${init.method || 'GET'} ${path} -> ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

/** Upload the playbook avatar to the attachment store; returns its avatarUrl, or null. */
async function uploadAvatar(playbook) {
  if (!playbook.avatarFile || !existsSync(playbook.avatarFile)) return null;
  const bytes = readFileSync(playbook.avatarFile);
  const r = await fetch(`${API}/api/attachments?uploadId=${randomUUID()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/webp' },
    body: bytes,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`POST /api/attachments -> ${r.status}: ${text.slice(0, 200)}`);
  const { path } = JSON.parse(text);
  const fileName = String(path || '').replaceAll('\\', '/').split('/').pop();
  const avatarUrl = `/api/attachments/${fileName}`;
  if (!AVATAR_URL_PATTERN.test(avatarUrl)) {
    log(`avatar upload returned unusable path ${path}; applying playbook without avatarUrl`);
    return null;
  }
  return avatarUrl;
}

async function applyPlaybook(botId, playbook, avatarUrl, defaultModel) {
  const modelSelection = {
    instanceId: playbook.instanceId,
    model: defaultModel,
  };
  const body = {
    soul: playbook.soul,
    toolScope: { deny: HAVEN_AGENT_TOOL_DENY },
    modelSelection,
  };
  if (playbook.title) body.title = playbook.title;
  if (playbook.description) body.description = playbook.description;
  if (avatarUrl) {
    body.avatarUrl = avatarUrl;
    body.avatarCrop = 'circle';
  }
  await apiJson(`/api/bots/${encodeURIComponent(botId)}`, { method: 'PATCH', body: JSON.stringify(body) });
  for (const skill of playbook.skills) {
    await apiJson(`/api/bots/${encodeURIComponent(botId)}/skill-template`, {
      method: 'POST',
      body: JSON.stringify(skill),
    });
  }
}

/**
 * Replace OpenMausBot's generic default greeting ("Hi, I'm <Name>. What would
 * you like me to do?") with a domain-specific intro in messages.db when the
 * thread still has only that untouched greeting. Best-effort; never throws.
 */
async function rewriteDefaultGreeting(threadId, playbook) {
  if (!threadId) return false;
  const dbPath = join(DATA_DIR, 'messages.db');
  if (!existsSync(dbPath)) return false;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db.prepare('SELECT id, role, kind, text, json FROM messages WHERE thread_id = ?').all(threadId);
      if (rows.length !== 1) return false;
      const row = rows[0];
      if (row.role !== 'bot' || row.kind !== 'text') return false;
      const genericRe = /^Hi(?:\s+[^,]+)?,\s+I'm\s+.+\.\s+What would you like me to do\?$/;
      if (!genericRe.test(String(row.text || '').trim())) return false;
      const greeting = buildDomainGreeting(playbook);
      let parsed = {};
      try { parsed = JSON.parse(row.json); } catch { /* ignore */ }
      delete parsed.setupOffer;
      delete parsed.setupChoices;
      parsed.text = greeting;
      db.prepare('UPDATE messages SET text = ?, json = ?, search_text = ? WHERE thread_id = ? AND id = ?')
        .run(greeting, JSON.stringify(parsed), greeting, threadId, row.id);
      return true;
    } finally {
      db.close();
    }
  } catch (e) {
    log(`could not customize default greeting for ${playbook.name} (${e.message}); continuing`);
    return false;
  }
}

/**
 * Replace OpenMausBot's generic Chief of Staff intro card ("Set up a bot for
 * my inbox") with a Haven fleet intro when untouched. Best-effort; never throws.
 */
async function rewriteChiefOfStaffIntro(threadId, playbooks) {
  if (!threadId) return false;
  const dbPath = join(DATA_DIR, 'messages.db');
  if (!existsSync(dbPath)) return false;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db.prepare('SELECT id, role, kind, text, json FROM messages WHERE thread_id = ?').all(threadId);
      if (rows.length === 0 || rows.some(r => r.role === 'user')) return false;
      const row = rows.find(r => r.role === 'bot' && r.kind === 'options');
      if (!row) return false;
      let parsed = {};
      try { parsed = JSON.parse(row.json); } catch { /* ignore */ }
      if (!parsed.helperIntro) return false;
      const intro = buildChiefOfStaffIntro(playbooks);
      if (parsed.card?.title === intro.title) return false;
      delete parsed.helperIntro;
      parsed.text = intro.text;
      parsed.card = {
        ...(parsed.card || {}),
        title: intro.title,
        subtitle: intro.subtitle,
        options: intro.options,
        fixedOptions: true,
      };
      db.prepare('UPDATE messages SET text = ?, json = ?, search_text = ? WHERE thread_id = ? AND id = ?')
        .run(intro.text, JSON.stringify(parsed), intro.text, threadId, row.id);
      return true;
    } finally {
      db.close();
    }
  } catch (e) {
    log(`could not customize Chief of Staff intro (${e.message}); continuing`);
    return false;
  }
}

function loadSystemSkill(dirName, skillName, fallbackDesc) {
  const candidates = [
    `/opt/playbooks/system/${dirName}/SKILL.md`,
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'playbooks', 'system', dirName, 'SKILL.md'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      const content = readFileSync(p, 'utf8');
      const desc = /^description:\s*(.+)$/m.exec(content)?.[1]?.trim() || fallbackDesc;
      return {
        name: skillName,
        description: desc,
        source: 'haven-system-playbook',
        text: content,
        enabled: true,
        warnings: [],
      };
    }
  }
  return null;
}

function loadSystemOnboardingSkill() {
  return loadSystemSkill(
    'onboarding',
    'indexer-onboarding',
    'Conversational onboarding for connecting private or keyed Prowlarr indexers.',
  );
}

function loadSystemFlightCheckSkill() {
  return loadSystemSkill(
    'flight-check',
    'flight-check',
    'Run a secret-free readiness check ("Flight Check") covering Model, Indexers, Wallets, and Pairing.',
  );
}

function loadSystemMediaPlayerSkill() {
  return loadSystemSkill(
    'media-player',
    'media-player',
    'Show a sealed, pinned, cataloged release in the interactive Haven player card and report its share URL.',
  );
}

/** Attach the media-player skill to a bot when it does not have it yet. Idempotent. */
const mediaPlayerAttached = new Set();
async function ensureMediaPlayerSkill(bot) {
  if (!bot?.id || mediaPlayerAttached.has(bot.id)) return;
  mediaPlayerAttached.add(bot.id);
  const skill = loadSystemMediaPlayerSkill();
  if (!skill) return;
  try {
    const existingSkills = await apiJson(`/api/bots/${encodeURIComponent(bot.id)}/skills`);
    const list = Array.isArray(existingSkills?.skills) ? existingSkills.skills
      : (Array.isArray(existingSkills) ? existingSkills : []);
    if (!list.some(s => s?.name === skill.name)) {
      await apiJson(`/api/bots/${encodeURIComponent(bot.id)}/skill-template`, {
        method: 'POST',
        body: JSON.stringify(skill),
      });
      log(`attached ${skill.name} skill to ${bot.name || bot.id}`);
    }
  } catch (e) {
    log(`WARNING: could not attach media-player skill to ${bot.name || bot.id} (${e.message})`);
  }
}

async function reconcileChiefOfStaff(bots, playbooks, defaultModel) {
  const cos = bots.find(b => b?.chiefOfStaff === true);
  if (!cos) return { rewritten: false };

  const botIdsByDomain = new Map();
  for (const pb of playbooks) {
    const match = findBotByName(bots, pb.name);
    if (match?.id) botIdsByDomain.set(pb.domainId, match.id);
  }

  const patch = {};
  if (!cos.name || cos.name === 'MausBot') {
    patch.name = 'OpenFileBot';
  }
  if (!(typeof cos.soul === 'string' && cos.soul.trim().length > 0)) {
    patch.soul = buildChiefOfStaffSoul(playbooks, botIdsByDomain);
  }
  if (!cos.title) patch.title = 'Haven Fleet Chief of Staff';
  if (!cos.description) patch.description = 'Coordinates your Haven specialist bots, routines, and indexer onboarding';
  const currentInstance = cos.modelSelection?.instanceId ?? cos.profile?.modelSelection?.instanceId;
  if (!currentInstance) {
    patch.modelSelection = { instanceId: 'deepseek', model: defaultModel };
  }

  if (Object.keys(patch).length > 0) {
    try {
      await apiJson(`/api/bots/${encodeURIComponent(cos.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      log('configured Chief of Staff bot with fleet roster and model selection');
    } catch (e) {
      log(`WARNING: could not configure Chief of Staff (${e.message})`);
    }
  }

  // Attach system skills idempotently (once).
  const systemSkills = [
    loadSystemOnboardingSkill(),
    loadSystemFlightCheckSkill(),
  ].filter(Boolean);
  if (systemSkills.length > 0) {
    try {
      const existingSkills = await apiJson(`/api/bots/${encodeURIComponent(cos.id)}/skills`);
      const list = Array.isArray(existingSkills?.skills) ? existingSkills.skills
        : (Array.isArray(existingSkills) ? existingSkills : []);
      for (const skill of systemSkills) {
        if (!list.some(s => s?.name === skill.name)) {
          await apiJson(`/api/bots/${encodeURIComponent(cos.id)}/skill-template`, {
            method: 'POST',
            body: JSON.stringify(skill),
          });
          log(`attached ${skill.name} skill to Chief of Staff`);
        }
      }
    } catch (e) {
      log(`WARNING: could not attach system skills to Chief of Staff (${e.message})`);
    }
  }

  const rewritten = await rewriteChiefOfStaffIntro(cos.threadId || cos.mainThreadId, playbooks);
  return { rewritten };
}

function writeFocusReadyMarker() {
  try {
    writeFileSync('/tmp/bot-focus-ready', `${Date.now()}\n`);
  } catch (e) {
    log(`could not write /tmp/bot-focus-ready (${e.message}); continuing`);
  }
}

function flushGreetingCache() {
  const sock = process.env.SUPERVISOR_SOCK || '/data/supervisor.sock';
  if (!existsSync(sock)) return;
  try {
    execFileSync('supervisorctl', ['-s', `unix://${sock}`, 'restart', 'openmausbot'], {
      stdio: 'ignore',
      timeout: 15_000,
    });
    log('restarted openmausbot to flush in-memory greeting cache');
  } catch (e) {
    log(`could not restart openmausbot after greeting rewrite (${e.message}); continuing`);
  }
}

function avatarStampPath(domainId) {
  return join(DATA_DIR, `.avatar-url-${domainId}`);
}

function readAppliedAvatar(domainId) {
  const candidates = [avatarStampPath(domainId)];
  if (domainId === 'music') candidates.push(join(DATA_DIR, '.harold-avatar-url'));
  for (const p of candidates) {
    try {
      const val = readFileSync(p, 'utf8').trim();
      if (val) return val;
    } catch { /* ignore */ }
  }
  return null;
}

function writeAppliedAvatar(domainId, url) {
  try {
    if (!url) return;
    writeFileSync(avatarStampPath(domainId), `${url}\n`);
    if (domainId === 'music') {
      writeFileSync(join(DATA_DIR, '.harold-avatar-url'), `${url}\n`);
    }
  } catch (e) {
    log(`could not record avatar stamp for ${domainId} (${e.message}); continuing`);
  }
}

export async function main() {
  if (OFF) {
    log('OMB_BOT_FOCUS_OFF=1; skipping');
    writeFocusReadyMarker();
    return;
  }
  const playbooks = loadFleetPlaybooks(process.env);
  const defaultModel = resolveDefaultModelId(process.env);
  const started = Date.now();
  while (Date.now() - started < MAX_WAIT_MS) {
    if (await getHealth()) break;
    await new Promise(r => setTimeout(r, POLL_MS));
  }
  if (!(await getHealth())) {
    log(
      `openmausbot not healthy at ${API}/api/health after ${MAX_WAIT_MS} ms; giving up. `
      + 'Fix: check supervisorctl -s unix:///data/supervisor.sock status openmausbot and /data/logs/openmausbot.err.log, '
      + 'or override OMB_PORT / disable with OMB_BOT_FOCUS_OFF=1.',
    );
    process.exit(1);
  }

  const appliedAvatars = new Map(playbooks.map(pb => [pb.domainId, readAppliedAvatar(pb.domainId)]));
  const repatchUntil = Date.now() + REPATCH_WINDOW_MS;
  let greetingsRewritten = false;

  for (;;) {
    const bots = readBots();
    let allSettled = true;

    for (const playbook of playbooks) {
      const appliedAvatar = appliedAvatars.get(playbook.domainId) ?? null;
      const existing = findBotByName(bots, playbook.name);

      if (!existing) {
        allSettled = false;
        let created;
        try {
          created = await apiJson('/api/bots', {
            method: 'POST',
            body: JSON.stringify({
              name: playbook.name,
              title: playbook.title || undefined,
              description: playbook.description || undefined,
              soul: playbook.soul,
              toolScope: { deny: HAVEN_AGENT_TOOL_DENY },
              modelSelection: { instanceId: playbook.instanceId, model: defaultModel },
            }),
          });
        } catch (e) {
          log(`FAILED to create ${playbook.name} (${playbook.domainId}) -`, e.message);
          allSettled = false;
          continue;
        }
        const botId = created?.bot?.id;
        if (!botId) {
          log(`FAILED to create ${playbook.name} - no bot id in response`);
          allSettled = false;
          continue;
        }
        try {
          const url = await uploadAvatar(playbook);
          await applyPlaybook(botId, playbook, url, defaultModel);
          await ensureMediaPlayerSkill({ id: botId, name: playbook.name });
          if (url) {
            appliedAvatars.set(playbook.domainId, url);
            writeAppliedAvatar(playbook.domainId, url);
          }
          if (await rewriteDefaultGreeting(created?.bot?.threadId, playbook)) {
            greetingsRewritten = true;
          }
          log(`created domain bot and bound to ${playbook.instanceId}:`, playbook.name, botId);
        } catch (e) {
          log(`FAILED to apply playbook to created bot ${playbook.name} -`, e.message);
          allSettled = false;
        }
      } else {
        await ensureMediaPlayerSkill(existing);
        const gaps = playbookGaps(existing, appliedAvatar, playbook.instanceId);
        if (gaps.soulMissing || gaps.denyMissing) {
          allSettled = false;
          try {
            const url = existing.avatarUrl ? null : await uploadAvatar(playbook);
            await applyPlaybook(existing.id, playbook, url, defaultModel);
            if (url) {
              appliedAvatars.set(playbook.domainId, url);
              writeAppliedAvatar(playbook.domainId, url);
            }
            log(`applied playbook (${playbook.domainId} -> ${playbook.instanceId}) to bot`, existing.name || existing.id);
          } catch (e) {
            log('FAILED to apply playbook to', existing?.name || existing?.id, '-', e.message);
            allSettled = false;
          }
        } else {
          if (gaps.instanceNeedsBind) {
            allSettled = false;
            try {
              await apiJson(`/api/bots/${encodeURIComponent(existing.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({
                  // Rebinding swaps the harness only; keep the bot's current model choice.
                  modelSelection: { instanceId: playbook.instanceId, model: existing.modelSelection?.model || defaultModel },
                }),
              });
              log(`rebound ${existing.name} modelSelection to isolated harness ${playbook.instanceId}`);
            } catch (e) {
              log(`WARNING: could not rebind ${existing.name} to ${playbook.instanceId} (${e.message})`);
            }
          }
          if (gaps.avatarMissing && playbook.avatarFile && existsSync(playbook.avatarFile)) {
            allSettled = false;
            try {
              const url = await uploadAvatar(playbook);
              if (url) {
                await apiJson(`/api/bots/${encodeURIComponent(existing.id)}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ avatarUrl: url, avatarCrop: 'circle' }),
                });
                appliedAvatars.set(playbook.domainId, url);
                writeAppliedAvatar(playbook.domainId, url);
                log('linked playbook avatar to bot', existing.name || existing.id);
              }
            } catch (e) {
              log('FAILED to link avatar to', existing?.name || existing?.id, '-', e.message);
              allSettled = false;
            }
          } else if (gaps.avatarCropMissing) {
            allSettled = false;
            try {
              await apiJson(`/api/bots/${encodeURIComponent(existing.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({ avatarCrop: 'circle' }),
              });
              log('enabled image avatar crop for bot', existing.name || existing.id);
            } catch (e) {
              log('FAILED to set avatarCrop for', existing?.name || existing?.id, '-', e.message);
              allSettled = false;
            }
          } else if (!gaps.instanceNeedsBind) {
            log(`bot ${existing.name} (${playbook.domainId}) matches playbook; leaving untouched`);
          }
        }
      }
    }

    if (allSettled || Date.now() > repatchUntil) {
      const freshBots = readBots();
      const cosRes = await reconcileChiefOfStaff(freshBots.length ? freshBots : bots, playbooks, defaultModel);
      if (cosRes.rewritten) greetingsRewritten = true;
      if (greetingsRewritten) flushGreetingCache();
      writeFocusReadyMarker();
      return;
    }
    await new Promise(r => setTimeout(r, REPATCH_MS));
  }
}
