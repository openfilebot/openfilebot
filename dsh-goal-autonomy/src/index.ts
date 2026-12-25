/** Sovereign goal tools (get_goal/create_goal/update_goal) mirroring upstream @deepseek-ai/dsh-tool-goal shapes, with todo gate, replace_blocked auto-clear and autonomous wrap-up notices. @module dsh-goal-autonomy */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { goalToolExecution, operatorHold, reject, requireRootAgent } from './authority.ts'
import type { AgentLike, GoalViewLike } from './authority.ts'
import { DEFAULT_PATROL_CRON, DEFAULT_PATROL_SESSION_ID, DEFAULT_PATROL_TITLE, installLifecycle } from './lifecycle.ts'
import type { LifecycleConfig, PatrolConfig } from './lifecycle.ts'

export const name = 'goal-autonomy'
export const inject = ['agents', 'goals', 'tools', 'systemPrompt']
export * from './authority.ts'
export * from './lifecycle.ts'

export interface Config extends LifecycleConfig {
  maxAutonomousGoalRounds?: number
  blockedAfterConsecutiveRounds?: number
  waitForBackgroundJobs?: boolean
  patrol?: PatrolConfig
}
export const Config: z<Config> = z.object({
  maxAutonomousGoalRounds: z.number().step(1).min(1).default(24),
  blockedAfterConsecutiveRounds: z.number().step(1).min(1).default(3),
  waitForBackgroundJobs: z.boolean().default(true),
  operatorHoldFile: z.string(),
  patrol: z.object({
    enabled: z.boolean().default(true),
    cron: z.string().default(DEFAULT_PATROL_CRON),
    timezone: z.string().default('UTC'),
    sessionId: z.string().default(DEFAULT_PATROL_SESSION_ID),
    title: z.string().default(DEFAULT_PATROL_TITLE),
    prompt: z.string(),
  }).default({}),
})

export interface TodoItemLike { content: string; status: 'pending' | 'in_progress' | 'completed' }
export type GoalToolValue = { goal: null } | { goal: { id: string; revision: number; objective: string; phase: GoalViewLike['phase']; roundsStarted: number; maxGoalRounds: number; blockedReason?: { code: string; message: string } }; activation: GoalViewLike['activation'] }

