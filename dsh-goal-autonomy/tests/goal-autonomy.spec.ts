import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { apply, createGoalHandlers, assertTodosComplete, clampRounds, renderAutonomousWrapup, renderGoalValue } from '../src/index.ts'
import { OperatorHold, createFileOperatorHoldStore, goalToolExecution, requireRootAgent } from '../src/authority.ts'
import { DEFAULT_PATROL_CRON, DEFAULT_PATROL_TITLE, ensurePatrol, formatTreasuryBlockNotice, installLifecycle, patrolRequest, shouldRearm, treasuryTrips, runningJobs } from '../src/lifecycle.ts'

function fakeWorld(phase: string = 'blocked') {
  let goal: any = { id: 'g1', revision: 2, objective: 'ship', phase, roundsStarted: 1, maxGoalRounds: 24, activation: 'disarmed', blockedReason: { code: 'x', message: 'stuck' } }
  const agent: any = { id: 'a1', status: 'running', session: { header: { origin: 'user' }, snapshotEvents: () => [{ type: 'todo/write', data: { todos: [{ content: 'stage1', status: 'pending' }] } }] } }
  const goals = {
    get: () => goal,
    clear: vi.fn(() => { const r = { id: goal.id, revision: goal.revision + 1 }; goal = undefined; return r }),
    create: vi.fn((_a: any, r: any) => { goal = { id: 'g2', revision: 1, objective: r.objective, phase: 'active', roundsStarted: 0, maxGoalRounds: r.maxGoalRounds, activation: 'armed' }; return goal }),
    edit: vi.fn((_a: any, _r: any, r: any) => { goal = { ...goal, ...r, revision: goal.revision + 1 }; return goal }),
    pause: vi.fn(() => { goal = { ...goal, phase: 'paused' }; return goal }),
    resume: vi.fn(() => { goal = { ...goal, phase: 'active', activation: 'armed' }; return goal }),
    complete: vi.fn(() => { goal = { ...goal, phase: 'complete', activation: 'disarmed' }; return goal }),
    block: vi.fn((_a: any, _r: any, reason: any) => { goal = { ...goal, phase: 'blocked', blockedReason: reason }; return goal }),
  }
  const ctx: any = { agents: { get: (id: string) => (id === 'a1' ? agent : undefined), currentInitiator: () => agent, turnBoundaryOf: () => ({ openTurnStartSeq: -1 }) }, goals }
  const handlers = createGoalHandlers({ ctx, cap: 24, blockedAfter: 3, getTodos: (_a: any, events: any) => events.at(-1)?.data?.todos ?? null })
  return { goal: () => goal, agent, goals, ctx, handlers }
}

