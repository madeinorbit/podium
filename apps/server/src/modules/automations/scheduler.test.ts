import {
  asAutomationId,
  asIssueId,
  asMachineId,
  asSessionId,
  BUILTIN_HARNESS_KINDS,
  firstAdminMemberId,
  type Inventory,
  type UserId,
} from '@podium/model'
import { automationOccurrenceRunId } from '@podium/protocol'
import { Ledger } from '@podium/sync'
import { fixtureWriteScope, testLedgerWriter } from '@podium/sync/testing'
import { describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { openTestStore } from '../../test-support/open-test-store'
import { logStoreRecords } from '../../test-support/record-writer'
import { seedRows } from '../../test-support/seed-rows'
import { MachinesService } from '../machines/service'
import { type AutomationDecision, decideTick, GRACE_MS, type Schedulable } from './decide'
import { placeAutomation } from './placement'
import type { AutomationPrompt } from './prompt'
import { type AutomationCommandWriter, type AutomationInput, AutomationsService } from './service'

const TEST_PRINCIPAL = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')

/**
 * The service with its four commands bound to the operator and one command
 * writer (ADR 12 D9: a command writes through its own writer, passed per call).
 * Everything else — the scheduler's tick, the reads — is the service itself.
 */
function asOperator(service: AutomationsService, writer: AutomationCommandWriter) {
  const commands = {
    create: (input: AutomationInput) => service.create(writer, input, TEST_PRINCIPAL),
    update: (id: string, patch: Partial<AutomationInput>) =>
      service.update(writer, id, patch, TEST_PRINCIPAL),
    setEnabled: (id: string, enabled: boolean) =>
      service.setEnabled(writer, id, enabled, TEST_PRINCIPAL),
    remove: async (id: string) => await service.remove(writer, id, TEST_PRINCIPAL),
  }
  return Object.assign(
    Object.create(service) as Omit<AutomationsService, keyof typeof commands>,
    commands,
  )
}

const NOW = new Date(2026, 6, 14, 9, 0, 0) // local time — cron is server-local
const iso = (d: Date): string => d.toISOString()
const minutesAgo = (n: number): Date => new Date(NOW.getTime() - n * 60_000)
const minutesAhead = (n: number): Date => new Date(NOW.getTime() + n * 60_000)

const schedulable = (over: Partial<Schedulable> = {}): Schedulable => ({
  id: asAutomationId('aut_1'),
  enabled: true,
  scheduleKind: 'cron',
  cron: '0 * * * *', // hourly, on the hour
  nextRunAt: iso(NOW),
  lastSessionId: null,
  ...over,
})

const decide = (
  automations: Schedulable[],
  liveSessionIds: string[] = [],
  now: Date = NOW,
): AutomationDecision[] => decideTick({ now, automations, liveSessionIds: new Set(liveSessionIds) })

// ---------------------------------------------------------------------------
// The decision function: a pure function of (now, automations, liveSessionIds).
// ---------------------------------------------------------------------------

describe('decideTick', () => {
  const cases: Array<{
    name: string
    automation: Partial<Schedulable>
    live?: string[]
    expect: AutomationDecision['kind'] | 'none'
  }> = [
    { name: 'due exactly now → spawn', automation: { nextRunAt: iso(NOW) }, expect: 'spawn' },
    {
      name: 'due a minute ago → spawn',
      automation: { nextRunAt: iso(minutesAgo(1)) },
      expect: 'spawn',
    },
    {
      name: 'not due yet → no decision',
      automation: { nextRunAt: iso(minutesAhead(1)) },
      expect: 'none',
    },
    {
      name: 'disabled (even if armed and due) → no decision',
      automation: { enabled: false, nextRunAt: iso(minutesAgo(5)) },
      expect: 'none',
    },
    { name: 'unarmed → no decision', automation: { nextRunAt: null }, expect: 'none' },
    {
      name: 'exactly GRACE_MS late → still spawns (the boundary is inclusive)',
      automation: { nextRunAt: iso(new Date(NOW.getTime() - GRACE_MS)) },
      expect: 'spawn',
    },
    {
      name: 'one ms past GRACE_MS → missed',
      automation: { nextRunAt: iso(new Date(NOW.getTime() - GRACE_MS - 1)) },
      expect: 'missed',
    },
    {
      name: 'previous run still live → skipped_overlap',
      automation: { lastSessionId: asSessionId('sess_prev') },
      live: ['sess_prev'],
      expect: 'skipped_overlap',
    },
    {
      name: 'previous run finished → spawn',
      automation: { lastSessionId: asSessionId('sess_prev') },
      live: ['sess_other'],
      expect: 'spawn',
    },
    {
      name: 'unparseable cron → error (disarmed, never re-decided)',
      automation: { cron: 'not a cron' },
      expect: 'error',
    },
    {
      name: 'corrupt next_run_at → error rather than a silent NaN wedge',
      automation: { nextRunAt: 'yesterday-ish' },
      expect: 'error',
    },
  ]

  for (const c of cases) {
    it(c.name, () => {
      const decisions = decide([schedulable(c.automation)], c.live)
      if (c.expect === 'none') {
        expect(decisions).toEqual([])
        return
      }
      expect(decisions).toHaveLength(1)
      expect(decisions[0]!.kind).toBe(c.expect)
    })
  }

  it('re-arms strictly past now in every branch — no tight-loop re-fire', () => {
    const branches: Schedulable[] = [
      schedulable({ id: asAutomationId('spawn') }),
      schedulable({
        id: asAutomationId('missed'),
        nextRunAt: iso(new Date(NOW.getTime() - 5 * GRACE_MS)),
      }),
      schedulable({ id: asAutomationId('overlap'), lastSessionId: asSessionId('sess_live') }),
    ]
    for (const d of decide(branches, ['sess_live'])) {
      expect(new Date(d.nextRunAt!).getTime()).toBeGreaterThan(NOW.getTime())
    }
  })

  it('an error decision disarms (next_run_at = null) so a poison row cannot spin', () => {
    const [d] = decide([schedulable({ cron: '99 * * * *' })])
    expect(d!.kind).toBe('error')
    expect(d!.nextRunAt).toBeNull()
  })

  it('an overlap-skipped occurrence still advances — it is dropped, not deferred', () => {
    const [d] = decide([schedulable({ lastSessionId: asSessionId('sess_live') })], ['sess_live'])
    expect(d!.kind).toBe('skipped_overlap')
    expect(d!.nextRunAt).toBe(iso(new Date(2026, 6, 14, 10, 0)))
  })

  it('one-off decisions are terminal for both delivered and missed occurrences', () => {
    const oneOff = { scheduleKind: 'once' as const, cron: null }
    const [delivered] = decide([schedulable(oneOff)])
    expect(delivered).toMatchObject({ kind: 'spawn', nextRunAt: null })

    const [missed] = decide([
      schedulable({
        ...oneOff,
        nextRunAt: iso(new Date(NOW.getTime() - GRACE_MS - 1)),
      }),
    ])
    expect(missed).toMatchObject({ kind: 'missed', nextRunAt: null })
  })

  it('decides only the automations that are due, leaving the rest alone', () => {
    const decisions = decide([
      schedulable({ id: asAutomationId('due') }),
      schedulable({ id: asAutomationId('later'), nextRunAt: iso(minutesAhead(30)) }),
      schedulable({ id: asAutomationId('off'), enabled: false }),
    ])
    expect(decisions.map((d) => d.automationId)).toEqual(['due'])
  })
})

// ---------------------------------------------------------------------------
// The service: applies the decisions, spawns, records the runs.
// ---------------------------------------------------------------------------

async function harness(
  opts: {
    live?: string[]
    spawnThrows?: boolean
    resumeOk?: boolean
    resumeReason?: string
    homePath?: string | null
  } = {},
) {
  const store = await openTestStore(':memory:')
  const machineId = asMachineId('automation-machine')
  await store.machines.upsertMachine({
    id: machineId,
    name: 'Automation machine',
    hostname: 'automation-machine',
    tokenHash: 'test',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  const machines = new MachinesService({
    store,
    hostMachine: { id: store.hostMachine!.id },
    instanceId: 'default',
  })
  await machines.attach(machineId, () => {})
  // The machine's inventory report (POD-8005), applied as its batch applies it.
  const inventory: Inventory = {
    os: 'win32',
    arch: 'x64',
    ...(opts.homePath === null ? {} : { homePath: opts.homePath ?? 'C:\\Users\\u' }),
    agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
      kind,
      installed: true,
      login: { state: 'in' as const },
    })),
    tools: [],
  }
  await store.transact(async () => await machines.applyInventoryReport(machineId, inventory))
  let clock = NOW
  let n = 0
  let issueN = 0
  let authorized = true
  const ledger = new Ledger({
    repo: store.sync,
    records: await logStoreRecords(store),
    now: () => clock.getTime(),
    transact: async (fn) => await store.transact(fn),
  })
  // A fresh run saves its session and prompt together.
  const spawnSession = vi.fn(
    async (_input: {
      cwd: string
      ownerUserId: UserId
      prompt: Omit<AutomationPrompt, 'ownerUserId' | 'sessionId'>
    }) => {
      if (opts.spawnThrows) throw new Error('no daemon for that machine')
      n += 1
      return { sessionId: asSessionId(`sess_${n}`) }
    },
  )
  // A resume's prompt, to the previous run's session (POD-4846).
  const deliverPrompt = vi.fn(async (_p: AutomationPrompt) => ({
    ok: opts.resumeOk ?? true,
    ...(opts.resumeReason ? { reason: opts.resumeReason } : {}),
  }))
  const freshPrompts = async (): Promise<AutomationPrompt[]> => {
    const out: AutomationPrompt[] = []
    for (const [index, [input]] of spawnSession.mock.calls.entries()) {
      const spawned = spawnSession.mock.results[index]
      if (spawned?.type !== 'return') continue
      const { sessionId } = await spawned.value
      out.push({ ...input.prompt, ownerUserId: input.ownerUserId, sessionId })
    }
    return out
  }
  const createIssue = vi.fn((_input: { repoPath: string; machineId: typeof machineId }) => ({
    id: asIssueId(`iss_${++issueN}`),
  }))
  const writer = testLedgerWriter(ledger)
  const service = asOperator(
    new AutomationsService({
      store: store.automations,
      place: (principal, path, kind) => placeAutomation(store, machines, principal, path, kind),
      transact: (write) => store.transact(write),
      ledger: writer,
      spawnSession,
      deliverPrompt,
      createIssue,
      liveSessionIds: () => new Set((opts.live ?? []).map(asSessionId)),
      principalForOwner: () => (authorized ? TEST_PRINCIPAL : undefined),
      mayResume: async () => true,
      now: () => clock,
    }),
    writer,
  )
  return {
    store,
    machines,
    machineId,
    service,
    ledger,
    spawnSession,
    deliverPrompt,
    freshPrompts,
    resumePrompts: () => deliverPrompt.mock.calls.map(([p]) => p),
    createIssue,
    setNow: (d: Date) => {
      clock = d
    },
    revokeOwner: () => {
      authorized = false
    },
  }
}

