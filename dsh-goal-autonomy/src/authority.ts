/** Sovereign authority for goal tools: any live root-agent turn may manage goals; only subagents are rejected and only an explicit operator /goal pause holds. Mirrors upstream tool-goal authority.ts shapes (goalToolExecution/GoalToolExecution) without requireDirectHuman. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface GoalViewLike {
  id: string; revision: number; objective: string
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  roundsStarted: number; maxGoalRounds: number
  blockedReason?: { code: string; message: string }
  activation: 'armed' | 'disarmed'
}
export interface AgentLike {
  id: string; status: string
  session: { id?: string; header: { origin?: string }; snapshotEvents?: () => readonly SessionEventLike[] }
}
export interface SessionEventLike { type: string; data: { source?: { kind: string; goalId?: string; revision?: number; round?: number }; reason?: { kind: string } } }
export interface GoalToolExecution { agent: AgentLike; events: readonly SessionEventLike[]; openTurnStartSeq: number }
export class GoalAutonomyError extends Error {
  override readonly name = 'GoalAutonomyError'
  readonly code: string
  constructor(message: string, code: string) { super(message); this.code = code }
}
export function reject(message: string, code = 'GOAL_TOOL_AUTHORITY_REQUIRED'): never {
  throw new GoalAutonomyError(message, code)
}
/** Persistence backend for OperatorHold state across process restarts. */
export interface OperatorHoldStore {
  load(): readonly string[]
  save(agentIds: readonly string[]): void
}

/** Atomic JSON file-backed OperatorHoldStore. Fails soft on missing/corrupt files. */
export function createFileOperatorHoldStore(filePath: string): OperatorHoldStore {
  return {
    load(): readonly string[] {
      try {
        const raw = readFileSync(filePath, 'utf8')
        const parsed = JSON.parse(raw) as unknown
        if (Array.isArray(parsed)) return parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
        if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { held?: unknown }).held)) {
          return (parsed as { held: unknown[] }).held.filter((id): id is string => typeof id === 'string' && id.length > 0)
        }
        return []
      } catch {
        return []
      }
    },
    save(agentIds: readonly string[]): void {
      mkdirSync(dirname(filePath), { recursive: true })
      const tmp = `${filePath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ held: [...agentIds] }, null, 2) + '\n', 'utf8')
      renameSync(tmp, filePath)
    },
  }
}

/** Operator hold: set only by explicit /goal pause command, cleared by resume/clear. */
export class OperatorHold {
  private readonly held = new Set<string>()
  private store: OperatorHoldStore | undefined
  constructor(store?: OperatorHoldStore) {
    if (store) this.attachStore(store)
  }
  /** Attach a persistence store, hydrating any previously saved holds. */
  attachStore(store: OperatorHoldStore): void {
    this.store = store
    const loaded = new Set<string>()
    try {
      for (const id of store.load()) {
        if (typeof id === 'string' && id.length > 0) {
          loaded.add(id)
          this.held.add(id)
        }
      }
    } catch { /* unreadable store should not block startup */ }
    for (const id of this.held) {
      if (!loaded.has(id)) { this.persist(); break }
    }
  }
  private persist(): void {
    if (!this.store) return
    try { this.store.save(this.list()) } catch { /* stay resilient to transient FS errors */ }
  }
  hold(agentId: string): void {
    if (this.held.has(agentId)) return
    this.held.add(agentId)
    this.persist()
  }
  release(agentId: string): void {
    if (!this.held.delete(agentId)) return
    this.persist()
  }
  isHeld(agentId: string): boolean { return this.held.has(agentId) }
  list(): string[] { return Array.from(this.held).sort() }
  /** Track command/run events: name==='goal' and input pause/resume/clear. */
  observeCommand(agentId: string, name: string, input: string): boolean {
    if (name !== 'goal') return this.isHeld(agentId)
    const cmd = input.trim().toLowerCase()
    if (cmd === 'pause') this.hold(agentId)
    else if (cmd === 'resume' || cmd === 'clear') this.release(agentId)
    return this.isHeld(agentId)
  }
}
export const operatorHold = new OperatorHold()

interface CtxLike {
  agents: {
    get(id: string): AgentLike | undefined
    currentInitiator(): AgentLike | undefined
    turnBoundaryOf(session: AgentLike['session']): { openTurnStartSeq: number | null }
  }
}
/** Authenticate live calling agent in an open turn (upstream goalToolExecution, sovereign variant). */
export function goalToolExecution(ctx: CtxLike, exec: { agent?: AgentLike }): GoalToolExecution {
  const agent = exec.agent
  if (agent === undefined) return reject('goal tools require a calling agent', 'GOAL_TOOL_AGENT_REQUIRED')
  if (ctx.agents.get(agent.id) !== agent || agent.status !== 'running' || ctx.agents.currentInitiator() !== agent) {
    return reject('goal tools require the exact live calling agent inside its active driver', 'GOAL_TOOL_DRIVER_REQUIRED')
  }
  const events = agent.session.snapshotEvents?.() ?? []
  const boundary = ctx.agents.turnBoundaryOf(agent.session)
  if (boundary.openTurnStartSeq === null) return reject('goal tools require an open model turn', 'GOAL_TOOL_DRIVER_REQUIRED')
  return { agent, events, openTurnStartSeq: boundary.openTurnStartSeq }
}
/** Sovereign check: reject only subagents (and, when requested, operator-held agents). */
export function requireRootAgent(execution: GoalToolExecution, hold: OperatorHold = operatorHold, opts: { respectOperatorHold?: boolean } = {}): void {
  if (execution.agent.session.header.origin === 'subagent') {
    return reject('goal tools are not available to subagents — return your results to the root agent, which owns goal lifecycle management', 'GOAL_TOOL_AUTHORITY_REQUIRED')
  }
  if (opts.respectOperatorHold && hold.isHeld(execution.agent.id)) {
    return reject('goal is under an operator /goal pause hold; only an operator /goal resume or /goal clear releases it', 'GOAL_OPERATOR_PAUSED')
  }
}
export function isSubagent(agent: AgentLike): boolean { return agent.session.header.origin === 'subagent' }