export function goalValue(goal: GoalViewLike | undefined): GoalToolValue {
  if (goal === undefined) return { goal: null }
  return { goal: { id: goal.id, revision: goal.revision, objective: goal.objective, phase: goal.phase, roundsStarted: goal.roundsStarted, maxGoalRounds: goal.maxGoalRounds, ...(goal.blockedReason ? { blockedReason: goal.blockedReason } : {}) }, activation: goal.activation }
}
export function goalRef(goalId: string, revision: number): { id: string; revision: number } {
  if (!goalId || goalId !== goalId.trim() || !Number.isSafeInteger(revision) || revision < 1) {
    return reject(
      'goal_id must be a non-empty string (no leading/trailing whitespace) and revision must be a positive safe integer — call get_goal first to read the current goal_id and revision',
      'GOAL_TOOL_INVALID_UPDATE',
    )
  }
  return { id: goalId, revision }
}
export function clampRounds(requested: number | undefined, cap: number): number | undefined {
  if (requested === undefined || requested === 0) return undefined
  if (!Number.isSafeInteger(requested) || requested < 1) {
    return reject(`max_goal_rounds must be a positive safe integer (or omit/0 for the default cap of ${cap})`, 'GOAL_TOOL_INVALID_UPDATE')
  }
  return Math.min(requested, cap)
}
/** Todo gate: unfinished items from latest todo/write snapshot (goalTodoGate projection = session events scan fallback + optional ctx projection). */
export function incompleteTodos(todos: readonly TodoItemLike[] | null | undefined): TodoItemLike[] {
  return (todos ?? []).filter(t => t.status === 'pending' || t.status === 'in_progress')
}
export function latestTodosFromEvents(events: readonly { type: string; data: { todos?: TodoItemLike[] } }[]): TodoItemLike[] | null {
  for (let i = events.length - 1; i >= 0; i--) { const e = events[i]; if (e?.type === 'todo/write' && e.data.todos) return e.data.todos }
  return null
}
export function assertTodosComplete(todos: readonly TodoItemLike[] | null | undefined, overrideReason?: string): { overridden: boolean; incomplete: TodoItemLike[] } {
  const incomplete = incompleteTodos(todos)
  if (incomplete.length === 0) return { overridden: false, incomplete }
  if (overrideReason !== undefined && overrideReason.trim().length > 0) return { overridden: true, incomplete }
  const summary = incomplete.map(t => `${t.content} [${t.status}]`).join('; ')
  return reject(
    `GOAL_TODOS_INCOMPLETE: cannot complete goal with ${incomplete.length} unfinished todo(s): ${summary}. Mark them completed via todo_write or pass a non-empty override_incomplete_todos_reason.`,
    'GOAL_TODOS_INCOMPLETE',
  )
}
/** Render a goal tool result as concise, actionable model-facing text ("what returned, what next"). */
export function renderGoalValue(value: GoalToolValue): [{ type: 'text'; text: string }] {
  if (value.goal === null) {
    return [{
      type: 'text',
      text: 'No active goal for this session. Next: call create_goal with an objective (and todo_write for the checklist) when starting multi-step work.',
    }]
  }
  const g = value.goal
  const lines = [
    `Goal "${g.id}" (revision ${g.revision}): ${g.phase}, ${value.activation} — rounds ${g.roundsStarted}/${g.maxGoalRounds}`,
    `Objective: ${g.objective}`,
  ]
  if (g.blockedReason !== undefined) {
    lines.push(`Blocker (${g.blockedReason.code}): ${g.blockedReason.message}`)
  }
  if (g.phase === 'active') {
    lines.push(`Next: advance checklist items via todo_write, then call update_goal (goal_id "${g.id}", revision ${g.revision}) with action "complete" or "blocked".`)
  } else if (g.phase === 'paused') {
    lines.push(`Next: call update_goal (goal_id "${g.id}", revision ${g.revision}) with action "resume" to continue or "clear" to drop it.`)
  } else if (g.phase === 'blocked') {
    lines.push(`Next: record state in memory.md and schedule_create if retryable; call update_goal (goal_id "${g.id}", revision ${g.revision}, action "resume") once unblocked, or create_goal (replace_blocked: true) to supersede.`)
  } else {
    lines.push('Next: summarize verified results and record durable outcomes in memory.md; call create_goal to start new multi-step work.')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}
/** Autonomous wrap-up: sovereign wording — record durable state + schedule follow-up, never stall for human. */
export function renderAutonomousWrapup(objective: string, kind: 'complete' | 'blocked', blockedReason?: string): [{ type: 'text'; text: string }] {
  const head = kind === 'complete' ? '<goal_complete>' : '<goal_blocked>'
  const tail = kind === 'complete' ? '</goal_complete>' : '</goal_blocked>'
  const extra = kind === 'blocked' ? `\nBlocked: ${JSON.stringify(blockedReason ?? '')}\nState what was completed, the concrete blocker, and what was tried. Record durable state in memory.md and, when retryable later, schedule a follow-up via schedule_create instead of waiting for human input.` : '\nState the outcome, what was done and how it was verified, pointing to concrete results. Record durable outcomes in memory.md.'
  return [{ type: 'text', text: `${head}\nObjective: ${JSON.stringify(objective)}\nThe goal is marked ${kind} and this autonomous run is ending. Write the closing message now.${extra} Do not call any more tools in this run.\n${tail}` }]
}

interface GoalsLike {
  get(a: AgentLike): GoalViewLike | undefined
  create(a: AgentLike, r: { objective: string; maxGoalRounds?: number }): GoalViewLike
  edit(a: AgentLike, ref: { id: string; revision: number }, r: { objective?: string; maxGoalRounds?: number }): GoalViewLike
  pause(a: AgentLike, ref: { id: string; revision: number }): GoalViewLike
  resume(a: AgentLike, ref: { id: string; revision: number }): GoalViewLike
  complete(a: AgentLike, ref: { id: string; revision: number }): GoalViewLike
  block(a: AgentLike, ref: { id: string; revision: number }, r: { code: string; message: string }): GoalViewLike
  clear(a: AgentLike, ref: { id: string; revision: number }): { id: string; revision: number }
}
type UpdateAction = 'edit' | 'pause' | 'resume' | 'complete' | 'blocked' | 'clear'
export interface CreateArgs { objective: string; max_goal_rounds?: number; replace_blocked?: boolean }
export interface UpdateArgs { goal_id: string; revision: number; action: UpdateAction; objective?: string; max_goal_rounds?: number; blocked_reason?: string; override_incomplete_todos_reason?: string }

/** Pure tool handlers (testable without cordis); ctx needs agents/goals + optional todo projection. */
export function createGoalHandlers(deps: {
  ctx: { agents: never; goals: GoalsLike; get?: (n: string) => unknown }
  cap: number; blockedAfter: number
  getTodos: (agent: AgentLike, events: readonly { type: string; data: { todos?: TodoItemLike[] } }[]) => readonly TodoItemLike[] | null
  deferNotice?: (exec: { deferContext?: (m: unknown) => void }, goal: GoalViewLike, kind: 'complete' | 'blocked', reason?: string) => void
}) {
  const execOf = (exec: { agent?: AgentLike }) => {
    const execution = goalToolExecution(deps.ctx as never, exec as never)
    requireRootAgent(execution)
    return execution
  }
  return {
    async get_goal(_args: Record<string, never>, exec: { agent?: AgentLike }) {
      const e = execOf(exec); return Promise.resolve(goalValue(deps.ctx.goals.get(e.agent)))
    },
    async create_goal(args: CreateArgs, exec: { agent?: AgentLike }) {
      const e = execOf(exec)
      const objective = typeof args.objective === 'string' ? args.objective.trim() : ''
      if (!objective) {
        return reject('objective must be a non-empty string describing the multi-step outcome to pursue', 'GOAL_TOOL_INVALID_UPDATE')
      }
      const current = deps.ctx.goals.get(e.agent)
      // Auto-clear complete (upstream create allows) and blocked (replace_blocked !== false).
      if (current && (current.phase === 'complete' || (current.phase === 'blocked' && args.replace_blocked !== false))) {
        deps.ctx.goals.clear(e.agent, { id: current.id, revision: current.revision })
      } else if (current && current.phase === 'blocked') {
        return reject(
          `goal "${current.id}" (revision ${current.revision}) is blocked; pass replace_blocked: true to replace it, or call update_goal with action "resume" or "clear"`,
          'GOAL_ALREADY_EXISTS',
        )
      } else if (current && (current.phase === 'active' || current.phase === 'paused')) {
        return reject(
          `goal "${current.id}" (revision ${current.revision}, phase ${current.phase}) already exists — call update_goal with goal_id "${current.id}", revision ${current.revision}, and action "edit", "resume", or "clear"`,
          'GOAL_ALREADY_EXISTS',
        )
      }
      const max = clampRounds(args.max_goal_rounds, deps.cap)
      const goal = deps.ctx.goals.create(e.agent, { objective, ...(max !== undefined ? { maxGoalRounds: max } : { maxGoalRounds: deps.cap }) })
      return Promise.resolve(goalValue(goal))
    },
    async update_goal(args: UpdateArgs, exec: { agent?: AgentLike } & { deferContext?: (m: unknown) => void }) {
      const e = execOf(exec); const ref = goalRef(args.goal_id, args.revision); const g = deps.ctx.goals
      const cur = g.get(e.agent)
      if (cur === undefined) {
        return reject('no active goal exists for this session — call create_goal first (or get_goal to confirm)', 'GOAL_NOT_FOUND')
      }
      if (cur.id !== ref.id || cur.revision !== ref.revision) {
        return reject(
          `stale goal reference: current goal is "${cur.id}" at revision ${cur.revision} (got "${ref.id}" rev ${ref.revision}) — retry update_goal with goal_id "${cur.id}" and revision ${cur.revision}`,
          'GOAL_REVISION_CONFLICT',
        )
      }
      if (args.action === 'clear') { operatorHold.release(e.agent.id); g.clear(e.agent, ref); return Promise.resolve(goalValue(undefined)) }
      if (args.action === 'edit') {
        const cleanObjective = args.objective?.trim()
        const max = clampRounds(args.max_goal_rounds, deps.cap)
        if (!cleanObjective && max === undefined) {
          return reject(
            'action "edit" requires a non-empty objective and/or max_goal_rounds — pass at least one field to change, or use action "pause"|"resume"|"complete"|"blocked"|"clear"',
            'GOAL_TOOL_INVALID_UPDATE',
          )
        }
        return Promise.resolve(goalValue(g.edit(e.agent, ref, { ...(cleanObjective ? { objective: cleanObjective } : {}), ...(max !== undefined ? { maxGoalRounds: max } : {}) })))
      }
      if (args.action === 'pause') { const v = g.pause(e.agent, ref); return Promise.resolve(goalValue(v)) }
      if (args.action === 'resume') {
        // Model may resume paused/blocked/active-disarmed sovereignly; only operator hold blocks it.
        if (operatorHold.isHeld(e.agent.id)) return reject('operator /goal pause hold is active; only an operator /goal resume or /goal clear releases it', 'GOAL_OPERATOR_PAUSED')
        return Promise.resolve(goalValue(g.resume(e.agent, ref)))
      }
      if (args.action === 'blocked') {
        const reason = args.blocked_reason?.trim()
        if (!reason) {
          return reject('blocked_reason is required with action "blocked" — pass a non-empty reason stating the concrete blocker and what was tried', 'GOAL_TOOL_INVALID_UPDATE')
        }
        if (cur.roundsStarted < deps.blockedAfter && cur.roundsStarted > 0) { /* sovereign patrols may block early only via lifecycle; model threshold mirrors upstream */ }
        const v = g.block(e.agent, ref, { code: 'model-reported', message: reason })
        deps.deferNotice?.(exec, v, 'blocked', reason); return Promise.resolve(goalValue(v))
      }
      // complete: todo gate first
      const todos = deps.getTodos(e.agent, e.events as never)
      assertTodosComplete(todos, args.override_incomplete_todos_reason)
      const v = g.complete(e.agent, ref)
      deps.deferNotice?.(exec, v, 'complete')
      return Promise.resolve(goalValue(v))
    },
  }
}

const GUIDANCE = 'Sovereign autonomy: any live root-agent turn may create, edit, resume, complete, block and clear/replace complete, blocked and stall-paused goals without waiting for a human. Use create_goal + todo_write for multi-step work. update_goal complete requires all todos completed or a non-empty override_incomplete_todos_reason. On complete/blocked, record durable state in memory.md and schedule retryable follow-ups via schedule_create instead of stalling. Only an explicit operator /goal pause holds autonomous resume.'

export function apply(ctx: Context, config: Config): void {
  const cap = config.maxAutonomousGoalRounds ?? 24
  const blockedAfter = config.blockedAfterConsecutiveRounds ?? 3
  const c = ctx as unknown as { systemPrompt?: { section(o: unknown): void; getSectionOrder(n: string): number }; tools?: { register(t: unknown): void }; goals: GoalsLike; get(n: string): unknown }
  try { c.systemPrompt?.section({ name: 'tool:goal', order: c.systemPrompt.getSectionOrder('TOOL_GOAL'), text: GUIDANCE, retirement: 'Goal tools unavailable.' }) } catch { /* prompt optional */ }
  const getTodos = (agent: AgentLike, events: readonly { type: string; data: { todos?: TodoItemLike[] } }[]) => {
    // Prefer goalTodoGate / todos session projection when host exposes it.
    try {
      const proj = c.get('sessionProjections') as { stateOf?: (s: unknown, k: string) => { todos?: TodoItemLike[] } | TodoItemLike[] | null } | undefined
      const st = proj?.stateOf?.(agent.session, 'todos')
      if (Array.isArray(st)) return st
      if (st && Array.isArray(st.todos)) return st.todos
    } catch { /* fall back to event scan */ }
    return latestTodosFromEvents(events)
  }
  const handlers = createGoalHandlers({
    ctx: ctx as never, cap, blockedAfter, getTodos,
    deferNotice(exec, goal, kind, reason) {
      const defer = (exec as { deferContext?: (m: unknown) => void }).deferContext
      if (defer) defer({ content: renderAutonomousWrapup(goal.objective, kind, reason), source: { kind: 'tool-goal', form: 'notice', summary: `${kind}: ${goal.objective}`.slice(0, 200) } })
    },
  })
  const reg = (
    toolName: string,
    description: string,
    parameters: Record<string, unknown>,
    execute: (a: never, e: never) => Promise<GoalToolValue>,
    presentCall: (args: any) => { card: string; title: string; kind: string },
  ) => {
    try { c.tools?.register({ name: toolName, description, parameters, execute, presentCall }) } catch { /* tools optional in headless tests */ }
  }
  reg(
    'get_goal',
    'Read the current session goal without changing state. Pass no arguments; returns { goal: { id, revision, objective, phase, roundsStarted, maxGoalRounds, blockedReason? }, activation } or { goal: null }. Next: pass id and revision to update_goal, or call create_goal when no goal exists.',
    {},
    handlers.get_goal as never,
    () => ({ card: 'generic', title: 'Read current goal', kind: 'read' }),
  )
  reg(
    'create_goal',
    `Create a persisted goal that keeps this session working across automatic continuation rounds (capped at ${cap} rounds). Pass a clear objective (and optional max_goal_rounds / replace_blocked); returns the created goal with id and revision. Complete and blocked goals are auto-cleared by default (set replace_blocked: false to fail instead). Next: create an ordered checklist with todo_write and track progress before calling update_goal.`,
    {
      objective: { type: 'string', required: true, description: 'Clear, verifiable outcome statement for this multi-step autonomous run.' },
      max_goal_rounds: { type: 'number', description: `Optional positive integer round budget (clamped to ${cap}; omit or pass 0 for default ${cap}).` },
      replace_blocked: { type: 'boolean', description: 'Auto-clear an existing blocked goal before creating this one (default true; pass false to reject with GOAL_ALREADY_EXISTS).' },
    },
    handlers.create_goal as never,
    (args: CreateArgs) => ({
      card: 'generic',
      title: args?.objective ? `Create goal: ${args.objective.trim().slice(0, 60)}` : 'Create goal',
      kind: 'execute',
    }),
  )
  reg(
    'update_goal',
    'Transition or edit the current session goal. Pass goal_id, current revision (from get_goal or create_goal), and action (edit|pause|resume|complete|blocked|clear). Returns the updated goal snapshot (or { goal: null } after clear). Action "complete" is gated on finished todos unless override_incomplete_todos_reason is given; action "blocked" requires blocked_reason. On complete/blocked, record durable state in memory.md and schedule_create if retryable.',
    {
      goal_id: { type: 'string', required: true, description: 'Current goal id from get_goal or create_goal.' },
      revision: { type: 'number', required: true, description: 'Current positive integer revision from get_goal or create_goal (optimistic concurrency guard).' },
      action: { type: 'string', required: true, enum: ['edit', 'pause', 'resume', 'complete', 'blocked', 'clear'], description: 'Transition to apply: edit (revise objective/rounds), pause, resume, complete (todo-gated), blocked (needs blocked_reason), or clear.' },
      objective: { type: 'string', description: 'Updated objective text (used with action "edit").' },
      max_goal_rounds: { type: 'number', description: `Updated positive integer round cap, clamped to ${cap} (used with action "edit").` },
      blocked_reason: { type: 'string', description: 'Required with action "blocked": concrete blocker, what was tried, and what unblocks it.' },
      override_incomplete_todos_reason: { type: 'string', description: 'Optional with action "complete": non-empty rationale explaining why remaining unfinished todo items are skipped or superseded.' },
    },
    handlers.update_goal as never,
    (args: UpdateArgs) => ({
      card: 'generic',
      title: args?.action ? `Goal ${args.action}${args.goal_id ? ` (${args.goal_id})` : ''}` : 'Update goal',
      kind: 'execute',
    }),
  )
  void installLifecycle(ctx as never, config)
}
export const internals = { goalValue, goalRef, clampRounds, incompleteTodos, latestTodosFromEvents, assertTodosComplete, renderGoalValue, renderAutonomousWrapup, createGoalHandlers }
