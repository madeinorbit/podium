/**
 * THE MULTI-USER PROPERTIES the contracts declare (POD-728).
 *
 * POD-727's suites pin what mail DOES today; this file proves the properties the
 * contracts add: the human ceiling, the consistent-error rule, apply-time
 * re-authorization of a queued send, and the machine `use` boundary.
 *
 * Each suite states the instrument check it needs to be believed. A ceiling test
 * that only ever denies, or a placement test that only ever refuses, is a
 * refusal-only instrument: it looks identical whether the mechanism works or the
 * fixture is broken. So every denial here is paired with the SAME call
 * succeeding under a ceiling that allows it.
 */

import { MAIL_VIEW_REFUSED } from '@podium/commands/mail-pointer-nudge'
import { asIssueId, asMachineId, asSessionId, asUserId } from '@podium/model'
import type { TRPCError } from '@trpc/server'
import { describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import type { Capability } from '../../issue-authz'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import {
  currentReadScope,
  inExplicitReadScope,
  readScopeSlot,
} from '../../store/executor/read-scope'
import { OPERATOR } from '../../test-support/capabilities'
import { messageTestWriter } from '../../test-support/message-writer'
import { mailHarness } from './characterization-support'
import { applyAuthFromCeiling } from './handlers/context'
import { INLINE_BODY_MAX } from './render'

/** A ceiling that hides exactly the named issue ids from the delegating human. */
const ceilingHiding = (hidden: () => string[]) => ({
  canSee: async (e: { kind: 'issue' | 'session'; id: string }) => !hidden().includes(e.id),
})

// ---------------------------------------------------------------------------
// The human ceiling (readiness §3.1.5 / ADR 3 Amendment 1 D20.2)
// ---------------------------------------------------------------------------

describe('the human ceiling bounds addressing — not the agent’s own scope', () => {
  it('lets an agent address OUTSIDE its subtree but INSIDE its human’s visibility, through the confirmation path', async () => {
    const hidden: string[] = []
    const ceiling = ceilingHiding(() => hidden)
    const h = await mailHarness({ ceiling, authorizeAtApply: applyAuthFromCeiling(ceiling) })
    const mine = await h.createIssue({ title: 'mine' })
    const theirs = await h.createIssue({ title: 'theirs' })
    h.put({ sessionId: asSessionId('sTheirs'), issueId: theirs.id, phase: 'idle' })
    const cap = h.agentCap(mine.id, asSessionId('sMine'))

    // Without the confirmation it is a WIDENING, not a denial: an issue the
    // human can see, outside the agent's own subtree, answers confirm-required
    // and NAMES its target — which is safe precisely because the human can
    // already see it. D20.1 ratifies this shape rather than collapsing it.
    await expect(
      h.gate.dispatch(cap, undefined, 'send', { to: theirs.id, body: 'x' }),
    ).rejects.toThrow(/outside your subtree; re-run with --outside-scope/)

    // With it, the send goes through — today's cross-issue coordination path,
    // preserved.
    const ok = (await h.gate.dispatch(cap, true, 'send', { to: theirs.id, body: 'x' })) as {
      ok: boolean
      disposition: string
    }
    expect(ok.ok).toBe(true)
    expect(ok.disposition).not.toBe('dead_letter')
  })

  it('denies the SAME send once the target is beyond the human ceiling', async () => {
    const hidden: string[] = []
    const ceiling = ceilingHiding(() => hidden)
    const h = await mailHarness({ ceiling, authorizeAtApply: applyAuthFromCeiling(ceiling) })
    const mine = await h.createIssue({ title: 'mine' })
    const theirs = await h.createIssue({ title: 'theirs' })
    h.put({ sessionId: asSessionId('sTheirs'), issueId: theirs.id, phase: 'idle' })
    const cap = h.agentCap(mine.id, asSessionId('sMine'))

    // Raise the ceiling against it. The capability, the confirmation and the
    // target are all UNCHANGED from the passing case above — the only thing
    // that moved is what the human can see.
    hidden.push(theirs.id)
    const denied = (await h.gate.dispatch(cap, true, 'send', { to: theirs.id, body: 'x' })) as {
      ok: boolean
      disposition: string
      reason?: string
    }
    expect(denied.ok).toBe(false)
    expect(denied.disposition).toBe('dead_letter')
    // And nothing landed in the invisible issue's mailbox: the apply-time gate
    // runs before the legacy mirror write, so a caller supplying the literal
    // internal id cannot inject a row into a workspace it cannot see.
    expect(await h.store.issues.listIssueMessages(theirs.id)).toEqual([])
  })

  it('the beyond-ceiling denial is INDISTINGUISHABLE from the unknown-id error', async () => {
    const hidden: string[] = []
    const ceiling = ceilingHiding(() => hidden)
    const h = await mailHarness({ ceiling, authorizeAtApply: applyAuthFromCeiling(ceiling) })
    const mine = await h.createIssue({ title: 'mine' })
    const theirs = await h.createIssue({ title: 'theirs' })
    hidden.push(theirs.id)
    const cap = h.agentCap(mine.id, asSessionId('sMine'))

    const shape = async (to: string, override: boolean | undefined): Promise<unknown> => {
      try {
        const r = (await h.gate.dispatch(cap, override, 'send', { to, body: 'x' })) as Record<
          string,
          unknown
        >
        // Everything except the per-row id, which differs for any two sends.
        const { id: _id, ...rest } = r
        return { threw: false, ...rest }
      } catch (e) {
        return { threw: true, code: (e as TRPCError).code, message: (e as Error).message }
      }
    }

    // BOTH override values, because they exercise different code. WITHOUT the
    // confirmation is the sharp one: an invisible id that still resolved would
    // reach checkIssueAccess against a REAL target and answer confirm-required,
    // naming the issue — which is the existence oracle D20 forbids. The gate's
    // re-addressing branch is what stops that, and only this arm exercises it.
    for (const override of [undefined, true] as const) {
      const unknown = await shape('iss_does_not_exist', override)
      const beyondCeiling = await shape(theirs.id, override)
      expect(beyondCeiling).toEqual(unknown)
      // The instrument check: the comparison would also pass if BOTH calls threw
      // the same generic error, so pin the shape they actually converged on.
      expect(unknown).toMatchObject({
        threw: false,
        ok: false,
        disposition: 'dead_letter',
        reason: 'dead-lettered: issue no longer exists',
      })
    }
  })

  it('a peek at an invisible issue’s inbox is EMPTY — the same answer a nonexistent issue gives', async () => {
    const hidden: string[] = []
    const ceiling = ceilingHiding(() => hidden)
    const h = await mailHarness({ ceiling, authorizeAtApply: applyAuthFromCeiling(ceiling) })
    const mine = await h.createIssue({ title: 'mine' })
    const theirs = await h.createIssue({ title: 'theirs' })
    const cap = h.agentCap(mine.id, asSessionId('sMine'))
    // A row this agent may `mayView` in the OTHER issue's box — one it sent
    // itself. Without it the peek returns [] for mayView reasons and the test
    // would pass whether or not the ceiling was ever consulted (the read path
    // has no delivery step, so nothing else would catch it).
    await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: mine.id, sessionId: asSessionId('sMine') },
      { to: { kind: 'issue', id: theirs.id }, body: 'mine to see' },
    )

    // THE INSTRUMENT SAYS YES FIRST: under a ceiling that allows, the peek
    // genuinely returns the row.
    const visible = (await h.gate.dispatch(cap, undefined, 'inbox', {
      issue: theirs.id,
    })) as { body: string }[]
    expect(visible.map((r) => r.body)).toEqual(['mine to see'])

    // Raise the ceiling: the SAME peek is empty…
    hidden.push(theirs.id)
    const invisible = await h.gate.dispatch(cap, undefined, 'inbox', { issue: theirs.id })
    expect(invisible).toEqual([])
    // …and empty is exactly what a nonexistent issue answers, so the filtered
    // path cannot be used as an existence oracle either.
    expect(await h.gate.dispatch(cap, undefined, 'inbox', { issue: 'iss_nope' })).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Apply-time re-authorization of a QUEUED send (ADR 3 D8 / Amendment 1 D16)
// ---------------------------------------------------------------------------

describe('a queued send is re-authorized at the drain, not at accept', () => {
  it('rejects and SURFACES a send whose principal lost access while it sat queued', async () => {
    let revoked = false
    const h = await mailHarness({
      authorizeAtApply: () =>
        revoked
          ? // A sender who HAD access and lost it may be told so: they already
            // knew the target existed, so nothing new leaks. That is a different
            // case from the beyond-ceiling one above, and deliberately worded
            // differently.
            { ok: false, reason: 'sender no longer has access to the target' }
          : { ok: true },
    })
    const target = await h.createIssue({ title: 'target' })
    const sender = await h.createIssue({ title: 'sender' })
    h.put({ sessionId: asSessionId('sSender'), issueId: sender.id, phase: 'idle' })
    // No live session on the target, so the row is ACCEPTED and stays queued —
    // which is the state the whole re-authorization rule is about.
    const r = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: sender.id, sessionId: asSessionId('sSender') },
      { to: { kind: 'issue', id: target.id }, body: 'work please' },
    )
    expect(r.disposition).toBe('held')
    expect((await h.svc.message(r.message.id))?.deliveryStatus).toBe('stored')

    // Access is revoked BETWEEN accept and drain.
    revoked = true
    h.put({ sessionId: asSessionId('sTarget'), issueId: target.id, phase: 'idle' })
    await h.runDelivery()

    const after = await h.svc.message(r.message.id)
    // REJECTED at apply: never applied…
    expect(after?.deliveryStatus).toBe('failed')
    expect(h.pushes.filter((p) => p.sessionId === 'sTarget')).toEqual([])
    // …and never silently dropped — the sender is told (ADR 3 D9).
    const notices = (await h.svc.inbox([{ kind: 'session', id: 'sSender' }], { limit: 50 })).filter(
      (m) => m.body.includes(r.message.id),
    )
    expect(notices.length).toBeGreaterThan(0)
    expect(notices.at(-1)?.body).toContain('sender no longer has access to the target')
  })

  it('refuses the LEGACY MIRROR write too, for a sender that never passed the gate', async () => {
    // Defence in depth, and it is not redundant: the gate's address resolution
    // protects callers that COME THROUGH the gate, but the substrate has
    // internal senders that call `send()` directly with a real issue id — the
    // spawn-on-wake seam, the superagent, system notices. For those the
    // apply-time gate is the only thing standing between an unauthorized sender
    // and a row in the target's legacy mailbox, and a mirror row is visible
    // there whether or not delivery ever succeeds.
    let allowed = true
    const h = await mailHarness({
      authorizeAtApply: () =>
        allowed ? { ok: true } : { ok: false, reason: 'issue no longer exists' },
    })
    const target = await h.createIssue({ title: 'target' })
    const sender = await h.createIssue({ title: 'sender' })

    // THE INSTRUMENT SAYS YES FIRST: allowed, the mirror row IS written.
    const ok = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: sender.id, sessionId: asSessionId('sSender') },
      { to: { kind: 'issue', id: target.id }, body: 'legitimate' },
    )
    expect(await h.store.issues.getIssueMessage(ok.message.id)).not.toBeNull()

    allowed = false
    const denied = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: sender.id, sessionId: asSessionId('sSender') },
      { to: { kind: 'issue', id: target.id }, body: 'injected' },
    )
    expect(await h.store.issues.getIssueMessage(denied.message.id)).toBeNull()
    expect((await h.store.issues.listIssueMessages(target.id)).map((m) => m.body)).toEqual([
      'legitimate',
    ])
  })

  it('delivers the same message when access was NOT revoked — the instrument can say yes', async () => {
    const h = await mailHarness({ authorizeAtApply: () => ({ ok: true }) })
    const target = await h.createIssue({ title: 'target' })
    const sender = await h.createIssue({ title: 'sender' })
    h.put({ sessionId: asSessionId('sSender'), issueId: sender.id, phase: 'idle' })
    const r = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: sender.id, sessionId: asSessionId('sSender') },
      { to: { kind: 'issue', id: target.id }, body: 'work please' },
    )
    h.put({ sessionId: asSessionId('sTarget'), issueId: target.id, phase: 'idle' })
    await h.runDelivery()
    expect((await h.svc.message(r.message.id))?.deliveryStatus).not.toBe('failed')
    expect(h.pushes.filter((p) => p.sessionId === 'sTarget').length).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// The apply-time ceiling must be able to REFUSE (POD-3487)