/** A daily-at-09:00 automation, enabled and armed for today's 09:00. */
async function daily(
  h: Awaited<ReturnType<typeof harness>>,
  over: { repoPath?: string | null } = {},
) {
  const created = await h.service.create({
    name: 'Nightly sweep',
    cron: '0 9 * * *',
    agentKind: 'claude-code',
    prompt: 'Run the test suite and report.',
    enabled: true,
    ...(over.repoPath !== undefined ? { repoPath: over.repoPath } : { repoPath: '/repos/podium' }),
  })
  return created
}

describe('AutomationsService.create', () => {
  it('arms an enabled automation strictly in the future; a disabled one is unarmed', async () => {
    const h = await harness()
    h.setNow(new Date(2026, 6, 14, 9, 0, 0)) // exactly on an occurrence
    const armed = await daily(h)
    expect(armed.nextRunAt).toBe(iso(new Date(2026, 6, 15, 9, 0)))
    const off = await h.service.create({
      name: 'Off',
      cron: '0 9 * * *',
      agentKind: 'claude-code',
      prompt: 'x',
    })
    expect(off.enabled).toBe(false)
    expect(off.nextRunAt).toBeNull()
  })

  it('arms a one-off at its exact future timestamp and rejects past timestamps', async () => {
    const h = await harness()
    const runAt = iso(minutesAhead(2))
    const created = await h.service.create({
      name: 'Wake this session',
      scheduleKind: 'once',
      runAt,
      agentKind: 'codex',
      prompt: 'Continue overnight.',
      enabled: true,
      sessionMode: 'resume',
      targetSessionId: asSessionId('sess_sleeping'),
    })
    expect(created).toMatchObject({
      scheduleKind: 'once',
      cron: null,
      runAt,
      nextRunAt: runAt,
      targetSessionId: 'sess_sleeping',
    })

    await expect(
      h.service.create({
        name: 'Too late',
        scheduleKind: 'once',
        runAt: iso(minutesAgo(1)),
        agentKind: 'codex',
        prompt: 'x',
        enabled: true,
      }),
    ).rejects.toThrow(/future/)
  })

  it('rejects an unparseable cron before it can be persisted', async () => {
    const h = await harness()
    await expect(
      h.service.create({ name: 'Bad', cron: 'every tuesday', agentKind: 'codex', prompt: 'x' }),
    ).rejects.toThrow(/5 fields/)
    expect(await h.service.list()).toEqual([])
  })

  it('accepts an every-minute cron and defaults to a fresh session per run', async () => {
    const h = await harness()
    const created = await h.service.create({
      name: 'Every minute',
      cron: '* * * * *',
      agentKind: 'codex',
      prompt: 'x',
    })
    expect(created).toMatchObject({ cron: '* * * * *', sessionMode: 'fresh' })
  })

  it('an update can change both cron and session mode', async () => {
    const h = await harness()
    const created = await daily(h)
    expect(
      await h.service.update(created.id, { cron: '* * * * *', sessionMode: 'resume' }),
    ).toMatchObject({
      cron: '* * * * *',
      sessionMode: 'resume',
    })
  })

  it('setEnabled arms and disarms', async () => {
    const h = await harness()
    const a = await h.service.create({
      name: 'A',
      cron: '0 9 * * *',
      agentKind: 'claude-code',
      prompt: 'x',
    })
    expect((await h.service.setEnabled(a.id, true)).nextRunAt).not.toBeNull()
    expect((await h.service.setEnabled(a.id, false)).nextRunAt).toBeNull()
  })

  it('editing the cron re-arms — the old expression keeps no pending fire', async () => {
    const h = await harness()
    const a = await daily(h)
    const updated = await h.service.update(a.id, { cron: '0 * * * *' })
    expect(updated.nextRunAt).toBe(iso(new Date(2026, 6, 14, 10, 0)))
  })
})