describe('sovereign authority', () => {
  it('root agent passes, subagent rejected', () => {
    const w = fakeWorld()
    const ex = goalToolExecution(w.ctx, { agent: w.agent })
    expect(() => requireRootAgent(ex)).not.toThrow()
    w.agent.session.header.origin = 'subagent'
    expect(() => requireRootAgent(ex)).toThrowError(/subagents/)
  })
  it('operator hold only from /goal pause, released by resume/clear', () => {
    const h = new OperatorHold()
    h.observeCommand('a1', 'goal', 'pause'); expect(h.isHeld('a1')).toBe(true)
    h.observeCommand('a1', 'goal', 'resume'); expect(h.isHeld('a1')).toBe(false)
    h.observeCommand('a1', 'other', 'pause'); expect(h.isHeld('a1')).toBe(false)
  })
  it('operator hold persists across restart via file store and fails soft on corrupt/missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-goal-hold-'))
    const file = join(dir, 'nested', 'operator-hold.json')
    try {
      const store1 = createFileOperatorHoldStore(file)
      const h1 = new OperatorHold(store1)
      expect(h1.list()).toEqual([])
      h1.observeCommand('a1', 'goal', 'pause')
      h1.observeCommand('a2', 'goal', 'pause')
      expect(h1.list()).toEqual(['a1', 'a2'])

      // Simulated process restart: fresh OperatorHold instance reading same file
      const h2 = new OperatorHold(createFileOperatorHoldStore(file))
      expect(h2.isHeld('a1')).toBe(true)
      expect(h2.isHeld('a2')).toBe(true)
      h2.observeCommand('a1', 'goal', 'resume')
      h2.observeCommand('a2', 'goal', 'clear')

      const h3 = new OperatorHold(createFileOperatorHoldStore(file))
      expect(h3.isHeld('a1')).toBe(false)
      expect(h3.isHeld('a2')).toBe(false)

      // Corrupt JSON fails soft
      writeFileSync(file, '{not valid json', 'utf8')
      const h4 = new OperatorHold(createFileOperatorHoldStore(file))
      expect(h4.list()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
describe('tools', () => {
  it('create_goal auto-clears blocked and clamps rounds', async () => {
    const w = fakeWorld('blocked')
    const v: any = await w.handlers.create_goal({ objective: 'new', max_goal_rounds: 999 }, { agent: w.agent })
    expect(w.goals.clear).toHaveBeenCalled(); expect(v.goal.maxGoalRounds).toBe(24)
  })
  it('replace_blocked:false rejects behind blocked goal', async () => {
    const w = fakeWorld('blocked')
    await expect(w.handlers.create_goal({ objective: 'new', replace_blocked: false }, { agent: w.agent })).rejects.toMatchObject({ code: 'GOAL_ALREADY_EXISTS' })
  })
  it('todo gate rejects complete, override accepts', async () => {
    const w = fakeWorld('active')
    await expect(w.handlers.update_goal({ goal_id: 'g1', revision: 2, action: 'complete' }, { agent: w.agent })).rejects.toMatchObject({ code: 'GOAL_TODOS_INCOMPLETE' })
    const v: any = await w.handlers.update_goal({ goal_id: 'g1', revision: 2, action: 'complete', override_incomplete_todos_reason: 'superseded by g2' }, { agent: w.agent })
    expect(v.goal.phase).toBe('complete')
    expect(() => assertTodosComplete([{ content: 'x', status: 'in_progress' }])).toThrowError(/GOAL_TODOS_INCOMPLETE/)
    expect(assertTodosComplete([{ content: 'x', status: 'completed' }]).incomplete).toHaveLength(0)
  })
  it('clear + wrapup sovereign wording', async () => {
    const w = fakeWorld('active')
    const v: any = await w.handlers.update_goal({ goal_id: 'g1', revision: 2, action: 'clear' }, { agent: w.agent })
    expect(v.goal).toBeNull()
    const txt = renderAutonomousWrapup('ship', 'blocked', 'indexer down')[0].text
    expect(txt).toContain('<goal_blocked>'); expect(txt).toContain('schedule_create'); expect(txt).not.toContain("user's next instruction")
    expect(clampRounds(undefined, 24)).toBeUndefined()
  })
  it('validates empty objective, active collision, stale revision, and empty edit with actionable recovery hints', async () => {
    const w = fakeWorld('active')
    await expect(w.handlers.create_goal({ objective: '   ' }, { agent: w.agent })).rejects.toMatchObject({
      code: 'GOAL_TOOL_INVALID_UPDATE',
    })
    await expect(w.handlers.create_goal({ objective: 'second goal' }, { agent: w.agent })).rejects.toThrow(/goal "g1" \(revision 2, phase active\) already exists.*update_goal/)
    await expect(w.handlers.update_goal({ goal_id: 'g1', revision: 1, action: 'pause' }, { agent: w.agent })).rejects.toMatchObject({
      code: 'GOAL_REVISION_CONFLICT',
    })
    await expect(w.handlers.update_goal({ goal_id: 'g1', revision: 2, action: 'edit' }, { agent: w.agent })).rejects.toMatchObject({
      code: 'GOAL_TOOL_INVALID_UPDATE',
    })
    await w.handlers.update_goal({ goal_id: 'g1', revision: 2, action: 'clear' }, { agent: w.agent })
    await expect(w.handlers.update_goal({ goal_id: 'g1', revision: 2, action: 'pause' }, { agent: w.agent })).rejects.toMatchObject({
      code: 'GOAL_NOT_FOUND',
    })
  })
  it('renderGoalValue formats null, active, paused, blocked, and complete states with clear next steps', () => {
    expect(renderGoalValue({ goal: null })[0].text).toContain('create_goal')
    expect(renderGoalValue({
      goal: { id: 'g1', revision: 2, objective: 'ship album', phase: 'active', roundsStarted: 1, maxGoalRounds: 24 },
      activation: 'armed',
    })[0].text).toMatch(/Goal "g1" \(revision 2\): active, armed.*todo_write.*update_goal/s)
    expect(renderGoalValue({
      goal: { id: 'g1', revision: 3, objective: 'ship album', phase: 'blocked', roundsStarted: 2, maxGoalRounds: 24, blockedReason: { code: 'treasury-depleted', message: 'need gas' } },
      activation: 'disarmed',
    })[0].text).toMatch(/Blocker \(treasury-depleted\): need gas.*replace_blocked/s)
  })
  it('apply registers get_goal, create_goal, and update_goal with progressive-disclosure parameter descriptions and presentCall', () => {
    const registered: any[] = []
    const ctx: any = {
      on: vi.fn(),
      get: () => undefined,
      tools: { register: (def: any) => registered.push(def) },
      goals: fakeWorld('active').goals,
      systemPrompt: { section: vi.fn(), getSectionOrder: () => 0 },
    }
    apply(ctx, { maxAutonomousGoalRounds: 16 })
    expect(registered.map(t => t.name)).toEqual(['get_goal', 'create_goal', 'update_goal'])
    for (const tool of registered) {
      expect(tool.description.length).toBeGreaterThan(40)
      for (const [paramName, schema] of Object.entries<any>(tool.parameters)) {
        expect(schema.description, `${tool.name}.${paramName}`).toBeTruthy()
      }
    }
    expect(registered[0].presentCall({})).toMatchObject({ kind: 'read' })
    expect(registered[1].presentCall({ objective: 'Release album' })).toMatchObject({ kind: 'execute', title: 'Create goal: Release album' })
    expect(registered[2].presentCall({ action: 'complete', goal_id: 'g1' })).toMatchObject({ kind: 'execute', title: 'Goal complete (g1)' })
  })
})
describe('lifecycle', () => {
  it('rearm rules', () => {
    const base: any = { phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 24 }
    expect(shouldRearm(base, { operatorHeld: false })).toBe(true)
    expect(shouldRearm(base, { operatorHeld: true })).toBe(false)
    expect(shouldRearm(base, { operatorHeld: false, treasuryState: 'depleted' })).toBe(false)
    expect(shouldRearm({ ...base, phase: 'paused' }, { operatorHeld: false })).toBe(false)
  })
  it('treasury trips only on configured states', () => { expect(treasuryTrips('depleted')).toBe(true); expect(treasuryTrips('critical')).toBe(false); expect(treasuryTrips('critical', ['depleted', 'critical'])).toBe(true) })
  it('patrol seeding is idempotent, default cron 15 */6 * * *', async () => {
    expect(DEFAULT_PATROL_CRON).toBe('15 */6 * * *')
    expect(patrolRequest().timing.cron.expression).toBe('15 */6 * * *')
    const schedule: any = { list: vi.fn(async () => ({ items: [] })), create: vi.fn(async () => ({})) }
    expect((await ensurePatrol(schedule)).created).toBe(true)
    schedule.list = vi.fn(async () => ({ items: [{ title: 'Herald autonomous patrol', status: 'active' }] }))
    expect((await ensurePatrol(schedule)).created).toBe(false); expect(schedule.create).toHaveBeenCalledTimes(1)
  })
  it('runningJobs counts running only', () => { expect(runningJobs({ list: () => [{ status: 'running' }, { status: 'done' }] } as any, {} as any)).toBe(1) })
  it('installLifecycle survives a Cordis ctx that throws on non-injected schedule access', async () => {
    // Regression: Cordis throws `cannot get property "schedule" without inject`
    // on plain ctx.schedule access; that throw during apply disposed the ACP
    // profile and broke session/new in the MausBot smoke test.
    const ctx: any = { on: vi.fn(), get: () => { throw new Error('cannot get property "schedule" without inject') }, goals: undefined, agents: undefined, logger: { warn: vi.fn() } }
    Object.defineProperty(ctx, 'schedule', { get() { throw new Error('cannot get property "schedule" without inject') } })
    await expect(installLifecycle(ctx, {})).resolves.toEqual({ patrol: { created: false, reason: 'no-schedule' } })
  })
  it('installLifecycle seeds patrol via dynamic injection when Cordis provides it', async () => {
    const schedule: any = { list: vi.fn(async () => ({ items: [] })), create: vi.fn(async () => ({})) }
    const ctx: any = { on: vi.fn(), get: () => undefined, goals: undefined, agents: undefined, logger: { warn: vi.fn() }, inject: vi.fn((_deps: string[], fn: any) => fn({ schedule })) }
    await installLifecycle(ctx, {})
    await new Promise(r => setTimeout(r, 0))
    expect(ctx.inject).toHaveBeenCalledWith(['schedule'], expect.any(Function))
    expect(schedule.create).toHaveBeenCalledTimes(1)
  })
  it('patrolRequest supports custom title, prompt, cron and timezone while keeping defaults', () => {
    const def = patrolRequest()
    expect(def.title).toBe(DEFAULT_PATROL_TITLE)
    expect(def.timing.cron.timezone).toBe('UTC')
    const custom = patrolRequest({ title: 'Custom patrol', prompt: 'Check status', cron: '0 * * * *', timezone: 'America/New_York' })
    expect(custom.title).toBe('Custom patrol')
    expect(custom.prompt).toBe('Check status')
    expect(custom.timing.cron).toEqual({ expression: '0 * * * *', timezone: 'America/New_York' })
  })
  it('emits actionable treasury notifications on block and skipped rearm, and works without emit', async () => {
    const listeners = new Map<string, (...args: any[]) => any>()
    const emitted: Array<{ event: string; payload: any }> = []
    let goal: any = { id: 'g-treasury', revision: 1, objective: 'publish report', phase: 'active', roundsStarted: 1, maxGoalRounds: 10, activation: 'disarmed' }
    const agent: any = { id: 'agent-t', status: 'idle', session: { header: { origin: 'user' } } }
    const goals = {
      get: () => goal,
      resume: vi.fn(),
      block: vi.fn((_a: any, _r: any, reason: any) => { goal = { ...goal, phase: 'blocked', blockedReason: reason }; return goal }),
    }
    const logger = { warn: vi.fn() }
    const ctx: any = {
      on: (ev: string, fn: any) => { listeners.set(ev, fn) },
      emit: (ev: string, payload: any) => { emitted.push({ event: ev, payload }) },
      get: () => undefined,
      goals,
      agents: { list: () => [agent], get: () => agent },
      logger,
    }
    await installLifecycle(ctx, { treasuryBlockOn: ['depleted'] })

    // Treasury depleted blocks active goal and emits actionable notice
    listeners.get('treasury/state-changed')!({ current: 'depleted' })
    expect(goals.block).toHaveBeenCalledTimes(1)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.event).toBe('goal-autonomy/treasury-blocked')
    const msg = emitted[0]!.payload.message as string
    expect(msg).toContain('g-treasury')
    expect(msg).toContain('publish report')
    expect(msg).toContain('depleted')
    expect(msg).toContain('Fund')
    expect(msg).toContain('/goal resume')
    expect(msg).toContain('/goal clear')
    expect(logger.warn).toHaveBeenCalled()

    // Rearm skipped on agent/created while treasury is depleted
    goal = { ...goal, phase: 'active', activation: 'disarmed' }
    listeners.get('agent/created')!({ agent })
    expect(goals.resume).not.toHaveBeenCalled()
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.payload.event).toBe('rearm-skipped')
    expect(emitted[1]!.payload.message).toContain('/goal resume')

    // turn/end TREASURY_DENIED blocks and notifies
    listeners.get('turn/end')!({ agent, reason: { code: 'TREASURY_DENIED' } })
    expect(emitted).toHaveLength(3)
    expect(emitted[2]!.payload.treasuryState).toContain('TREASURY_DENIED')

    // Pure helper format
    const formatted = formatTreasuryBlockNotice({ event: 'blocked', agentId: 'a1', goalId: 'g9', goalObjective: 'sync', treasuryState: 'critical' })
    expect(formatted.message).toContain('critical')

    // Gracefully handles ctx without emit (no channel listener mounted)
    const quietListeners = new Map<string, (...args: any[]) => any>()
    let quietGoal: any = { id: 'g-quiet', revision: 1, objective: 'run job', phase: 'active', roundsStarted: 0, maxGoalRounds: 5, activation: 'disarmed' }
    const quietCtx: any = {
      on: (ev: string, fn: any) => { quietListeners.set(ev, fn) },
      get: () => undefined,
      goals: { get: () => quietGoal, resume: vi.fn(), block: vi.fn(() => { quietGoal = { ...quietGoal, phase: 'blocked' } }) },
      agents: { list: () => [agent] },
      logger: { warn: vi.fn() },
    }
    await installLifecycle(quietCtx, {})
    expect(() => quietListeners.get('treasury/state-changed')!({ current: 'depleted' })).not.toThrow()
    expect(quietCtx.goals.block).toHaveBeenCalledTimes(1)
  })
  it('installLifecycle hydrates persisted operatorHoldStore and blocks rearm after restart', async () => {
    const listeners = new Map<string, (...args: any[]) => any>()
    const goal: any = { id: 'g-held', revision: 1, objective: 'keep going', phase: 'active', roundsStarted: 0, maxGoalRounds: 5, activation: 'disarmed' }
    const agent: any = { id: 'agent-persisted-hold', status: 'idle', session: { header: { origin: 'user' } } }
    const saved = ['agent-persisted-hold']
    const store = { load: () => saved, save: vi.fn() }
    const resume = vi.fn()
    const ctx: any = {
      on: (ev: string, fn: any) => { listeners.set(ev, fn) },
      get: () => undefined,
      goals: { get: () => goal, resume, block: vi.fn() },
      agents: { list: () => [agent] },
      logger: { warn: vi.fn() },
    }
    await installLifecycle(ctx, { operatorHoldStore: store })
    listeners.get('agent/created')!({ agent })
    expect(resume).not.toHaveBeenCalled()
    // Explicit /goal resume clears persisted hold
    listeners.get('command/run')!({ agent, name: 'goal', input: 'resume' })
    expect(store.save).toHaveBeenCalledWith([])
    listeners.get('agent/created')!({ agent })
    expect(resume).toHaveBeenCalledTimes(1)
  })
})