// ---------------------------------------------------------------------------

/**
 * THE REFUSAL BRANCH IS REACHABLE — pinned because it once was not.
 *
 * `HumanCeiling.canSee` was briefly declared `boolean | Promise<boolean>`. That
 * union made an async implementation legal (relay's real ceiling is async) AND
 * made a synchronous `if (ceiling.canSee(...))` consumer legal, and a promise in
 * a boolean position is always truthy. So `applyAuthFromCeiling` returned
 * `{ ok: true }` for every message and the refusal below could not run — a
 * message addressed to an issue beyond the delegating human's ceiling was
 * delivered, with nothing to type-error about it.
 *
 * The fixture is what decides whether this suite can see that. Every OTHER
 * ceiling in this file is a test double, and a SYNCHRONOUS double refuses
 * correctly even through the broken consumer — which is why the bug survived a
 * suite that already exercised this exact path. This ceiling is therefore
 * `async`, matching relay.ts's shipped implementation rather than the shape that
 * is convenient to write, and it is the only reason the assertions below
 * discriminate. `canSee` is now declared `Promise<boolean>` with no union, so a
 * sync consumer is a compile error rather than a silent bypass; do not re-widen
 * it, and do not make this fixture synchronous.
 */
describe('an ASYNC ceiling still refuses at apply — the promise is awaited, not truthy-tested', () => {
  it('refuses delivery and the mirror write for a target beyond the ceiling', async () => {
    const hidden: string[] = []
    // Async on purpose. A synchronous double here passes on the broken code.
    const ceiling = ceilingHiding(() => hidden)
    const h = await mailHarness({ ceiling, authorizeAtApply: applyAuthFromCeiling(ceiling) })
    const target = await h.createIssue({ title: 'target' })
    const sender = await h.createIssue({ title: 'sender' })
    h.put({ sessionId: asSessionId('sSender'), issueId: sender.id, phase: 'idle' })
    const send = async (body: string) =>
      await h.svc.send(
        messageTestWriter(),
        { kind: 'agent', issueId: sender.id, sessionId: asSessionId('sSender') },
        { to: { kind: 'issue', id: target.id }, body },
      )

    // THE INSTRUMENT SAYS YES FIRST: visible target, the send lands — delivered
    // to the target's session and mirrored to its legacy mailbox.
    const allowed = await send('legitimate')
    h.put({ sessionId: asSessionId('sTarget'), issueId: target.id, phase: 'idle' })
    await h.runDelivery()
    expect((await h.svc.message(allowed.message.id))?.deliveryStatus).not.toBe('failed')
    expect(await h.store.issues.getIssueMessage(allowed.message.id)).not.toBeNull()
    expect(h.pushes.filter((p) => p.sessionId === 'sTarget').length).toBeGreaterThan(0)

    // The SAME send, with the target beyond the human ceiling. These are the
    // assertions that were vacuously green: it dead-letters, it leaves no mirror
    // row, and it never reaches the target's session.
    hidden.push(target.id)
    const pushesBefore = h.pushes.filter((p) => p.sessionId === 'sTarget').length
    const denied = await send('beyond the ceiling')
    await h.runDelivery()
    expect((await h.svc.message(denied.message.id))?.deliveryStatus).toBe('failed')
    expect(await h.store.issues.getIssueMessage(denied.message.id)).toBeNull()
    expect((await h.store.issues.listIssueMessages(target.id)).map((m) => m.body)).toEqual([
      'legitimate',
    ])
    expect(h.pushes.filter((p) => p.sessionId === 'sTarget').length).toBe(pushesBefore)
    // The refusal REASON — byte-identical to the one an id that does not exist
    // gives (D20.2) — and the sender notice that goes with it (D9) are asserted
    // on the drain path by cutover.test.ts's "rejects at the drain and tells the
    // sender". This test's job is the reachability of the branch at all, so it
    // reads the reason from the port directly in the case below rather than
    // re-deriving the notice wording here.
  })

  it('the port itself answers false — read directly, with no delivery machinery in the way', async () => {
    const hidden = ['iss_hidden']
    const port = applyAuthFromCeiling(ceilingHiding(() => hidden))
    const row = (toId: string) =>
      ({ toKind: 'issue', toId }) as unknown as Parameters<typeof port>[0]
    // Instrument says yes…
    expect(await port(row('iss_visible'))).toEqual({ ok: true })
    // …and the refusal is reachable. `toEqual({ ok: true })` rather than a
    // truthiness check on purpose: the defect this pins produced a truthy value
    // at every site that read one.
    expect(await port(row('iss_hidden'))).toEqual({
      ok: false,
      reason: 'issue no longer exists',
    })
  })
})