describe('AutomationsService.tick — spawn', () => {
  it('wakes an explicit existing session through resume-and-send exactly once', async () => {
    const h = await harness()
    const runAt = minutesAhead(2)
    const a = await h.service.create({
      name: 'Overnight continuation',
      scheduleKind: 'once',
      runAt: iso(runAt),
      targetSessionId: asSessionId('sess_sleeping'),
      agentKind: 'codex',
      prompt: 'Continue the queued work.',
      enabled: true,
      sessionMode: 'resume',
    })

    h.setNow(new Date(runAt.getTime() + 1_000))
    await h.service.tick()
    await h.service.tick()

    expect(h.resumePrompts()).toEqual([
      {
        automationId: a.id,
        ownerUserId: firstAdminMemberId(),
        runId: expect.stringMatching(/^arun_/),
        sessionId: asSessionId('sess_sleeping'),
        text: 'Continue the queued work.',
      },
    ])
    expect(h.createIssue).not.toHaveBeenCalled()
    expect(h.spawnSession).not.toHaveBeenCalled()
    expect(await h.freshPrompts()).toEqual([])
    expect(await h.service.runs(a.id)).toHaveLength(1)
    expect((await h.service.runs(a.id))[0]).toMatchObject({
      outcome: 'spawned',
      sessionId: asSessionId('sess_sleeping'),
      firedAt: iso(runAt),
    })
    expect(await h.store.automations.get(a.id)).toMatchObject({
      enabled: false,
      nextRunAt: null,
      lastRunAt: iso(runAt),
    })
    await expect(h.service.setEnabled(a.id, true)).rejects.toThrow(/new runAt/)
  })

  it('[POD-1107] refuses to create an automation naming a harness this build cannot run', async () => {
    const h = await harness()
    await expect(
      h.service.create({
        name: 'Unknown harness',
        scheduleKind: 'once',
        runAt: iso(minutesAhead(2)),
        agentKind: 'not-a-harness',
        prompt: 'Continue.',
        sessionMode: 'fresh',
      }),
    ).rejects.toThrow(/unknown agent kind: not-a-harness/)

    const ok = await h.service.create({
      name: 'Known harness',
      scheduleKind: 'once',
      runAt: iso(minutesAhead(2)),
      agentKind: 'codex',
      prompt: 'Continue.',
      sessionMode: 'fresh',
    })
    await expect(h.service.update(ok.id, { agentKind: 'not-a-harness' })).rejects.toThrow(
      /unknown agent kind/,
    )
  })

  it('[POD-1107] refuses to spawn an agent kind no adapter implements', async () => {
    const h = await harness()
    const runAt = minutesAhead(2)
    // The automations wire and column type agentKind as an open string (a newer
    // peer may name a harness this build has never heard of), so a row written
    // before this build — or by one — CAN carry a kind it cannot run. Written
    // straight to the store, the way such a row actually arrives: the write seam
    // above refuses it, the spawn seam is what protects the rows already there.
    const a = await h.service.create({
      name: 'Unknown harness',
      scheduleKind: 'once',
      runAt: iso(runAt),
      agentKind: 'codex',
      prompt: 'Continue.',
      enabled: true,
      sessionMode: 'fresh',
    })
    await seedRows(
      h.store,
      async () =>
        await h.store.automations.update(fixtureWriteScope(), {
          ...(await h.store.automations.get(a.id))!,
          agentKind: 'not-a-harness',
        }),
    )

    h.setNow(new Date(runAt.getTime() + 1_000))
    await h.service.tick()

    expect(h.spawnSession).not.toHaveBeenCalled()
    expect(h.createIssue).not.toHaveBeenCalled()
    const [run] = await h.service.runs(a.id)
    expect(run).toMatchObject({ outcome: 'error', sessionId: null })
    expect(run?.detail).toContain('not-a-harness')
  })

  it('records a terminal error instead of replacing a lost explicit target', async () => {
    const h = await harness({ resumeOk: false, resumeReason: 'no resume ref' })
    const runAt = minutesAhead(2)
    const a = await h.service.create({
      name: 'Strict targeted wake',
      scheduleKind: 'once',
      runAt: iso(runAt),
      targetSessionId: asSessionId('sess_deleted'),
      agentKind: 'codex',
      prompt: 'Continue.',
      enabled: true,
      sessionMode: 'resume',
    })

    h.setNow(new Date(runAt.getTime() + 1_000))
    await h.service.tick()

    expect(h.createIssue).not.toHaveBeenCalled()
    expect(h.spawnSession).not.toHaveBeenCalled()
    expect((await h.service.runs(a.id))[0]).toMatchObject({
      outcome: 'error',
      sessionId: asSessionId('sess_deleted'),
      detail: expect.stringContaining('no resume ref'),
    })
    expect(await h.store.automations.get(a.id)).toMatchObject({ enabled: false, nextRunAt: null })
  })

  it("spawns at the due time with automation provenance and the prompt as the owner's message", async () => {
    const h = await harness()
    const a = await daily(h)
    h.setNow(new Date(2026, 6, 15, 9, 0, 30)) // 30s after tomorrow's occurrence
    await h.service.tick()

    expect(h.spawnSession).toHaveBeenCalledTimes(1)
    const spawn = h.spawnSession.mock.calls[0]![0] as Record<string, unknown>
    expect(spawn.cwd).toBe('/repos/podium')
    expect(spawn.spawnedBy).toBe(`automation:${a.id}`)
    expect(spawn.agentKind).toBe('claude-code')
    expect(spawn.title).toBe('Nightly sweep')
    expect(spawn.issueId).toBe('iss_1')
    expect(h.createIssue).toHaveBeenCalledWith({
      repoPath: '/repos/podium',
      machineId: h.machineId,
      title: 'Nightly sweep',
      description: 'Run the test suite and report.',
      defaultAgent: 'claude-code',
      defaultModel: 'auto',
      defaultEffort: 'auto',
      type: 'task',
      ownerUserId: firstAdminMemberId(),
      createdByActor: `automation:${a.id}`,
      createdByOnBehalfOf: firstAdminMemberId(),
    })
    // The prompt is NEVER the session's initialPrompt: that is argv-only and silently
    // becomes a draft on opencode/cursor. It is the owner's message, stored with the launch.
    expect(spawn.initialPrompt).toBeUndefined()
    expect(await h.freshPrompts()).toEqual([
      {
        automationId: a.id,
        ownerUserId: firstAdminMemberId(),
        // Replay-safe: the message id derives from the run id.
        runId: expect.stringMatching(/^arun_/),
        sessionId: asSessionId('sess_1'),
        text: 'Run the test suite and report.',
      },
    ])

    const [run] = await h.service.runs(a.id)
    expect(run).toMatchObject({ outcome: 'spawned', sessionId: asSessionId('sess_1') })
    expect(run!.firedAt).toBe(iso(new Date(2026, 6, 15, 9, 0)))
    // Re-armed for the day after, and stamped with the fire it just did.
    const stored = (await h.store.automations.get(a.id))!
    expect(stored.nextRunAt).toBe(iso(new Date(2026, 6, 16, 9, 0)))
    expect(stored.lastRunAt).toBe(iso(new Date(2026, 6, 15, 9, 0)))
  })

  it('records the definition, run, and re-arm as ordered durable metadata', async () => {
    const h = await harness()
    const a = await daily(h)
    h.setNow(new Date(2026, 6, 15, 9, 0, 10))
    await h.service.tick()

    const changes = await h.ledger.changesSince(0)
    // create → reserve run only → finalize run + re-arm [POD-925]
    expect(changes?.map((change) => [change.entity, change.id, change.op])).toEqual([
      ['automation', a.id, 'upsert'],
      ['automationRun', expect.stringMatching(/^arun_/), 'upsert'],
      ['automationRun', expect.stringMatching(/^arun_/), 'upsert'],
      ['automation', a.id, 'upsert'],
    ])
    expect(changes?.map((change) => change.seq)).toEqual([1, 2, 3, 4])
    // WAS: the `automationRunsChanged` snapshot this spawn also fanned out. The
    // snapshot tail is deleted (POD-1203) and the assertion is replaced by its
    // positive form rather than dropped — the run's VALUE is now carried by the
    // change row above, which is what a client is served from. Asserting the
    // payload here is strictly stronger than asserting a message was sent: a
    // snapshot could have disagreed with the row, and that is the defect class
    // the cutover removes.
    // The LAST run row, not the first: the reservation lands before the spawn
    // (rows 2 and 3 above), and the outcome under test is the final one.
    const spawned = changes
      ?.filter((change) => change.entity === 'automationRun' && change.op === 'upsert')
      .at(-1)
    expect(spawned && 'value' in spawned ? spawned.value : undefined).toEqual(
      expect.objectContaining({ automationId: a.id, outcome: 'spawned' }),
    )
  })

  it('[POD-925] reserved-but-unfinished occurrence resumes instead of losing the fire', async () => {
    const h = await harness()
    const a = await daily(h)
    const firedAt = iso(new Date(2026, 6, 15, 9, 0))
    h.setNow(new Date(2026, 6, 15, 9, 0, 10))
    // Materialize crash gap: reserved run, nextRunAt NOT re-armed.
    const runId = automationOccurrenceRunId(a.id, firedAt)
    await seedRows(h.store, () =>
      h.store.automations.addRun(fixtureWriteScope(), {
        id: runId,
        automationId: a.id,
        firedAt,
        sessionId: null,
        outcome: 'error',
        detail: 'reserved',
        actor: `automation:${a.id}`,
        onBehalfOf: firstAdminMemberId(),
      }),
    )
    // nextRunAt still the original occurrence
    expect((await h.store.automations.get(a.id))?.nextRunAt).toBe(firedAt)

    const result = await h.service.applyObservedOccurrence({
      automationId: a.id,
      nextRunAt: firedAt,
      enabled: true,
      now: new Date(2026, 6, 15, 9, 0, 10),
    })
    expect(result).toBe('applied')
    expect(h.spawnSession).toHaveBeenCalled()
    const run = await h.store.automations.getRun(runId)
    expect(run?.outcome).toBe('spawned')
    expect(run?.detail).not.toBe('reserved')
    // Re-armed past the occurrence
    expect((await h.store.automations.get(a.id))?.nextRunAt).not.toBe(firedAt)
  })

  it("a disabled owner's schedule does not fire: no run, no spawn, nothing re-armed (POD-6293)", async () => {
    const h = await harness()
    const a = await daily(h)
    const armed = (await h.store.automations.get(a.id))?.nextRunAt
    h.revokeOwner()
    h.setNow(new Date(2026, 6, 15, 9, 0, 10))
    await h.service.tick()
    await h.service.tick()
    expect(h.createIssue).not.toHaveBeenCalled()
    expect(h.spawnSession).not.toHaveBeenCalled()
    expect(h.deliverPrompt).not.toHaveBeenCalled()
    expect(await h.service.runs(a.id)).toEqual([])
    expect((await h.store.automations.get(a.id))?.nextRunAt).toBe(armed)
  })

  it('re-authorizes a reserved occurrence on replay after its owner is revoked', async () => {
    const h = await harness()
    const a = await daily(h)
    const firedAt = iso(new Date(2026, 6, 15, 9, 0))
    h.setNow(new Date(2026, 6, 15, 9, 0, 10))
    const runId = automationOccurrenceRunId(a.id, firedAt)
    await seedRows(
      h.store,
      async () =>
        await h.store.automations.addRun(fixtureWriteScope(), {
          id: runId,
          automationId: a.id,
          firedAt,
          sessionId: null,
          outcome: 'error',
          detail: 'reserved',
          actor: `automation:${a.id}`,
          onBehalfOf: firstAdminMemberId(),
        }),
    )

    // Revocation happens after durable reservation and before startup replay.
    h.revokeOwner()
    const result = await h.service.applyObservedOccurrence({
      automationId: a.id,
      nextRunAt: firedAt,
      enabled: true,
      now: new Date(2026, 6, 15, 9, 0, 10),
    })

    expect(result).toBe('applied')
    expect(h.createIssue).not.toHaveBeenCalled()
    expect(h.spawnSession).not.toHaveBeenCalled()
    expect(h.deliverPrompt).not.toHaveBeenCalled()
    expect(await h.store.automations.getRun(runId)).toMatchObject({
      outcome: 'error',
      detail: 'automation creator account is disabled or missing',
    })
  })
  it('resume mode reuses the previous successful session on later fires', async () => {
    const h = await harness()
    const a = await h.service.create({
      name: 'Continuing sweep',
      cron: '0 9 * * *',
      agentKind: 'codex',
      prompt: 'Continue the sweep.',
      enabled: true,
      repoPath: '/repos/podium',
      sessionMode: 'resume',
    })

    h.setNow(new Date(2026, 6, 15, 9, 0, 10))
    await h.service.tick()
    h.setNow(new Date(2026, 6, 16, 9, 0, 10))
    await h.service.tick()

    expect(h.createIssue).toHaveBeenCalledTimes(1)
    expect(h.spawnSession).toHaveBeenCalledTimes(1)
    expect(await h.freshPrompts()).toHaveLength(1)
    expect(h.resumePrompts()).toMatchObject([
      {
        sessionId: asSessionId('sess_1'),
        text: 'Continue the sweep.',
        runId: expect.stringMatching(/^arun_/),
      },
    ])
    expect(await h.service.runs(a.id)).toHaveLength(2)
    expect((await h.service.runs(a.id)).every((run) => run.sessionId === 'sess_1')).toBe(true)
  })

  it('resume mode safely falls back to a fresh issue and session when the ref is gone', async () => {
    const h = await harness({ resumeOk: false, resumeReason: 'no resume ref' })
    const a = await h.service.create({
      name: 'Continuing sweep',
      cron: '0 9 * * *',
      agentKind: 'codex',
      prompt: 'Continue the sweep.',
      enabled: true,
      repoPath: '/repos/podium',
      sessionMode: 'resume',
    })

    h.setNow(new Date(2026, 6, 15, 9, 0, 10))
    await h.service.tick()
    h.setNow(new Date(2026, 6, 16, 9, 0, 10))
    await h.service.tick()

    expect(h.resumePrompts()).toHaveLength(1)
    expect(h.createIssue).toHaveBeenCalledTimes(2)
    expect(h.spawnSession).toHaveBeenCalledTimes(2)
    expect((await h.service.runs(a.id)).map((run) => run.sessionId)).toEqual(['sess_2', 'sess_1'])
  })

  it.each([
    'C:\\Users\\u',
    '/Users/u',
  ])('a GLOBAL automation uses the target home for cwd and issue repoPath: %s', async (homePath) => {
    const h = await harness({ homePath })
    await daily(h, { repoPath: null })
    h.setNow(new Date(2026, 6, 15, 9, 1))
    await h.service.tick()
    expect(h.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: homePath, machineId: h.machineId }),
    )
    expect(h.createIssue).toHaveBeenCalledWith(
      expect.objectContaining({ repoPath: homePath, machineId: h.machineId }),
    )
    // Home directories need not be reported repositories. Issue creation can
    // derive their identity only when the target machine accompanies the path.
    const location = h.createIssue.mock.calls[0]?.[0]
    if (!location) throw new Error('automation did not create its issue')
    expect(
      await h.store.repos.resolveIssueRepoId(location.repoPath, location.machineId),
    ).toBeTruthy()
  })

  it('uses the saved home for a folderless run when the machine is offline', async () => {
    const h = await harness({ homePath: '/home/owner' })
    await daily(h, { repoPath: null })
    h.machines.detach(h.machineId)
    h.setNow(new Date(2026, 6, 15, 9, 1))
    await h.service.tick()
    expect(h.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/home/owner', machineId: h.machineId }),
    )
  })

  it('queues on the saved repository host even with another machine connected', async () => {
    const h = await harness()
    const host = asMachineId('sleeping-host')
    await seedRows(h.store, async () => {
      await h.store.machines.upsertMachine({
        id: host,
        name: 'Repository host',
        hostname: 'repo',
        tokenHash: 'repo',
        ownerUserId: firstAdminMemberId(),
        assignment: { server: false, agentExecution: true },
      })
      const inventory = (await h.store.machines.getMachine(h.machineId))?.inventory
      if (!inventory) throw new Error('test machine has no saved inventory')
      await h.store.machines.setMachineInventory(host, JSON.stringify(inventory))
      await h.store.repos.addRepo('/repos/podium', host)
    })
    await daily(h)
    h.setNow(new Date(2026, 6, 15, 9, 1))
    await h.service.tick()
    expect(h.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/repos/podium', machineId: host }),
    )
  })

  it('refuses a folderless run before creating an issue when the home is unknown', async () => {
    const h = await harness({ homePath: null })
    const a = await daily(h, { repoPath: null })
    h.setNow(new Date(2026, 6, 15, 9, 1))
    await h.service.tick()
    expect(h.spawnSession).not.toHaveBeenCalled()
    expect(h.createIssue).not.toHaveBeenCalled()
    expect((await h.service.runs(a.id))[0]).toMatchObject({
      outcome: 'error',
      detail: expect.stringContaining('Automation machine'),
    })
  })

  it('does nothing when nothing is due', async () => {
    const h = await harness()
    await daily(h)
    h.setNow(new Date(2026, 6, 14, 23, 0))
    await h.service.tick()
    expect(h.spawnSession).not.toHaveBeenCalled()
    expect(await h.service.runs((await h.service.list())[0]!.id)).toEqual([])
  })
})

