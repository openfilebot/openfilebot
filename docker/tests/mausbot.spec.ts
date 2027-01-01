import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GUARD_MARKER,
  installStdoutGuard,
  stripImportFromNodeOptions,
} from '../mausbot/acp-stdout-guard.mjs'
import {
  HAVEN_AGENT_TOOL_DENY,
  buildChiefOfStaffIntro,
  buildChiefOfStaffSoul,
  formatBotFocusHelp,
  inspectFleetPlan,
  loadFleetPlaybooks,
  loadPlaybook,
  parsePlaybook,
  playbookGaps,
} from '../mausbot/bot-focus-core.mjs'
import {
  buildIndexerPayload,
  ensureIndexers,
  validateManifest,
} from '../setup-indexers.mjs'
import {
  buildInitialOpenMausBotConfig,
  formatModelEnv,
  reconcileOpenMausBotFleet,
  resolveDefaultModelId,
  seedOpenMausBotConfig,
  shellQuote,
  writeModelEnv,
} from '../mausbot/seed-openmausbot-core.mjs'
import {
  evaluateIndexersCheck,
  evaluateModelCheck,
  evaluateWalletsCheck,
  formatFlightCheckHelp,
  formatFlightCheckMarkdown,
  formatFlightCheckText,
  parseFlightCheckArgs,
} from '../mausbot/flight-check.mjs'
import {
  DEFAULT_OFM_MODEL_ID,
  DEFAULT_OFM_PORT,
  OFM_DISCLAIMER_VERSION,
  buildOfmBaseUrl,
  ensureOfmSettings,
  isOfmEnabled,
  resolveOfmModelEnv,
  resolveOfmPort,
} from '../ofm-core.mjs'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mausbot-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('seed-openmausbot', () => {
  it('selects spark/<MODEL_ID> when MODEL_BASE_URL is configured', () => {
    expect(resolveDefaultModelId({
      MODEL_BASE_URL: 'https://example.invalid/v1',
      MODEL_ID: 'solar-pro2',
      MODEL_ENV_FILE: join(makeTempDir(), 'absent.env'),
    })).toBe('spark/solar-pro2')
  })

  it('falls back to deepseek-official when MODEL_BASE_URL is absent', () => {
    const absent = join(makeTempDir(), 'absent.env')
    expect(resolveDefaultModelId({ MODEL_ENV_FILE: absent })).toBe('deepseek-official/deepseek-v4-flash')
    expect(resolveDefaultModelId({ MODEL_ENV_FILE: absent, MODEL_ID: 'deepseek-v4-pro' })).toBe('deepseek-official/deepseek-v4-pro')
  })

  it('reads persisted MODEL_* from model.env when env vars are absent', () => {
    const file = join(makeTempDir(), 'model.env')
    writeFileSync(file, "MODEL_BASE_URL='https://api.example.invalid/v1'\nMODEL_ID='qwen/test-model'\n")
    expect(resolveDefaultModelId({ MODEL_ENV_FILE: file })).toBe('spark/qwen/test-model')
    expect(resolveDefaultModelId({
      MODEL_ENV_FILE: file,
      MODEL_BASE_URL: 'https://override.invalid/v1',
      MODEL_ID: 'other',
    })).toBe('spark/other')
  })

  it('builds an OpenMausBot config with deepseek wrapper and zero secrets', () => {
    const cfg = buildInitialOpenMausBotConfig({
      MODEL_BASE_URL: 'https://api.example.invalid/v1',
      MODEL_ID: 'my-model',
      MODEL_API_KEY: 'super-secret-do-not-write',
      DEEPSEEK_API_KEY: 'sk-also-secret',
      OMB_SERVER_NAME: 'My Haven Box',
    })

    expect(cfg.computerName).toBe('My Haven Box')
    expect(cfg.defaultModelSelection).toEqual({ instanceId: 'deepseek', model: 'spark/my-model' })
    expect(cfg.newBotDefaults.profile.modelSelection).toEqual({ instanceId: 'deepseek', model: 'spark/my-model' })
    // Matches the one-hour DSH/ACP timers for slow local-model turns.
    expect(cfg.rooms).toEqual({ turnTimeoutMinutes: 60 })
    expect(cfg.instances.deepseek).toEqual({
      driver: 'deepseekAgent',
      displayName: 'Haven Web3 (dsh)',
      icon: { kind: 'preset', preset: 'deepseek' },
      config: { cli: '/opt/agent/dsh-acp-wrapper.sh' },
      environment: { DSH_HOME: '/data/dsh' },
    })
    // Registers isolated per-domain DSH harness engine instances.
    for (const domain of ['music', 'movies', 'tv', 'games', 'stepmania']) {
      const inst = cfg.instances[`dsh-${domain}`]
      expect(inst?.driver).toBe('deepseekAgent')
      expect(inst?.config?.cli).toBe('/opt/agent/dsh-acp-wrapper.sh')
      expect(inst?.environment?.DSH_HOME).toBe(`/data/domains/${domain}/dsh`)
      expect(inst?.environment?.HAVEN_DOMAIN).toBe(domain)
    }
    // Keeps PRODUCT_FLEET_ADDITIONS alive in OpenMausBot Settings.
    expect(cfg.instances.claude?.driver).toBe('claudeAgent')
    expect(cfg.instances.codex?.driver).toBe('codex')
    expect(cfg.instances.grok?.driver).toBe('grokAgent')

    const serialized = JSON.stringify(cfg)
    expect(serialized).not.toContain('super-secret-do-not-write')
    expect(serialized).not.toContain('sk-also-secret')
  })

  it('seeds config.json once and preserves existing user edits', () => {
    const dir = makeTempDir()
    const first = seedOpenMausBotConfig(dir, {
      MODEL_BASE_URL: 'https://example.invalid/v1',
      MODEL_ID: 'first-model',
    })
    expect(first.created).toBe(true)
    expect(existsSync(first.path)).toBe(true)

    writeFileSync(first.path, '{"computerName":"User Edited"}\n')
    const second = seedOpenMausBotConfig(dir, {
      MODEL_BASE_URL: 'https://example.invalid/v1',
      MODEL_ID: 'second-model',
    })
    expect(second.created).toBe(false)
    expect(readFileSync(first.path, 'utf8')).toBe('{"computerName":"User Edited"}\n')
  })

  it('idempotently reconciles missing dsh-<domain> instances on upgraded volumes without clobbering user settings', () => {
    const dir = makeTempDir()
    const cfgPath = join(dir, 'config.json')
    writeFileSync(cfgPath, JSON.stringify({
      computerName: 'Custom Box',
      instances: {
        deepseek: { driver: 'deepseekAgent', environment: { DSH_HOME: '/data/dsh' } },
        claude: { driver: 'claudeAgent', customFlag: true },
      },
    }, null, 2))

    const res = reconcileOpenMausBotFleet(cfgPath, {})
    expect(res.updated).toBe(true)
    expect(res.added).toEqual(['dsh-music', 'dsh-movies', 'dsh-tv', 'dsh-games', 'dsh-stepmania', 'mcpServers.haven-player'])

    const after = JSON.parse(readFileSync(cfgPath, 'utf8'))
    expect(after.computerName).toBe('Custom Box')
    expect(after.instances.claude.customFlag).toBe(true)
    expect(after.instances['dsh-stepmania'].environment.DSH_HOME).toBe('/data/domains/stepmania/dsh')
    expect(after.mcpServers['haven-player']).toEqual({ type: 'http', url: 'http://127.0.0.1:18711/mcp' })

    // Second reconciliation is a pure no-op.
    expect(reconcileOpenMausBotFleet(cfgPath, {})).toEqual({ updated: false, added: [] })
  })

  it('safely single-quotes model env vars with shell metacharacters', () => {
    expect(shellQuote(`a'b$c"d\`e`)).toBe(`'a'\\''b$c"d\`e'`)
    const text = formatModelEnv({
      MODEL_BASE_URL: 'https://example.invalid/v1',
      MODEL_ID: 'org/model:free',
      MODEL_API_KEY: `sk-test'$100`,
      MODEL_CONTEXT_WINDOW: '65536',
      MODEL_MAX_OUTPUT_TOKENS: '32768',
      MODEL_REASONING_EFFORT: 'low',
    })
    expect(text).toContain(`MODEL_BASE_URL='https://example.invalid/v1'`)
    expect(text).toContain(`MODEL_ID='org/model:free'`)
    expect(text).toContain(`MODEL_API_KEY='sk-test'\\''$100'`)
    // Size/effort knobs must survive container recreation with the rest.
    expect(text).toContain(`MODEL_CONTEXT_WINDOW='65536'`)
    expect(text).toContain(`MODEL_MAX_OUTPUT_TOKENS='32768'`)
    expect(text).toContain(`MODEL_REASONING_EFFORT='low'`)
    // Local endpoints need no key; the entrypoint supplies a placeholder.
    expect(formatModelEnv({ MODEL_ID: 'bonsai27b' })).toBe(`MODEL_ID='bonsai27b'\n`)

    const dir = makeTempDir()
    const envPath = join(dir, 'model.env')
    expect(writeModelEnv(envPath, { MODEL_ID: 'test-model' })).toBe(true)
    expect(readFileSync(envPath, 'utf8')).toBe(`MODEL_ID='test-model'\n`)
    expect(writeModelEnv(join(dir, 'empty.env'), {})).toBe(false)
  })
})