// ---------------------------------------------------------------------------
// Machine placement (readiness §3.1.4 M1/M5/M6)
// ---------------------------------------------------------------------------

describe('spawnAgent places work on OWNED COMPUTE and fails closed', () => {
  const machines = (opts: { use: boolean; reachable: boolean }) => ({
    mayUse: () => opts.use,
    isReachable: () => opts.reachable,
  })

  const withMachine = async (
    h: Awaited<ReturnType<typeof mailHarness>>,
  ): Promise<{ id: string; seq: number }> => {
    const issue = await h.createIssue({ title: 'work' })
    await h.issues.crud.update(h.issues.reports.store.serverWriter, issue.id, {
      machineId: asMachineId('mac_alices_laptop'),
    })
    return issue
  }

  it('denies a spawn onto a machine the effective principal may not USE', async () => {
    const h = await mailHarness({ machines: machines({ use: false, reachable: true }) })
    const issue = await withMachine(h)
    await expect(
      h.gate.dispatch(
        h.agentCap(asIssueId(issue.id), asSessionId('sMe')),
        undefined,
        'spawnAgent',
        {
          issue: issue.id,
          prompt: 'go',
        },
      ),
    ).rejects.toThrow(/not allowed to run agents on machine mac_alices_laptop/)
    // Never silently retargeted: no session was created anywhere.
    expect(h.gateSpawns).toEqual([])
  })

  it('keeps UNAUTHORIZED distinguishable from UNREACHABLE — the deliberate opposite of the address rule', async () => {
    const denied = await mailHarness({ machines: machines({ use: false, reachable: true }) })
    const offline = await mailHarness({ machines: machines({ use: true, reachable: false }) })
    const a = await withMachine(denied)
    const b = await withMachine(offline)
    const message = async (
      h: Awaited<ReturnType<typeof mailHarness>>,
      id: string,
    ): Promise<string> => {
      try {
        await h.gate.dispatch(
          h.agentCap(asIssueId(id), asSessionId('sMe')),
          undefined,
          'spawnAgent',
          {
            issue: id,
            prompt: 'go',
          },
        )
        return 'no error'
      } catch (e) {
        return (e as Error).message
      }
    }
    const unauthorized = await message(denied, a.id)
    const unreachable = await message(offline, b.id)
    expect(unauthorized).not.toBe(unreachable)
    expect(unauthorized).toMatch(/grant you 'use'/)
    expect(unreachable).toMatch(/not reachable right now/)
  })

  it('spawns when the principal holds `use` — the instrument can say yes', async () => {
    const h = await mailHarness({ machines: machines({ use: true, reachable: true }) })
    const issue = await withMachine(h)
    const r = (await h.gate.dispatch(
      h.agentCap(asIssueId(issue.id), asSessionId('sMe')),
      undefined,
      'spawnAgent',
      {
        issue: issue.id,
        prompt: 'go',
      },
    )) as { ok: boolean; machine: string | null }
    expect(r.ok).toBe(true)
    expect(h.gateSpawns).toHaveLength(1)
    expect(h.gateSpawns[0]?.machineId).toBe('mac_alices_laptop')
  })
})