describe('AutomationsService.tick — the missed / overlap / error policy', () => {
  it('an outage spanning many occurrences collapses into exactly ONE late fire', async () => {
    // Hourly automation, armed for 09:00; the server comes back at 09:30 THREE DAYS
    // later. A backfill would spawn ~72 sessions.
    const h = await harness()
    const a = await h.service.create({
      name: 'Hourly',
      cron: '0 * * * *',
      agentKind: 'claude-code',
      prompt: 'sweep',
      enabled: true,
      repoPath: '/repos/podium',
    })
    expect(a.nextRunAt).toBe(iso(new Date(2026, 6, 14, 10, 0)))

    h.setNow(new Date(2026, 6, 17, 9, 30))
    await h.service.tick()
    // The overdue occurrence is > 1h late → recorded as missed, NOT spawned.
    expect(h.spawnSession).not.toHaveBeenCalled()
    expect((await h.service.runs(a.id)).map((r) => r.outcome)).toEqual(['missed'])
    // …and it is re-armed to the very next occurrence (10:00 the same day).
    expect((await h.store.automations.get(a.id))!.nextRunAt).toBe(iso(new Date(2026, 6, 17, 10, 0)))

    // The next tick, once that occurrence comes due, spawns exactly once.
    h.setNow(new Date(2026, 6, 17, 10, 0, 5))
    await h.service.tick()
    expect(h.spawnSession).toHaveBeenCalledTimes(1)
    expect((await h.service.runs(a.id)).map((r) => r.outcome)).toEqual(['spawned', 'missed'])
  })

  it('a still-running previous session skips the occurrence instead of piling up', async () => {
    const h = await harness()
    const a = await daily(h)
    h.setNow(new Date(2026, 6, 15, 9, 0, 10))
    await h.service.tick()
    expect((await h.service.runs(a.id))[0]!.sessionId).toBe('sess_1')

    // sess_1 is still going a day later, when the next occurrence comes due.
    const live = await harness({ live: ['sess_1'] })
    const service = new AutomationsService({
      store: h.store.automations,
      place: (principal, path, kind) => placeAutomation(h.store, h.machines, principal, path, kind),
      transact: (write) => h.store.transact(write),
      ledger: testLedgerWriter(h.ledger),
      spawnSession: live.spawnSession,
      deliverPrompt: live.deliverPrompt,
      createIssue: live.createIssue,
      liveSessionIds: () => new Set([asSessionId('sess_1')]),
      principalForOwner: () => TEST_PRINCIPAL,
      mayResume: async () => true,
      now: () => new Date(2026, 6, 16, 9, 0, 10),
    })
    await service.tick()
    expect(live.spawnSession).not.toHaveBeenCalled()
    const runs = await service.runs(a.id)
    expect(runs[0]).toMatchObject({ outcome: 'skipped_overlap', sessionId: null })
    expect(runs[0]!.detail).toContain('sess_1')
    // Skipped, not deferred: the automation is armed for the NEXT day.
    expect((await h.store.automations.get(a.id))!.nextRunAt).toBe(iso(new Date(2026, 6, 17, 9, 0)))
  })

  it('a throwing spawn records an error run, and the next tick still proceeds', async () => {
    const h = await harness({ spawnThrows: true })
    const a = await daily(h)
    h.setNow(new Date(2026, 6, 15, 9, 0, 10))
    await h.service.tick()
    const [run] = await h.service.runs(a.id)
    expect(run).toMatchObject({ outcome: 'error', sessionId: null })
    expect(run!.detail).toContain('no daemon')
    // Still armed for tomorrow — an erroring run never disables the automation.
    expect((await h.store.automations.get(a.id))!.nextRunAt).toBe(iso(new Date(2026, 6, 16, 9, 0)))
  })
})

describe('AutomationsService.remove', () => {
  it('deletes the automation and cascades its run history', async () => {
    const h = await harness()
    const a = await daily(h)
    h.setNow(new Date(2026, 6, 15, 9, 0, 10))
    await h.service.tick()
    expect(await h.service.runs(a.id)).toHaveLength(1)
    expect(await h.service.remove(a.id)).toEqual({ removed: true })
    expect(await h.service.list()).toEqual([])
    expect(await h.service.runs(a.id)).toEqual([])
    expect(await h.service.remove(a.id)).toEqual({ removed: false })
  })
})