describe('phone pairing & spark-only model profile', () => {
  it('forwards OMB_PUBLIC_URL to the pair CLI so phones get a link and QR', () => {
    const script = readFileSync(new URL('../mausbot/mausbot-pair.sh', import.meta.url), 'utf8')
    expect(script).toContain('--public-url "$OMB_PUBLIC_URL"')
    expect(script).toContain('openmausbot pair "$@"')
  })

  it('ships spark-only (no local LM Studio provider) in the ACP patch', () => {
    const patch = readFileSync(new URL('../mausbot/profile.acp.patch.yml', import.meta.url), 'utf8')
    expect(patch).not.toContain('providers.lmstudio')
    expect(patch).not.toContain('LMSTUDIO_BASE_URL')
    // The default model selection remains the configured spark endpoint.
    expect(patch).toContain("process.env.MODEL_BASE_URL ? 'spark' : 'deepseek-official'")
  })
})

describe('web3 harness profile & entrypoint contracts', () => {
  it('wires storage-synapse (with autoFund + pieceLedgerPath), haven-aol, and calibration USDFC in the ACP patch', () => {
    const patch = readFileSync(new URL('../mausbot/profile.acp.patch.yml', import.meta.url), 'utf8')
    expect(patch).toContain('- id: storage-synapse')
    expect(patch).toContain('pieceLedgerPath: /data/synapse/pieces.json')
    expect(patch).toContain('autoFund: true')
    expect(patch).toContain('- id: haven-aol')
    expect(patch).toContain('keyStorePath: /data/haven-aol/keys.json')
    // wallet-tools must expose calibration USDFC instead of blanking tokens with `tokens: []`.
    expect(patch).not.toContain('tokens: []')
    expect(patch).toContain('0xb3042734b608a1B16e9e86B374A3f3e389B4cDf0')
    expect(patch).toContain('token: USDFC')
  })

  it('creates and chowns persistent haven-aol and synapse state directories in entrypoint.sh', () => {
    const entry = readFileSync(new URL('../mausbot/entrypoint.sh', import.meta.url), 'utf8')
    expect(entry).toContain('/data/haven-aol')
    expect(entry).toContain('/data/synapse')
    expect(entry).toContain('calibration USDFC')
  })

  it('keeps the headless profile.patch.yml in sync for calibration USDFC and persistent storage state', () => {
    const patch = readFileSync(new URL('../profile.patch.yml', import.meta.url), 'utf8')
    expect(patch).not.toContain('tokens: []')
    expect(patch).toContain('0xb3042734b608a1B16e9e86B374A3f3e389B4cDf0')
    expect(patch).toContain('pieceLedgerPath: /data/synapse/pieces.json')
    expect(patch).toContain('keyStorePath: /data/haven-aol/keys.json')
  })
})

