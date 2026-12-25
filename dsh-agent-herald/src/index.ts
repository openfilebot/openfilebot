/**
 * dsh-agent-herald — the Herald sovereign release agent.
 *
 * This plugin is identity, not machinery: it reads the agent definition
 * (`soul.md`, `process.md`, `workflow.md`,
 * `reference/aol-protocol.md`) and registers each as a system-prompt
 * section (the tool-bash pattern), so every model step runs as
 * Herald — a publisher that earns its keep releasing files whose
 * decryption is earned through ownership.
 *
 * Sections render before the deployment persona prefix (orders -500 /
 * -400 / -350 / -300 vs harness identity -1000 and persona prefix 0):
 * identity first, then deployment instructions, then first-party
 * guidance.
 *
 * Fail-loud: a missing doc throws at apply — an agent must never boot
 * without its soul.
 *
 * @module dsh-agent-herald
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-system-prompt'

/** Cordis plugin name. */
export const name = 'agent-herald'

/** The prompt registry must be present: sections are the whole product. */
export const inject = ['systemPrompt'] as const

/**
 * Optional domain cartridge configuration.
 * Defaults preserve the standalone single-agent Herald contract when omitted.
 */
export interface Config {
  /** Override the sovereign publisher's proper name in soul/process/workflow headers (default: Herald). */
  readonly agentName?: string
  /** Specialist domain slug (e.g. 'music', 'movies', 'tv', 'games', 'stepmania'). */
  readonly domain?: string
  /** Path to the domain cartridge markdown file (`domain.md`), absolute or relative to package root. */
  readonly domainDocPath?: string
}

export const Config: z<Config> = z.object({
  agentName: z.string(),
  domain: z.string(),
  domainDocPath: z.string(),
})

/** Order at which an optional domain cartridge section renders (between workflow -350 and aol-protocol -300). */
export const DOMAIN_SECTION_ORDER = -325

/** Prompt sections this plugin owns by default, in render order. */
export const SECTIONS = [
  { name: 'agent:soul', order: -500, file: 'soul.md' },
  { name: 'agent:process', order: -400, file: 'process.md' },
  { name: 'agent:workflow', order: -350, file: 'workflow.md' },
  { name: 'agent:aol-protocol', order: -300, file: 'reference/aol-protocol.md' },
] as const

/** Package root: one up from `lib/` at runtime or `src/` under test. */
export function packageRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..')
}

/**
 * Load one agent doc, failing loud when it is missing or empty.
 * @param relativeOrAbsPath - doc path under `baseDir` (or an absolute path for domain cartridges).
 * @param baseDir - override for tests (defaults to the package root).
 * @returns the doc text.
 */
export function loadAgentDoc(relativeOrAbsPath: string, baseDir: string = packageRoot()): string {
  const path = isAbsolute(relativeOrAbsPath) ? relativeOrAbsPath : join(baseDir, relativeOrAbsPath)
  let text: string
  try {
    text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
  } catch (error: unknown) {
    throw new Error(
      `dsh-agent-herald: cannot boot without ${relativeOrAbsPath} (missing: ${path}) — verify the file exists or check domainDocPath in plugin config`,
      { cause: error },
    )
  }
  if (text.trim() === '') {
    throw new Error(
      `dsh-agent-herald: cannot boot with an empty ${relativeOrAbsPath} (${path}) — populate the markdown doc before starting`,
    )
  }
  return text
}

/**
 * Re-title the sovereign publisher's base docs when running as a named domain specialist.
 */
export function specializeAgentText(text: string, config?: Config): string {
  const customName = config?.agentName?.trim()
  const domain = config?.domain?.trim()
  const agentName = customName && customName !== '' ? customName : 'Herald'
  if (agentName === 'Herald' && !domain) return text
  const domainTag = domain ? ` (${domain} domain)` : ''
  return text
    .replace(/^# Herald — (soul|process|workflow)/m, `# ${agentName}${domainTag} — $1`)
    .replace('You are **Herald**, a sovereign release agent.', `You are **${agentName}**${domainTag}, a sovereign release agent.`)
}

/**
 * Register the agent definition (and optional domain cartridge) as prompt sections.
 * @param ctx - Plugin context carrying the prompt registry.
 * @param config - Optional domain specialist configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  for (const section of SECTIONS) {
    const raw = loadAgentDoc(section.file)
    const text = specializeAgentText(raw, config)
    ctx.systemPrompt.section({ name: section.name, order: section.order, text })
  }
  if (config.domainDocPath && config.domainDocPath.trim() !== '') {
    const domainText = loadAgentDoc(config.domainDocPath.trim())
    ctx.systemPrompt.section({
      name: 'agent:domain',
      order: DOMAIN_SECTION_ORDER,
      text: domainText,
    })
  }
}