// ---------------------------------------------------------------------------
// Wake path machine-use gate (POD-1193 / readiness §3.1.4 M2)
//
// mail.ask hard-codes lifecycle:wake; mail.send admits it. Both reach the
// delivery wake path, which resumes a parked session or trySpawns — code
// execution on that session's machine. The contracts declare machineVerb:use;
// this suite is the runtime refusal.
//
// D20.2 for mail (caller cannot name a machine): unauthorized and unreachable
// collapse. M5 for spawnAgent (above) stays distinguishable — do not collapse.
// ---------------------------------------------------------------------------

describe('a wake refuses to start a process without `use` on the target machine (POD-1193)', () => {
  /** Global use/reachability — fine for single-target denials. */
  const machines = (opts: { use: boolean; reachable: boolean }) => ({
    mayUse: () => opts.use,
    isReachable: () => opts.reachable,
  })
  /**
   * TWO MACHINES — the vacuity trap (POD-1424 class). A single global mayUse
   * cannot tell "enforces per-machine use" from "always deny / always allow".
   * `usable` is the set of machine ids this principal may place work on.
   */
  const machinesFor = (usable: ReadonlySet<string>, reachable = true) => ({
    mayUse: (machineId: string) => usable.has(machineId),
    isReachable: () => reachable,
  })

  const parkedOnAlice = async (h: Awaited<ReturnType<typeof mailHarness>>) => {
    const issue = await h.createIssue({ title: 'work' })
    h.put({
      sessionId: asSessionId('sParked'),
      issueId: issue.id,
      status: 'hibernated',
      machineId: asMachineId('mac_alices_laptop'),
    })
    return issue
  }

  it('dead-letters a wake to a parked session when the sender may not USE its machine', async () => {
    const h = await mailHarness({ machines: machines({ use: false, reachable: true }) })
    const issue = await parkedOnAlice(h)
    const r = (await h.gate.dispatch(h.agentCap(issue.id, asSessionId('sMe')), undefined, 'send', {
      to: 'sParked',
      body: 'wake up',
      lifecycle: 'wake',
    })) as { ok: boolean; disposition: string; reason?: string }

    expect(r.ok).toBe(false)
    expect(r.disposition).toBe('dead_letter')
    expect(r.reason).toBe('dead-lettered: target is not available')
    // Never started a process: no queueText (resume) and no spawn-on-wake.
    expect(h.pushes).toEqual([])
    expect(h.wakeSpawns).toEqual([])
  })

  it('mail.ask on a parked session is the same denial — seance is a wake', async () => {
    const h = await mailHarness({
      machines: machines({ use: false, reachable: true }),
      awaitPollMs: 1,
    })
    const issue = await parkedOnAlice(h)
    // timeoutSeconds:0 — ask always awaits the ack bound; the question row is
    // already dead-lettered before the wait, so a zero window returns immediately.
    const r = (await h.gate.dispatch(h.agentCap(issue.id, asSessionId('sMe')), undefined, 'ask', {
      sessionId: asSessionId('sParked'),
      question: 'still there?',
      timeoutSeconds: 0,
    })) as { answered: boolean; questionId: string }

    expect(r.answered).toBe(false)
    expect((await h.svc.message(r.questionId))?.deliveryStatus).toBe('failed')
    expect(h.pushes).toEqual([])
    expect(h.wakeSpawns).toEqual([])
  })

  it('UNAUTHORIZED says nothing about reachability; an offline machine the sender may use queues the wake (POD-7680)', async () => {
    const deniedOnline = await mailHarness({ machines: machines({ use: false, reachable: true }) })
    const deniedOffline = await mailHarness({
      machines: machines({ use: false, reachable: false }),
    })
    const offline = await mailHarness({ machines: machines({ use: true, reachable: false }) })
    const a = await parkedOnAlice(deniedOnline)
    const b = await parkedOnAlice(deniedOffline)
    const c = await parkedOnAlice(offline)

    const wake = async (h: Awaited<ReturnType<typeof mailHarness>>, issueId: string) => {
      const r = (await h.gate.dispatch(
        h.agentCap(asIssueId(issueId), asSessionId('sMe')),
        undefined,
        'send',
        {
          to: 'sParked',
          body: 'wake',
          lifecycle: 'wake',
        },
      )) as Record<string, unknown>
      // Per-row id differs for any two sends; everything else must match.
      const { id: _id, ...rest } = r
      return rest
    }

    // Without `use`, the answer is the same whether the machine is online or not: the refusal
    // tells the sender nothing about the machine (no name, no "grant you use", no "not
    // reachable").
    const online = await wake(deniedOnline, a.id)
    expect(await wake(deniedOffline, b.id)).toEqual(online)
    expect(online).toMatchObject({
      ok: false,
      disposition: 'dead_letter',
      reason: 'dead-lettered: target is not available',
    })
    // With `use`, an offline machine is no refusal: the wake is saved as a session.run command
    // that waits for the machine, and the message waits with it.
    expect(await wake(offline, c.id)).toMatchObject({ ok: true, disposition: 'queued' })
    // Contrast: spawnAgent keeps M5 (tested above). If someone collapsed the
    // two suites, this pair and the spawn pair would both pass or both fail.
  })

  it('wakes when the principal holds `use` — the instrument can say yes', async () => {
    const h = await mailHarness({ machines: machines({ use: true, reachable: true }) })
    const issue = await parkedOnAlice(h)
    const r = (await h.gate.dispatch(h.agentCap(issue.id, asSessionId('sMe')), undefined, 'send', {
      to: 'sParked',
      body: 'wake up',
      lifecycle: 'wake',
    })) as { ok: boolean; disposition: string }

    expect(r.ok).toBe(true)
    expect(r.disposition).not.toBe('dead_letter')
    expect(h.pushes.some((p) => p.fn === 'queueText' && p.sessionId === 'sParked')).toBe(true)
  })

  it('a wait-lifecycle message to a parked session does NOT need use — no process starts', async () => {
    const h = await mailHarness({ machines: machines({ use: false, reachable: true }) })
    const issue = await parkedOnAlice(h)
    const r = (await h.gate.dispatch(h.agentCap(issue.id, asSessionId('sMe')), undefined, 'send', {
      to: 'sParked',
      body: 'parked note',
      lifecycle: 'wait',
    })) as { ok: boolean; disposition: string; id: string }

    expect(r.ok).toBe(true)
    expect(r.disposition).toBe('queued')
    expect(h.pushes).toEqual([])
    expect((await h.svc.message(r.id))?.deliveryStatus).toBe('stored')
  })

  it('issue-addressed bare spawn-on-wake is gated on the ISSUE machine', async () => {
    const h = await mailHarness({ machines: machines({ use: false, reachable: true }) })
    const issue = await h.createIssue({ title: 'empty' })
    await h.issues.crud.update(h.issues.reports.store.serverWriter, issue.id, {
      machineId: asMachineId('mac_alices_laptop'),
    })
    // No sessions on the issue → wake tries trySpawn on the issue machine.
    const r = (await h.gate.dispatch(h.agentCap(issue.id, asSessionId('sMe')), true, 'send', {
      to: issue.id,
      body: 'spin someone up',
      lifecycle: 'wake',
    })) as { ok: boolean; disposition: string; reason?: string }

    expect(r).toMatchObject({
      ok: false,
      disposition: 'dead_letter',
      reason: 'dead-lettered: target is not available',
    })
    expect(h.wakeSpawns).toEqual([])
  })

  it('two machines: use on Alice does not license a wake on Bob — and the reverse holds', async () => {
    // Multi-actor: the principal may USE only Alice's laptop. Waking a parked
    // session on Bob must dead-letter; waking one on Alice must resume.
    const usable = new Set(['mac_alices_laptop'])
    const h = await mailHarness({ machines: machinesFor(usable) })
    const issue = await h.createIssue({ title: 'shared work' })
    h.put(
      {
        sessionId: asSessionId('sOnAlice'),
        issueId: issue.id,
        status: 'hibernated',
        machineId: asMachineId('mac_alices_laptop'),
      },
      {
        sessionId: asSessionId('sOnBob'),
        issueId: issue.id,
        status: 'hibernated',
        machineId: asMachineId('mac_bobs_workstation'),
      },
    )
    const cap = h.agentCap(issue.id, asSessionId('sMe'))

    const onBob = (await h.gate.dispatch(cap, undefined, 'send', {
      to: 'sOnBob',
      body: 'wake bob',
      lifecycle: 'wake',
    })) as { ok: boolean; disposition: string; reason?: string }
    expect(onBob).toMatchObject({
      ok: false,
      disposition: 'dead_letter',
      reason: 'dead-lettered: target is not available',
    })
    expect(h.pushes.filter((p) => p.sessionId === 'sOnBob')).toEqual([])

    const onAlice = (await h.gate.dispatch(cap, undefined, 'send', {
      to: 'sOnAlice',
      body: 'wake alice',
      lifecycle: 'wake',
    })) as { ok: boolean; disposition: string }
    expect(onAlice.ok).toBe(true)
    expect(onAlice.disposition).not.toBe('dead_letter')
    expect(h.pushes.some((p) => p.fn === 'queueText' && p.sessionId === 'sOnAlice')).toBe(true)
  })

  it('unresumable wake re-checks the ISSUE machine when it differs from the session machine', async () => {
    // M6 witness: session lives on Alice (usable); issue is pinned to Bob
    // (not usable). Resume fails with 'no resume ref' → trySpawn would place
    // on Bob. Without the issue-machine re-check the spawn would fire.
    const usable = new Set(['mac_alices_laptop'])
    const h = await mailHarness({ machines: machinesFor(usable) })
    const issue = await h.createIssue({ title: 'cross-machine' })
    await h.issues.crud.update(h.issues.reports.store.serverWriter, issue.id, {
      machineId: asMachineId('mac_bobs_workstation'),
    })
    h.put({
      sessionId: asSessionId('sUnresumable'),
      issueId: issue.id,
      status: 'hibernated',
      machineId: asMachineId('mac_alices_laptop'),
    })
    h.transport.ok = false
    h.transport.reason = 'no resume ref'
    h.transport.failSessions = ['sUnresumable']

    const r = (await h.gate.dispatch(h.agentCap(issue.id, asSessionId('sMe')), undefined, 'send', {
      to: 'sUnresumable',
      body: 'resurrect elsewhere',
      lifecycle: 'wake',
    })) as { ok: boolean; disposition: string; reason?: string }

    expect(r).toMatchObject({
      ok: false,
      disposition: 'dead_letter',
      reason: 'dead-lettered: target is not available',
    })
    expect(h.wakeSpawns).toEqual([])
  })
  it('holds one machine-grant snapshot through a wake apply and re-reads on the next apply', async () => {
    const alice = asMachineId('mac_alices_laptop')
    const bob = asMachineId('mac_bobs_workstation')
    const live = new Set([alice, bob])
    const grantSnapshot = readScopeSlot(() => new Set(live))
    const h = await mailHarness({
      placementAtWake: (_message, machineId) => {
        const usable = inExplicitReadScope() ? currentReadScope().slot(grantSnapshot) : live
        if (machineId === alice) live.delete(bob)
        return usable.has(machineId) ? 'allowed' : 'unauthorized'
      },
    })
    const first = await h.createIssue({ title: 'same-pass fallback' })
    await h.issues.crud.update(h.issues.reports.store.serverWriter, first.id, { machineId: bob })
    h.put({
      sessionId: asSessionId('sUnresumable'),
      issueId: first.id,
      status: 'hibernated',
      machineId: alice,
    })
    h.transport.ok = false
    h.transport.reason = 'no resume ref'
    h.transport.failSessions = ['sUnresumable']

    const applied = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      {
        to: { kind: 'session', id: 'sUnresumable' },
        body: 'resurrect elsewhere',
        lifecycle: 'wake',
      },
    )
    expect(applied.disposition).not.toBe('dead_letter')
    expect(h.wakeSpawns).toHaveLength(1)

    const next = await h.createIssue({ title: 'next apply' })
    await h.issues.crud.update(h.issues.reports.store.serverWriter, next.id, { machineId: bob })
    const denied = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      {
        to: { kind: 'issue', id: next.id },
        body: 'try again',
        lifecycle: 'wake',
      },
    )
    expect(denied).toMatchObject({
      ok: false,
      disposition: 'dead_letter',
      reason: 'dead-lettered: target is not available',
    })
    expect(h.wakeSpawns).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Sender identity — ADR 3 D7, both halves of the pair
// ---------------------------------------------------------------------------

describe('sender identity is stamped from the capability and cannot be influenced from payload', () => {
  /** Every field a caller might hope contributes to `from`, on one send. */
  const IMPERSONATION_PAYLOAD = {
    from: 'operator',
    fromKind: 'operator',
    fromIssue: 'iss_someone_else',
    fromSession: 'sSomeoneElse',
    fromName: 'steward',
    sender: { kind: 'operator' },
    // The on-behalf-of half — the new one. ADR 3 Amendment 1 D14.3: it is
    // resolved from the delegation reference, never from a payload string.
    onBehalfOf: 'usr_someone_else',
    actor: 'usr_someone_else',
    actorSessionId: 'sSomeoneElse',
    capability: { role: 'admin', scope: { kind: 'all' } },
  }

  it('ignores every impersonation field on `send`', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    const cap: Capability = h.agentCap(mine.id, asSessionId('sMine'))
    const r = (await h.gate.dispatch(cap, undefined, 'send', {
      to: mine.id,
      body: 'x',
      ...IMPERSONATION_PAYLOAD,
    })) as { id: string }
    const row = await h.svc.message(r.id)
    expect(row?.fromKind).toBe('agent')
    expect(row?.fromIssue).toBe(mine.id)
    expect(row?.fromSession).toBe('sMine')
    expect(row?.fromName ?? null).toBeNull()
  })

  it('ignores them on `reply` too — the second write surface', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    h.put({ sessionId: asSessionId('sMine'), issueId: mine.id, phase: 'idle' })
    const original = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: mine.id }, body: 'ping' },
    )
    const r = (await h.gate.dispatch(
      h.agentCap(mine.id, asSessionId('sMine')),
      undefined,
      'reply',
      {
        id: original.message.id,
        body: 'pong',
        ...IMPERSONATION_PAYLOAD,
      },
    )) as { id: string }
    const row = await h.svc.message(r.id)
    expect(row?.fromKind).toBe('agent')
    expect(row?.fromIssue).toBe(mine.id)
    expect(row?.fromSession).toBe('sMine')
  })

  it('the CAPABILITY still decides — the counterfactual that proves the assertion is not vacuous', async () => {
    // Same payload, a different capability: the stamped sender MOVES. Without
    // this, "fromKind is agent" would pass against a surface that hard-coded it.
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    h.put({ sessionId: asSessionId('sMine'), issueId: mine.id, phase: 'idle' })
    const r = (await h.gate.dispatch(OPERATOR, undefined, 'send', {
      to: mine.id,
      body: 'x',
      ...IMPERSONATION_PAYLOAD,
      fromKind: 'agent',
      fromIssue: mine.id,
    })) as { id: string }
    expect((await h.svc.message(r.id))?.fromKind).toBe('operator')
  })
})