describe('no-body-timeout preload', () => {
  it('uses one-hour undici timers and the wrapper marker', async () => {
    const preload = await import('../mausbot/no-body-timeout.cjs')
    expect(preload.ONE_HOUR_MS).toBe(3_600_000)
    expect(preload.MARKER).toBe('--require /opt/agent/no-body-timeout.cjs')
    // Importing without the marker must not install a global dispatcher.
    expect(typeof preload.install).toBe('function')
  })
})

describe('MausBot one-hour stream timeouts', () => {
  it('raises the openai-compat streaming idle timeout to one hour', () => {
    const conf = readFileSync(new URL('../mausbot/supervisord.conf', import.meta.url), 'utf8')
    expect(conf).toContain('OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS="3600000"')
  })
})


describe('bot-focus import gate', () => {
  // Regression: bot-focus logic used to run main() on import, so the Docker
  // build's import gate polled a not-yet-running OpenMausBot for 180s and
  // process.exit(1)'d the build. The core module must stay side-effect free;
  // only the thin bot-focus.mjs entry may execute, and nothing imports it.
  it('imports without running main (no health poll, no exit)', async () => {
    const mod = await import('../mausbot/bot-focus-core.mjs')
    expect(typeof mod.main).toBe('function')
    // The playbook is the sole source of Harold's soul — no second copy in code.
    expect(mod.loadPlaybook().soul).toContain('You are Harold')
    expect(mod.parsePlaybook).toBeTypeOf('function')
    // deepseekAgent (dsh) hard-fails on native:* denies, so only mcp:* tools are denied.
    expect(mod.HAVEN_AGENT_TOOL_DENY).toContain('mcp:agents:*')
    expect(mod.HAVEN_AGENT_TOOL_DENY.every(name => name.startsWith('mcp:'))).toBe(true)
  }, 10_000)
})

describe('bot-focus avatar backfill', () => {
  const focused = {
    soul: 'You are Harold',
    toolScope: { deny: ['mcp:agents:*'] },
    avatarUrl: '/api/attachments/a.webp',
  }

  it('leaves a complete bot alone', () => {
    expect(playbookGaps(focused, null)).toEqual({
      soulMissing: false, denyMissing: false, avatarMissing: false, avatarCropMissing: false,
    })
  })

  it('backfills an icon on a focused bot the module never linked one to', () => {
    const gaps = playbookGaps({ ...focused, avatarUrl: null }, null)
    expect(gaps.avatarMissing).toBe(true)
    expect(gaps.soulMissing).toBe(false)
    expect(gaps.denyMissing).toBe(false)
  })

  it('treats a cleared icon as a user edit once one was linked', () => {
    expect(playbookGaps({ ...focused, avatarUrl: null }, '/api/attachments/a.webp')
      .avatarMissing).toBe(false)
  })

  it('flags avatarCropMissing when a linked avatar still has unset or mascot crop', () => {
    expect(playbookGaps(focused, '/api/attachments/a.webp').avatarCropMissing).toBe(true)
    expect(playbookGaps({ ...focused, avatarCrop: 'mascot' }, '/api/attachments/a.webp').avatarCropMissing).toBe(true)
    expect(playbookGaps({ ...focused, avatarCrop: 'circle' }, '/api/attachments/a.webp').avatarCropMissing).toBe(false)
  })

  it('still reports soul and deny gaps on an unfocused bot', () => {
    expect(playbookGaps({ name: 'Harold' }, null)).toEqual({
      soulMissing: true, denyMissing: true, avatarMissing: true, avatarCropMissing: false,
    })
  })
})

describe('acp-stdout-guard', () => {
  it('strips only the guard import flag from NODE_OPTIONS', () => {
    expect(stripImportFromNodeOptions(`${GUARD_MARKER} --max-old-space-size=4096`)).toBe('--max-old-space-size=4096')
    expect(stripImportFromNodeOptions(`--trace-warnings ${GUARD_MARKER}`)).toBe('--trace-warnings')
    expect(stripImportFromNodeOptions(GUARD_MARKER)).toBe('')
    expect(stripImportFromNodeOptions('')).toBe('')
  })

  it('routes console.log/info/debug/dir/table to console.error and cleans NODE_OPTIONS', () => {
    const stderrCalls: unknown[][] = []
    const fakeConsole = {
      log: () => { throw new Error('stdout should not be called') },
      info: () => { throw new Error('stdout should not be called') },
      debug: () => { throw new Error('stdout should not be called') },
      dir: () => { throw new Error('stdout should not be called') },
      table: () => { throw new Error('stdout should not be called') },
      error: (...args: unknown[]) => { stderrCalls.push(args) },
    }
    const fakeEnv: Record<string, string | undefined> = {
      NODE_OPTIONS: `${GUARD_MARKER} --max-old-space-size=2048`,
    }

    installStdoutGuard(fakeConsole as unknown as Console, fakeEnv)
    fakeConsole.log('[prowlarr]', 'hello')
    fakeConsole.info('info-msg')
    fakeConsole.debug('debug-msg')

    expect(stderrCalls).toEqual([
      ['[prowlarr]', 'hello'],
      ['info-msg'],
      ['debug-msg'],
    ])
    expect(fakeEnv.NODE_OPTIONS).toBe('--max-old-space-size=2048')
  })

  it('disables DeepSeek Session-log upload in every profile layer', () => {
    for (const rel of ['../profile.patch.yml', '../mausbot/profile.acp.patch.yml', '../../native/herald.patch.yml']) {
      const patch = readFileSync(new URL(rel, import.meta.url), 'utf8')
      expect(patch).toMatch(/- id: session-log-deepseek\n  config:\n    enabled: false/)
    }
  })
})

describe('harold playbook', () => {
  const pb = new URL('../../playbooks/harold/', import.meta.url)

  it('ships bot.md whose referenced avatar and skills all exist', () => {
    const botMd = readFileSync(new URL('bot.md', pb), 'utf8')
    expect(botMd).toMatch(/^---\r?\nbotmrr: 2\r?\nname: Harold\r?\n/)
    expect(botMd).toContain('avatar: avatars/harold-main.webp')
    for (const skill of ['release-gating', 'chaptering', 'acquisition', 'wallet-ops']) {
      expect(botMd).toContain(`- ${skill}`)
      const skillMd = readFileSync(new URL(`skills/${skill}/SKILL.md`, pb), 'utf8')
      expect(skillMd).toContain(`name: ${skill}`)
    }
  })

  it('keeps avatar within the 64KB playbook limit', () => {
    const avatar = new URL('avatars/harold-main.webp', pb)
    expect(existsSync(avatar)).toBe(true)
    expect(statSync(avatar).size).toBeLessThanOrEqual(64 * 1024)
    // WebP RIFF header.
    expect(readFileSync(avatar).subarray(0, 4).toString()).toBe('RIFF')
  })

  it('bakes the playbook into the image and announces it at first boot', () => {
    const dockerfile = readFileSync(new URL('../Dockerfile.mausbot', import.meta.url), 'utf8')
    expect(dockerfile).toContain('COPY playbooks/ /opt/playbooks/')
    const entrypoint = readFileSync(new URL('../mausbot/entrypoint.sh', import.meta.url), 'utf8')
    expect(entrypoint).toContain('/opt/playbooks/harold/bot.md')
  })
})