// ---------------------------------------------------------------------------
// A member reads the body of mail delivered to a session they own (POD-2143)
// ---------------------------------------------------------------------------

describe('mail.show admits the owner of the session the mail was delivered to', () => {
  it('a member opens the pointer body in their own agent’s chat; another member is refused', async () => {
    const bob = asUserId('u_bob')
    const h = await mailHarness({
      sessionOwnerUserId: async (id) => (id === 'sBob' ? bob : undefined),
    })
    const iss = await h.createIssue({ title: 'bob’s task' })
    h.put({ sessionId: asSessionId('sBob'), issueId: iss.id, phase: 'idle' })
    const body = 'x'.repeat(INLINE_BODY_MAX + 1)
    const sent = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: iss.id }, body },
    )
    await h.svc.onQueuedInputApplied(sent.message.id, asSessionId('sBob'))
    expect((await h.svc.message(sent.message.id))?.deliveredTo).toBe('sBob')

    // The web's own principal for a member: owned scope, no session.
    const member = (user: string) =>
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, asUserId(user), 'member').capability
    const shown = (await h.gate.dispatch(member('u_bob'), undefined, 'show', {
      id: sent.message.id,
    })) as { body: string }
    expect(shown.body).toBe(body)
    await expect(
      h.gate.dispatch(member('u_carol'), undefined, 'show', { id: sent.message.id }),
    ).rejects.toThrow(MAIL_VIEW_REFUSED)
  })
})