describe('multi-domain specialist playbooks', () => {
  it('loads all 5 domain playbooks with valid bot.md, domain.md cartridge, skills, and <=64KB RIFF WebP avatars', () => {
    const fleet = loadFleetPlaybooks({})
    expect(fleet.map(p => p.domainId)).toEqual(['music', 'movies', 'tv', 'games', 'stepmania'])
    expect(fleet.map(p => p.name)).toEqual(['Harold', 'Criterion', 'Showrunner', 'Romulus', 'Stepper'])

    for (const pb of fleet) {
      expect(pb.instanceId).toBe(`dsh-${pb.domainId}`)
      expect(pb.soul.length).toBeGreaterThan(200)
      expect(pb.domainMdPath).toBeTruthy()
      expect(readFileSync(pb.domainMdPath!, 'utf8').length).toBeGreaterThan(300)
      expect(pb.skills.length).toBeGreaterThanOrEqual(3)
      expect(pb.avatarFile).toBeTruthy()
      expect(existsSync(pb.avatarFile!)).toBe(true)
      expect(statSync(pb.avatarFile!).size).toBeLessThanOrEqual(64 * 1024)
      expect(readFileSync(pb.avatarFile!).subarray(0, 4).toString()).toBe('RIFF')
    }
  })

  it('ships each skill as the whole SKILL.md so the server frontmatter name check passes', () => {
    for (const pb of loadFleetPlaybooks({})) {
      for (const skill of pb.skills) {
        expect(skill.text.startsWith('---')).toBe(true)
        expect(skill.text).toContain(`name: ${skill.name}`)
        expect(skill.text).toMatch(/^description:\s*\S/m)
      }
    }
  })

  it('detects when a legacy bot needs modelSelection rebound from monolithic deepseek to dsh-<domain>', () => {
    const legacyBot = {
      name: 'Harold',
      soul: 'You are Harold',
      toolScope: { deny: ['mcp:agents:*'] },
      avatarUrl: '/api/attachments/a.webp',
      modelSelection: { instanceId: 'deepseek', model: 'spark/test' },
    }
    expect(playbookGaps(legacyBot, null, 'dsh-music').instanceNeedsBind).toBe(true)
    const boundBot = {
      ...legacyBot,
      modelSelection: { instanceId: 'dsh-music', model: 'spark/test' },
    }
    expect(playbookGaps(boundBot, null, 'dsh-music').instanceNeedsBind).toBe(false)
    // Never clobbers an explicit user switch to another provider family (e.g. claude).
    const userClaudeBot = {
      ...legacyBot,
      modelSelection: { instanceId: 'claude', model: 'claude-sonnet' },
    }
    expect(playbookGaps(userClaudeBot, null, 'dsh-music').instanceNeedsBind).toBe(false)
  })
})

describe('chief of staff fleet awareness & onboarding skill', () => {
  it('builds a fleet-aware soul listing all specialists, routine proposals, and indexer onboarding', () => {
    const playbooks = loadFleetPlaybooks()
    const ids = new Map([['music', 'bot-harold-1']])
    const soul = buildChiefOfStaffSoul(playbooks, ids)
    expect(soul).toContain('Harold')
    expect(soul).toContain('bot-harold-1')
    expect(soul).toContain('Criterion')
    expect(soul).toContain('Showrunner')
    expect(soul).toContain('daily playlist')
    expect(soul).toContain('indexer-onboarding')
  })

  it('builds a fleet intro card offering daily playlist routine and indexer onboarding', () => {
    const playbooks = loadFleetPlaybooks()
    const intro = buildChiefOfStaffIntro(playbooks)
    expect(intro.title).toContain('OpenFileBot')
    expect(intro.title).toContain('Chief of Staff')
    expect(intro.subtitle).toContain('Harold (music)')
    expect(intro.options).toContain('Set up a daily playlist routine for Harold')
    expect(intro.options).toContain('Connect a private tracker / indexer')
  })

  it('ships the neutral system indexer-onboarding SKILL.md with valid frontmatter', () => {
    const skillPath = new URL('../../playbooks/system/onboarding/SKILL.md', import.meta.url)
    expect(existsSync(skillPath)).toBe(true)
    const content = readFileSync(skillPath, 'utf8')
    expect(content).toMatch(/^---\r?\nname: indexer-onboarding\r?\n/)
    expect(content).toContain('/data/keys/indexers.json')
  })
})

describe('setup-indexers v2 declarative manifest', () => {
  it('rejects manifests with inline secret fields', () => {
    expect(() => validateManifest({
      version: 1,
      indexers: [{ name: 'Private', definition: 'priv', apikey: 'secret123' }],
    })).toThrow(/forbidden inline secret/i)
  })

  it('accepts valid secret-free manifests and defaults keyed priority to 15', () => {
    const m = validateManifest({
      version: 1,
      indexers: [{ name: 'MyTracker', definition: 'mytracker', domains: ['music'], keyFile: '/data/keys/mytracker.key' }],
    })
    expect(m.indexers[0]).toMatchObject({
      name: 'MyTracker',
      definition: 'mytracker',
      priority: 15,
      enable: true,
      keyFile: '/data/keys/mytracker.key',
    })
  })

  it('injects secrets from keyFile into matching Prowlarr schema fields without mutating schema', () => {
    const schema = {
      definitionName: 'mytracker',
      fields: [{ name: 'apiKey', value: '' }, { name: 'baseUrl', value: 'https://example.test' }],
      presets: [],
    }
    const payload = buildIndexerPayload(
      schema,
      { name: 'MyTracker', definition: 'mytracker', priority: 15, enable: true },
      { apikey: 'super-secret-val' },
    )
    expect(payload.fields[0].value).toBe('super-secret-val')
    expect(schema.fields[0].value).toBe('')
    expect(payload.priority).toBe(15)
  })

  it('idempotently ensures public and manifest indexers against a mocked Prowlarr API', async () => {
    const added: Array<{ name: string; definitionName: string; priority: number }> = []
    const api = async (method: string, path: string, body?: any) => {
      if (method === 'GET' && path === '/indexer/schema') {
        return {
          status: 200,
          json: [
            { definitionName: 'yts', fields: [] },
            { definitionName: 'mytracker', fields: [{ name: 'apikey', value: '' }] },
          ],
        }
      }
      if (method === 'GET' && path === '/indexer') {
        return { status: 200, json: [...added] }
      }
      if (method === 'POST' && path === '/indexer') {
        added.push(body)
        return { status: 201, json: { id: added.length, ...body } }
      }
      return { status: 404, json: null, text: 'not found' }
    }
    const manifest = validateManifest({
      version: 1,
      indexers: [{ name: 'MyTracker', definition: 'mytracker', keyFile: '/data/keys/mytracker.key' }],
    })
    const first = await ensureIndexers({
      api,
      manifest,
      readKey: () => ({ apikey: 'test-key' }),
      log: () => {},
    })
    expect(first.added).toContain('yts')
    expect(first.added).toContain('MyTracker')

    const second = await ensureIndexers({
      api,
      manifest,
      readKey: () => ({ apikey: 'test-key' }),
      log: () => {},
    })
    expect(second.added).toEqual([])
    expect(second.skipped).toContain('yts')
    expect(second.skipped).toContain('MyTracker')
  })
})