// The owner of a session may read mail sent from it or delivered to it
// (POD-2146): one rule for both ends, nothing wider. A session grant admits
// nobody since POD-6284 (design §2.3: sessions are private).
describe('mail.show admits the owner of the sending or the receiving session', () => {
  const bob = asUserId('u_bob')
  const carol = asUserId('u_carol')
  // sFrom is bob's, sTo is carol's. dana and erin held read grants on them,
  // which is what admitted them before POD-6284.
  const owners: Record<string, typeof bob> = { sFrom: bob, sTo: carol }
  const member = (user: string) =>
    userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, asUserId(user), 'member').capability

  async function sentAndDelivered() {
    const h = await mailHarness({ sessionOwnerUserId: async (id) => owners[id] })
    const from = await h.createIssue({ title: 'sender' })
    const to = await h.createIssue({ title: 'receiver' })
    h.put({ sessionId: asSessionId('sFrom'), issueId: from.id, phase: 'idle' })
    h.put({ sessionId: asSessionId('sTo'), issueId: to.id, phase: 'idle' })
    const sent = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: from.id, sessionId: asSessionId('sFrom') },
      { to: { kind: 'issue', id: to.id }, body: 'handoff' },
    )
    await h.svc.onQueuedInputApplied(sent.message.id, asSessionId('sTo'))
    expect((await h.svc.message(sent.message.id))?.deliveredTo).toBe('sTo')
    const show = (user: string) =>
      h.gate.dispatch(member(user), undefined, 'show', { id: sent.message.id }) as Promise<{
        body: string
      }>
    return show
  }

  it('admits the sending session’s owner and the receiving session’s owner', async () => {
    const show = await sentAndDelivered()
    for (const user of ['u_bob', 'u_carol']) {
      expect((await show(user)).body, user).toBe('handoff')
    }
    for (const user of ['u_dana', 'u_erin']) {
      await expect(show(user), user).rejects.toThrow(MAIL_VIEW_REFUSED)
    }
  })

  it('refuses the sessions’ former grantees', async () => {
    const show = await sentAndDelivered()
    for (const user of ['u_dana', 'u_erin']) {
      await expect(show(user), user).rejects.toThrow(MAIL_VIEW_REFUSED)
    }
  })

  it('refuses a member who may read neither session', async () => {
    const show = await sentAndDelivered()
    await expect(show('u_frank')).rejects.toThrow(MAIL_VIEW_REFUSED)
  })
})