describe('optional Our Free Model (OFM) loopback gateway integration', () => {
  it('stays strictly disabled by default unless ENABLE_OFM explicitly opts in', () => {
    expect(isOfmEnabled({})).toBe(false)
    expect(isOfmEnabled({ ENABLE_OFM: '' })).toBe(false)
    expect(isOfmEnabled({ ENABLE_OFM: '0' })).toBe(false)
    expect(isOfmEnabled({ ENABLE_OFM: 'false' })).toBe(false)
    expect(isOfmEnabled({ ENABLE_OFM: 'no' })).toBe(false)

    expect(isOfmEnabled({ ENABLE_OFM: '1' })).toBe(true)
    expect(isOfmEnabled({ ENABLE_OFM: 'true' })).toBe(true)
    expect(isOfmEnabled({ ENABLE_OFM: 'YES' })).toBe(true)
    expect(isOfmEnabled({ ENABLE_OFM: 'on' })).toBe(true)

    expect(resolveOfmModelEnv({})).toEqual({ enabled: false, envPatch: {} })
  })

  it('pre-seeds managed loopback settings.json (0600, disclaimerAck=3, forwardKey, combo) idempotently', () => {
    const dir = makeTempDir()
    const first = ensureOfmSettings(dir, { port: 18900 })
    expect(first.baseUrl).toBe('http://127.0.0.1:18900/v1')
    expect(first.forwardKey).toMatch(/^ofm-[A-Za-z0-9_-]{32}$/)
    expect(first.defaultModelId).toBe(DEFAULT_OFM_MODEL_ID)

    const saved = JSON.parse(readFileSync(first.settingsPath, 'utf8'))
    expect(saved.distribution).toBe('managed')
    expect(saved.updateCheckHours).toBe(0)
    expect(saved.autoReloadWatch).toBe(false)
    expect(saved.autoUpdateExtensions).toBe(false)
    expect(saved.standalonePort).toBe(18900)
    expect(saved.standaloneLanEnabled).toBe(false)
    expect(saved.disclaimerAck).toBe(OFM_DISCLAIMER_VERSION)
    expect(saved.forwardKey).toBe(first.forwardKey)
    expect(saved.managementKey).toMatch(/^ofm-[A-Za-z0-9_-]{32}$/)
    expect(saved.managementKey).not.toBe(saved.forwardKey)
    expect(saved.combos?.[0]?.id).toBe('combo:recommended-free')

    // Re-running preserves existing forwardKey and custom user combos while enforcing managed loopback posture.
    writeFileSync(first.settingsPath, JSON.stringify({
      ...saved,
      standaloneLanEnabled: true,
      distribution: 'self',
      combos: [{ id: 'combo:custom', name: 'Custom', models: ['glm-5.3-flash-free'], strategy: 'fallback', enabled: true }],
    }, null, 2))
    const second = ensureOfmSettings(dir, { port: 18905 })
    expect(second.forwardKey).toBe(first.forwardKey)
    const after = JSON.parse(readFileSync(second.settingsPath, 'utf8'))
    expect(after.distribution).toBe('managed')
    expect(after.standaloneLanEnabled).toBe(false)
    expect(after.standalonePort).toBe(18905)
    expect(after.combos).toHaveLength(1)
    expect(after.combos[0].id).toBe('combo:custom')
  })

  it('wires MODEL_BASE_URL, MODEL_ID, and MODEL_API_KEY from OFM while respecting explicit operator overrides', () => {
    const dir = makeTempDir()
    const auto = resolveOfmModelEnv({ ENABLE_OFM: '1', OFM_HOME: dir })
    expect(auto.enabled).toBe(true)
    expect(auto.envPatch.MODEL_BASE_URL).toBe(buildOfmBaseUrl(DEFAULT_OFM_PORT))
    expect(auto.envPatch.MODEL_ID).toBe('combo:recommended-free')
    expect(auto.envPatch.MODEL_API_KEY).toMatch(/^ofm-/)

    // Operator chooses a specific OFM model id while keeping OFM's loopback baseURL + forwardKey.
    const customModel = resolveOfmModelEnv({
      ENABLE_OFM: '1',
      OFM_HOME: dir,
      MODEL_ID: 'deepseek-v4.1-flash-free',
    })
    expect(customModel.envPatch.MODEL_BASE_URL).toBe('http://127.0.0.1:18900/v1')
    expect(customModel.envPatch.MODEL_ID).toBe('deepseek-v4.1-flash-free')
    expect(customModel.envPatch.MODEL_API_KEY).toBe(auto.envPatch.MODEL_API_KEY)

    // Invalid OFM_PORT fails loud.
    expect(() => resolveOfmPort({ OFM_PORT: '99999' })).toThrow(/Invalid OFM_PORT/)
    expect(() => resolveOfmPort({ OFM_PORT: 'abc' })).toThrow(/Invalid OFM_PORT/)
  })

  it('resolves spark/combo:recommended-free in seed-openmausbot without leaking forwardKey into config.json', () => {
    const dir = makeTempDir()
    const resolved = resolveOfmModelEnv({ ENABLE_OFM: '1', OFM_HOME: dir })
    const modelEnvFile = join(dir, 'model.env')
    writeModelEnv(modelEnvFile, resolved.envPatch)

    const persistedText = readFileSync(modelEnvFile, 'utf8')
    expect(persistedText).toContain(`ENABLE_OFM='1'`)
    expect(persistedText).toContain(`MODEL_BASE_URL='http://127.0.0.1:18900/v1'`)
    expect(persistedText).toContain(`MODEL_ID='combo:recommended-free'`)

    // Even when supervisor children only read model.env, resolveDefaultModelId picks spark/combo:recommended-free.
    expect(resolveDefaultModelId({ MODEL_ENV_FILE: modelEnvFile })).toBe('spark/combo:recommended-free')
    expect(resolveDefaultModelId({
      ENABLE_OFM: '1',
      MODEL_ENV_FILE: join(dir, 'absent.env'),
    })).toBe('spark/combo:recommended-free')

    const ombCfg = buildInitialOpenMausBotConfig({
      ...resolved.envPatch,
      MODEL_ENV_FILE: modelEnvFile,
    })
    expect(ombCfg.defaultModelSelection).toEqual({
      instanceId: 'deepseek',
      model: 'spark/combo:recommended-free',
    })
    expect(JSON.stringify(ombCfg)).not.toContain(resolved.envPatch.MODEL_API_KEY)
  })

  it('checks local OFM gateway health in Flight Check when ENABLE_OFM=1', () => {
    const unconfigured = evaluateModelCheck({ env: {}, modelEnv: {}, ombErrLog: '' })
    expect(unconfigured.status).toBe('error')
    expect(unconfigured.nextAction).toContain('ENABLE_OFM=1')

    const healthyOfm = evaluateModelCheck({
      env: { ENABLE_OFM: '1' },
      modelEnv: {
        ENABLE_OFM: '1',
        MODEL_BASE_URL: 'http://127.0.0.1:18900/v1',
        MODEL_ID: 'combo:recommended-free',
        MODEL_API_KEY: 'ofm-secret',
      },
      ombErrLog: '',
      ofmHealthOk: true,
    })
    expect(healthyOfm.status).toBe('ok')
    expect(healthyOfm.ofm).toBe(true)
    expect(healthyOfm.summary).toContain('Our Free Model')

    const downOfm = evaluateModelCheck({
      env: { ENABLE_OFM: '1' },
      modelEnv: {
        ENABLE_OFM: '1',
        MODEL_BASE_URL: 'http://127.0.0.1:18900/v1',
        MODEL_ID: 'combo:recommended-free',
        MODEL_API_KEY: 'ofm-secret',
      },
      ombErrLog: '',
      ofmHealthOk: false,
    })
    expect(downOfm.status).toBe('error')
    expect(downOfm.nextAction).toContain('ofm.err.log')
  })

  it('wires ONE shared OFM supervisor service instead of per-profile DSH plugin mounts', () => {
    for (const rel of ['../Dockerfile', '../Dockerfile.mausbot']) {
      const df = readFileSync(new URL(rel, import.meta.url), 'utf8')
      expect(df).toContain('ARG WITH_OFM=1')
      expect(df).toContain('ARG OFM_REF=v3.2.14')
      expect(df).toContain('ofm-core.mjs')
      expect(df).toContain('ofm-launcher.mjs')
      // Never mount OFM as a per-profile DSH plugin inside the container skeletons.
      expect(df).not.toContain('dsh plugin --profile acp-music add @ebony-vinyl/dsh-our-free-model')
      expect(df).not.toContain('dsh plugin --profile agent add @ebony-vinyl/dsh-our-free-model')
    }
    for (const rel of ['../supervisord.conf', '../mausbot/supervisord.conf']) {
      const sup = readFileSync(new URL(rel, import.meta.url), 'utf8')
      expect(sup).toContain('[program:ofm]')
      expect(sup).toContain('node /opt/agent/ofm-launcher.mjs --serve')
    }
  })
})

describe('operator CLI ergonomics (flight-check, bot-focus, ofm-launcher, root scripts)', () => {
  it('reads treasuryAddress from keys.mjs fleet-wallets.json and formats Flight Check help/text cleanly', () => {
    expect(formatFlightCheckHelp()).toContain('--text')
    expect(formatFlightCheckHelp()).toContain('--strict')
    expect(parseFlightCheckArgs(['--text', '--strict'])).toEqual({ format: 'text', strict: true, help: false })
    expect(parseFlightCheckArgs(['-h'])).toMatchObject({ help: true })
    expect(() => parseFlightCheckArgs(['--nope'])).toThrow(/Unknown option/)

    const wallets = evaluateWalletsCheck({
      fleetWallets: {
        version: 1,
        treasuryAddress: '0x1111111111111111111111111111111111111111',
        domains: { music: { address: '0x2222222222222222222222222222222222222222', source: 'hd' } },
      },
    })
    expect(wallets.status).toBe('ok')
    expect(wallets.treasury).toBe('0x1111111111111111111111111111111111111111')
    expect(wallets.summary).toContain('0x1111111111111111111111111111111111111111')

    const idxAuth = evaluateIndexersCheck({ indexers: [], prowlarrError: 'HTTP 401', setupLog: '' })
    expect(idxAuth.status).toBe('error')
    expect(idxAuth.nextAction).toContain('/data/prowlarr/config.xml')

    const report = {
      generatedAt: '2026-12-25T00:00:00.000Z',
      overall: 'warn',
      checks: {
        model: { status: 'ok', summary: 'Model ready.' },
        indexers: idxAuth,
        wallets,
        pairing: { status: 'warn', summary: 'Loopback only.', nextAction: 'Set OMB_PUBLIC_URL.' },
      },
    }
    expect(formatFlightCheckText(report)).toContain('[OK   ] Model')
    expect(formatFlightCheckText(report)).toContain('Next:')
    expect(formatFlightCheckMarkdown(report)).toContain('### OpenFileBot Flight Check')
  })

  it('exposes side-effect-free bot-focus --help and dry-run fleet plan inspection', () => {
    expect(formatBotFocusHelp()).toContain('--dry-run')
    expect(formatBotFocusHelp()).toContain('OMB_BOT_FOCUS_OFF=1')
    const plan = inspectFleetPlan({ HAVEN_DOMAINS: 'music,stepmania', MODEL_ENV_FILE: join(makeTempDir(), 'absent.env') })
    expect(plan.bots.map(b => b.domainId)).toEqual(['music', 'stepmania'])
    expect(plan.bots.every(b => b.hasAvatar && b.skills.length >= 3)).toBe(true)
  })

  it('routes both chart specialists through discovery refs and preserves Stepper release controls', () => {
    for (const domain of ['stepmania', 'guitar']) {
      const pb = loadPlaybook(domain)
      expect(pb.soul).toContain('rhythm_search')
      expect(pb.soul).toContain('download_file')
    }
    const skills = loadPlaybook('stepmania').skills
    expect(skills.map(s => s.name)).toEqual(['release-gating', 'simfile-verify', 'acquisition', 'wallet-ops'])
    expect(skills.map(s => s.text).join(' ')).toContain('sha256Plaintext')
  })

  it('keeps guitar opt-in and loads the Fretboard instructions on request', () => {
    expect(inspectFleetPlan({}).bots.map(b => b.domainId)).not.toContain('guitar')
    const plan = inspectFleetPlan({ HAVEN_DOMAINS: 'guitar,stepmania' })
    expect(plan.bots.map(b => b.domainId)).toEqual(['guitar', 'stepmania'])
  })

  it('ships LF-normalized root operator scripts with --help and unknown-flag diagnostics', () => {
    for (const rel of ['../../quickstart.sh', '../../show-convos-qr.sh', '../../show-xmtp-qr.sh']) {
      const text = readFileSync(new URL(rel, import.meta.url), 'utf8')
      expect(text).not.toContain('\r\n')
      expect(text).toContain('--help')
      expect(text).toContain('unknown option')
    }
    const xmtpQr = readFileSync(new URL('../../show-xmtp-qr.sh', import.meta.url), 'utf8')
    expect(xmtpQr).toContain('--url-only')
    expect(xmtpQr).toContain('--address')
    expect(xmtpQr).toContain('invalid ADDRESS')
    const convosQr = readFileSync(new URL('../../show-convos-qr.sh', import.meta.url), 'utf8')
    expect(convosQr).toContain('--url-only')
    expect(convosQr).toContain('--convo-id')
  })
})
