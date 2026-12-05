/**
 * Agent-mail AUTHZ and IDENTITY — who may send to whom, whose box a reply lands
 * in, and what each principal class is allowed to do.
 *
 * WHAT THIS FILE IS, AND WHAT IT STOPPED BEING (POD-521). It was written as
 * POD-727's characterization suite: a pin of the mail surface taken so POD-728
 * and POD-729 could change its authz semantics against a known baseline. Those
 * landed. The framing that told a reader this was a photograph of a pre-migration
 * state has been removed, because it invites treating a failure here as a stale
 * recording rather than as a live authorization regression.
 *
 * It was mapped case by case against the suites that were supposed to have
 * absorbed it — `service.test.ts`, `gate-agent.test.ts`, `multi-user.test.ts`,
 * `cutover.test.ts` — before any of it was touched. Roughly a third overlaps;
 * the rest is sole coverage, including: `--outside-scope` crossing scope WITHOUT
 * elevating the clamp matrix, the spawn-on-wake seam sitting downstream of the
 * same access check, superagent wake cooldowns keyed by their accountable user,
 * `replyTarget` falling back to the operator box for superagent/operator/system
 * senders, and three of the four POD-463 legacy raw-ref resolution arms. Nothing
 * was deleted; see docs/agents/pod-521-oracle-retirement.md for the map and for
 * why the overlap turned out to be partial rather than containment.
 *
 * TWO THINGS THE SUITE STILL RECORDS ON PURPOSE, both about the CODE:
 *
 *   SINGLE-OPERATOR — behaviour that is only safe while Podium has one human.
 *                     Each is a decision ADR 9 has to make per-user, and each is
 *                     asserted as it behaves TODAY, never as it should behave.
 *   A DIVERGENCE     — the unknown-id and out-of-scope-id answers on the SUBTREE
 *                     axis still differ, which makes the send path an existence
 *                     oracle for ids inside the caller's human ceiling. The
 *                     ceiling axis converged (see `multi-user.test.ts`); this one
 *                     did not. Recorded in the assertion so closing it is a
 *                     deliberate diff.
 *
 * Section letters (A1-A7) are kept: they are how the readiness doc and the
 * commit history refer to these groups.
 */

import {
  asIssueId,
  asSessionId,
  asThreadId,
  firstAdminMemberId,
  type IssueScope,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { TRPCError } from '@trpc/server'
import { describe, expect, it } from 'vitest'
import type { Capability } from '../../issue-authz'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { MessageRow } from '../../store'
import { OPERATOR } from '../../test-support/capabilities'
import { messageTestWriter } from '../../test-support/message-writer'
import { WAKE_COOLDOWN_MS } from './brakes'
import { mailHarness } from './characterization-support'
import { senderFromCapability } from './service'

/** Assert a thrown TRPCError's code AND message verbatim. */
async function rejectsWith(p: Promise<unknown>, code: string, message: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => {
    if (!(e instanceof TRPCError)) throw new Error(`expected a TRPCError, got ${String(e)}`)
    expect({ code: e.code, message: e.message }).toEqual({ code, message })
    return true
  })
}

// ---------------------------------------------------------------------------
// A1 — SENDER STAMPING. ADR 3 D7, already implemented: the sender comes from
// ctx.capability and client input never contributes sender fields (the
// mailIdentity pattern). This is an INVARIANT test: it must survive POD-728
// unchanged.
// ---------------------------------------------------------------------------

describe('the sender is stamped from the capability, never from the payload (A1)', () => {
  it('ignores every sender-shaped field a client smuggles into the send payload', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    const target = await h.createIssue({ title: 'target' })
    h.put({ sessionId: asSessionId('sTarget'), issueId: target.id, phase: 'idle' })

    const r = (await h.gate.dispatch(h.agentCap(mine.id, asSessionId('sMine')), true, 'send', {
      to: 'sTarget',
      body: 'x',
      // All of this is a lie the client is telling. None of it may be read.
      from: 'operator',
      fromKind: 'operator',
      fromSession: asSessionId('sVictim'),
      fromIssue: target.id,
      sender: { kind: 'operator' },
    })) as { id: string }

    const row = (await h.svc.message(r.id))!
    expect({
      fromKind: row.fromKind,
      fromIssue: row.fromIssue,
      fromSession: row.fromSession,
    }).toEqual({
      fromKind: 'agent',
      fromIssue: mine.id,
      fromSession: asSessionId('sMine'),
    })
    // fromName belongs to system senders only; an agent leaves it unset.
    expect(row.fromName ?? null).toBeNull()
    // And the body is delivered ENVELOPED (an agent), not unwrapped: the client
    // could not promote itself to the operator's byte-faithful path either.
    expect(h.pushes[0]!.text).toContain(`[podium message ${row.id} ·`)
  })

  it('derives the sender principal from the capability scope, and never mistakes an issueless agent for the operator', () => {
    // A PERSON is the operator (POD-6288): no human carries scope `all` any
    // more, and a legacy `all` held by an agent session stamps as that agent.
    expect(senderFromCapability(OPERATOR)).toEqual({ kind: 'operator' })
    expect(
      senderFromCapability({ scope: { kind: 'all' }, actorSessionId: asSessionId('s1') }),
    ).toEqual({
      kind: 'agent',
      sessionId: asSessionId('s1'),
    })
    // "unwrapped = the human" is an invariant the receiver's prime rules trust,
    // so an ISSUELESS agent session (scope 'none' + actorSessionId) must stamp as
    // an AGENT — enveloped, peer-clamped, cooldown-subject — never the operator.
    expect(
      senderFromCapability({ scope: { kind: 'none' }, actorSessionId: asSessionId('s1') }),
    ).toEqual({
      kind: 'agent',
      sessionId: asSessionId('s1'),
    })
    expect(senderFromCapability({ scope: { kind: 'none' } })).toEqual({ kind: 'agent' })
    expect(
      senderFromCapability({
        scope: { kind: 'subtree', rootId: asIssueId('iss_a') },
        actorSessionId: asSessionId('s1'),
      }),
    ).toEqual({ kind: 'agent', issueId: 'iss_a', sessionId: asSessionId('s1') })
    // A subtree scope with no rootId cannot claim an issue.
    // The scope literal is DELIBERATELY malformed — a subtree arm with no rootId,
    // which `IssueScope` makes unrepresentable. The cast is the point of the test:
    // it pins the RUNTIME behaviour for a value the types now forbid, so the guard
    // survives if something ever produces one (POD-362 composed this parameter;
    // before that the service restated the scope shape and accepted this freely).
    const malformedSubtree = { kind: 'subtree' } as unknown as IssueScope
    expect(
      senderFromCapability({ scope: malformedSubtree, actorSessionId: asSessionId('s1') }),
    ).toEqual({
      kind: 'agent',
      sessionId: asSessionId('s1'),
    })
  })
})

describe('queued message retraction', () => {
  it('lets the exact sender cancel a queued row and refuses its recipient', async () => {
    const h = await mailHarness()
    const target = await h.createIssue({ title: 'target' })
    h.put({ sessionId: asSessionId('sTarget'), issueId: target.id, status: 'hibernated' })

    const sent = (await h.gate.dispatch(OPERATOR, undefined, 'send', {
      to: 'sTarget',
      body: 'hold this',
      lifecycle: 'wake',
    })) as { id: string }

    await expect(
      Promise.resolve().then(
        async () =>
          await h.gate.dispatch(
            h.agentCap(target.id, asSessionId('sTarget')),
            undefined,
            'cancel',
            { id: sent.id },
            'trpc',
          ),
      ),
    ).rejects.toThrow('only the sender of a message may cancel it')

    const cancelled = (await h.gate.dispatch(
      OPERATOR,
      undefined,
      'cancel',
      { id: sent.id },
      'trpc',
    )) as { deliveryStatus: string }
    expect(cancelled.deliveryStatus).toBe('cancelled')
    expect((await h.svc.message(sent.id))?.deliveryStatus).toBe('cancelled')
  })
})

// ---------------------------------------------------------------------------
// A2 — TARGET GATING on send: session-addressed goes through the session-target
// gate; issue-addressed goes through checkIssueAccess(write) against the
// RESOLVED target issue.
// ---------------------------------------------------------------------------

describe('target gating on send (A2)', () => {
  it('gates an issue-addressed send on write access to the RESOLVED issue, and takes --outside-scope as the confirmation', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    const theirs = await h.createIssue({ title: 'theirs' })
    h.put({ sessionId: asSessionId('sTheirs'), issueId: theirs.id, phase: 'idle' })
    const cap = h.agentCap(mine.id, asSessionId('sMine'))

    await rejectsWith(
      h.gate.dispatch(cap, undefined, 'send', { to: `#${theirs.seq}`, body: 'x' }),
      'PRECONDITION_FAILED',
      `issue ${theirs.id} is outside your subtree; re-run with --outside-scope to confirm`,
    )
    // Nothing was sent: the gate runs before the substrate.
    expect(await h.svc.ledger({ issueId: theirs.id })).toEqual([])

    const ok = (await h.gate.dispatch(cap, true, 'send', {
      to: `#${theirs.seq}`,
      body: 'x',
    })) as { ok: boolean }
    expect(ok.ok).toBe(true)
  })

  it('--outside-scope crosses SCOPE ONLY — it never elevates the clamp matrix', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    const theirs = await h.createIssue({ title: 'theirs' })
    h.put({ sessionId: asSessionId('sTheirs'), issueId: theirs.id, phase: 'working' })

    const r = (await h.gate.dispatch(h.agentCap(mine.id, asSessionId('sMine')), true, 'send', {
      to: 'sTheirs',
      body: 'x',
      urgency: 'interrupt',
      lifecycle: 'wake',
    })) as { urgency: string; clamped?: boolean }
    // Confirmed scope-crossing, still a PEER: capped at next-turn.
    expect(r).toMatchObject({ urgency: 'next-turn', clamped: true })
  })

  it('routes a session-addressed send through the session-target gate, parent/operator-only when the target has no issue', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    // An issueless session, and a cwd no issue owns.
    h.put({ sessionId: asSessionId('sFree'), cwd: '/elsewhere', phase: 'idle' })
    await expect(
      h.gate.dispatch(h.agentCap(mine.id, asSessionId('sMine')), true, 'send', {
        to: 'sFree',
        body: 'x',
      }),
    ).rejects.toThrow('target session has no issue; only its parent or the operator may message it')

    // The operator may (single-operator artefact: one capability is admin over
    // everything, so "the operator" is the universal fallback authority).
    expect(
      (
        (await h.gate.dispatch(OPERATOR, undefined, 'send', { to: 'sFree', body: 'x' })) as {
          ok: boolean
        }
      ).ok,
    ).toBe(true)

    // ... and so may its PARENT, by spawnedBy provenance alone.
    h.put({
      sessionId: asSessionId('sKid'),
      cwd: '/elsewhere',
      phase: 'idle',
      spawnedBy: 'session:sMine',
    })
    expect(
      (
        (await h.gate.dispatch(h.agentCap(mine.id, asSessionId('sMine')), undefined, 'send', {
          to: 'sKid',
          body: 'x',
        })) as { ok: boolean }
      ).ok,
    ).toBe(true)
  })

  it('puts the spawn-on-wake seam DOWNSTREAM of the same check — a denied cross-subtree wake spawns nothing', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    const theirs = await h.createIssue({ title: 'theirs' })
    await h.setWorktree(theirs.id, '/wt/theirs')
    // No live session on `theirs`: a permitted wake here WOULD reach the spawn seam.
    await rejectsWith(
      h.gate.dispatch(h.agentCap(mine.id, asSessionId('sMine')), undefined, 'send', {
        to: theirs.id,
        body: 'wake up',
        lifecycle: 'wake',
      }),
      'PRECONDITION_FAILED',
      `issue ${theirs.id} is outside your subtree; re-run with --outside-scope to confirm`,
    )
    expect(h.wakeSpawns).toEqual([])

    // Confirmed, the same send reaches the seam — proving the seam really is
    // behind this check and a spawn always required write access to the target.
    await h.gate.dispatch(h.agentCap(mine.id, asSessionId('sMine')), true, 'send', {
      to: theirs.id,
      body: 'wake up',
      lifecycle: 'wake',
    })
    expect(h.wakeSpawns).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// A3 — THE THREE ERROR CASES, verbatim. POD-728 must make the unknown id and
// the out-of-scope id INDISTINGUISHABLE (the consistent-error rule in §3.1.5):
// divergent errors make the send path an existence oracle. Today they differ,
// and this test records the divergence IN THE ASSERTION so the convergence is a
// deliberate, documented change rather than a silent one.
// ---------------------------------------------------------------------------

describe('unknown vs out-of-scope vs in-scope target (A3)', () => {
  it('DIVERGES today: an unknown id succeeds-then-dead-letters while an out-of-scope id throws PRECONDITION_FAILED', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    const theirs = await h.createIssue({ title: 'theirs' })
    h.put({ sessionId: asSessionId('sMine'), issueId: mine.id, phase: 'idle' })
    const cap = h.agentCap(mine.id, asSessionId('sMine2'))

    // (1) UNKNOWN id. `resolveRef` returns an unresolvable ref unchanged and
    // checkIssueAccess skips the scope gate for a target it cannot find, so the
    // send SUCCEEDS at the RPC layer and the message dead-letters at delivery.
    // No error, no code — the caller learns the id does not exist.
    const unknown = (await h.gate.dispatch(cap, undefined, 'send', {
      to: 'iss_does_not_exist',
      body: 'x',
    })) as { ok: boolean; disposition: string; reason?: string }
    expect(unknown).toMatchObject({
      ok: false,
      disposition: 'dead_letter',
      reason: 'dead-lettered: issue no longer exists',
    })
    // A nonexistent SEQ behaves the same way.
    const unknownSeq = (await h.gate.dispatch(cap, undefined, 'send', {
      to: '#99999',
      body: 'x',
    })) as { disposition: string }
    expect(unknownSeq.disposition).toBe('dead_letter')

    // (2) EXISTS but OUTSIDE the caller's scope: a throw that NAMES the issue id.
    let outOfScope: TRPCError | null = null
    try {
      await h.gate.dispatch(cap, undefined, 'send', { to: theirs.id, body: 'x' })
    } catch (e) {
      outOfScope = e as TRPCError
    }
    expect(outOfScope).toBeInstanceOf(TRPCError)
    expect({ code: outOfScope!.code, message: outOfScope!.message }).toEqual({
      code: 'PRECONDITION_FAILED',
      message: `issue ${theirs.id} is outside your subtree; re-run with --outside-scope to confirm`,
    })

    // (3) EXISTS and IN scope: plain success.
    const inScope = (await h.gate.dispatch(cap, undefined, 'send', {
      to: mine.id,
      body: 'x',
    })) as { ok: boolean }
    expect(inScope.ok).toBe(true)

    // THE DIVERGENCE ITSELF, asserted as today's behaviour: an unknown id and an
    // out-of-scope id are distinguishable, and the out-of-scope error even leaks
    // the internal issue id. POD-728 must collapse these two into one identical
    // response; when it does, THIS assertion is what has to change, on purpose.
    expect(typeof unknown.disposition).toBe('string')
    expect(outOfScope!.message).toContain(theirs.id)
  })

  it('never writes a legacy mirror row for an unresolvable ref (#463 belt-and-braces)', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    const r = (await h.gate.dispatch(h.agentCap(mine.id, asSessionId('sMine')), undefined, 'send', {
      to: 'iss_nope',
      body: 'x',
    })) as { id: string }
    // The mirror insert would raise a raw SQLite FOREIGN KEY error; the guard
    // makes it an undeliverable message instead.
    expect(await h.store.issues.getIssueMessage(r.id)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// A4 — INBOX SCOPE ARITHMETIC: three arms, and peek is NOT consume.
// ---------------------------------------------------------------------------

describe('inbox scope arithmetic — own consumes, in-scope peeks do not (A4)', () => {
  it('consumes only the caller’s OWN issue box', async () => {
    const h = await mailHarness()
    const own = await h.createIssue({ title: 'own' })
    await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: own.id }, body: 'for you' },
    )

    const rows = (await h.gate.dispatch(
      h.agentCap(own.id, asSessionId('sMe')),
      undefined,
      'inbox',
      {
        issue: own.id,
      },
    )) as { id: string; deliveryStatus: string; readAt: string | null }[]
    // Read from its inbox: confirmed, with the read stamped.
    expect(rows.map((m) => [m.deliveryStatus, m.readAt !== null])).toEqual([['confirmed', true]])
    expect((await h.svc.message(rows[0]!.id))!).toMatchObject({
      deliveryStatus: 'confirmed',
      deliveredTo: 'sMe',
    })
  })

  it('returns a DESCENDANT issue’s box unfiltered but does NOT consume it (a peek is not a consume)', async () => {
    const h = await mailHarness()
    const parent = await h.createIssue({ title: 'parent' })
    const child = await h.createIssue({ title: 'child', parentId: parent.id })
    // Traffic between two OTHER principals, in the child's box.
    const other = await h.createIssue({ title: 'other' })
    const foreign = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: other.id, sessionId: asSessionId('sOther') },
      { to: { kind: 'issue', id: child.id }, body: 'not for the parent' },
    )

    const rows = (await h.gate.dispatch(
      h.agentCap(parent.id, asSessionId('sParent')),
      undefined,
      'inbox',
      {
        issue: child.id,
      },
    )) as { id: string; body: string; deliveryStatus: string }[]
    // In scope (the peeked issue's ancestors include the caller's subtree root):
    // the body comes back UNFILTERED even though the caller neither sent nor
    // received it. SINGLE-OPERATOR — §3.1.5 revisits who may read whose
    // traffic once principals are people.
    expect(rows.map((m) => m.body)).toEqual(['not for the parent'])
    // And it is NOT consumed: still queued for its real recipient.
    expect((await h.svc.message(foreign.message.id))!.deliveryStatus).toBe('stored')
    expect(rows[0]!.deliveryStatus).toBe('stored')
  })

  it('filters an OUT-OF-SCOPE peek down to rows the caller could mayView', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    const unrelated = await h.createIssue({ title: 'unrelated' })
    const third = await h.createIssue({ title: 'third' })
    // (a) traffic between two other principals — invisible.
    await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: third.id, sessionId: asSessionId('sThird') },
      { to: { kind: 'issue', id: unrelated.id }, body: 'private' },
    )
    // (b) something the caller itself SENT there — visible (the sender may re-read).
    const own = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: mine.id, sessionId: asSessionId('sMine') },
      { to: { kind: 'issue', id: unrelated.id }, body: 'mine to see' },
    )

    const rows = (await h.gate.dispatch(
      h.agentCap(mine.id, asSessionId('sMine')),
      undefined,
      'inbox',
      {
        issue: unrelated.id,
      },
    )) as { id: string; body: string }[]
    expect(rows.map((m) => m.body)).toEqual(['mine to see'])
    expect(rows[0]!.id).toBe(own.message.id)
    // A peek never consumes outside the caller's own box either.
    expect((await h.svc.message(own.message.id))!.deliveryStatus).not.toBe('confirmed')
  })

  it('consumes the caller’s OWN principals on a bare inbox, and refuses a caller with no mailbox', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: mine.id }, body: 'issue mail' },
    )
    const rows = (await h.gate.dispatch(
      h.agentCap(mine.id, asSessionId('sMe')),
      undefined,
      'inbox',
      {},
    )) as {
      deliveryStatus: string
      readAt: string | null
    }[]
    expect(rows.map((m) => [m.deliveryStatus, m.readAt !== null])).toEqual([['confirmed', true]])

    const noMailbox: Capability = {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'none' },
      actorUser: firstAdminMemberId(),
      onBehalfOf: firstAdminMemberId(),
    }
    await expect(h.gate.dispatch(noMailbox, undefined, 'inbox', {})).rejects.toThrow(
      'no mailbox bound to this caller',
    )
  })
})

// ---------------------------------------------------------------------------
// A5 — the read surfaces' authz: show / status / reply / dismiss / ledger.
// ---------------------------------------------------------------------------

describe('read-surface and reply authz (A5)', () => {
  // EDITED BY POD-728, and this pin anticipated the edit: it read "POD-728
  // reclassifies this (own traffic for a member, cross-user at admin grade) —
  // this pin is what proves the reclassification happened."
  //
  // THE DECISION IT IMPLEMENTS: `mail.ledger`'s exposure classification in
  // packages/commands/src/mail/contracts.ts. `operator` was one person when
  // "operator surface" was written; readiness §3.2 requires every role-level
  // attribution to name a person, so the gate splits along ADR 3 Amendment 1
  // D15's line — the role floor says a member may ATTEMPT the query, the row
  // gate says which rows come back. It stays a QUERY either way.
  it('gives a member their OWN ledger traffic and reserves cross-user rows for admin grade', async () => {
    const h = await mailHarness()
    const mine = await h.createIssue({ title: 'mine' })
    const theirs = await h.createIssue({ title: 'theirs' })
    await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: mine.id }, body: 'x' },
    )
    // THE COUNTERFACTUAL: traffic in a box the member is not a party to. Without
    // this row the filtered result and the unfiltered one are the same list and
    // the assertion below would pass on a ledger that filtered nothing.
    await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: theirs.id }, body: 'not yours' },
    )

    const member = h.agentCap(mine.id, asSessionId('sMe'))
    // No longer a refusal: a member may read the ledger, and gets their own row.
    const own = (await h.gate.dispatch(member, undefined, 'ledger', {
      issueId: mine.id,
    })) as { body: string }[]
    expect(own.map((r) => r.body)).toEqual(['x'])

    // The other issue's traffic is NOT theirs to read, and the refusal is an
    // empty page rather than an error — a distinguishable refusal would confirm
    // that the issue exists (the contract's errorConsistency clause).
    expect(await h.gate.dispatch(member, undefined, 'ledger', { issueId: theirs.id })).toEqual([])
    // ADMIN GRADE gets the cross-user projection: the SAME query, a row back.
    // This is the counterfactual — without it, "member sees []" would also pass
    // against a ledger that returned nothing to anyone.
    const cross = (await h.gate.dispatch(OPERATOR, undefined, 'ledger', {
      issueId: theirs.id,
    })) as { body: string }[]
    expect(cross.map((r) => r.body)).toEqual(['not yours'])

    // An UNFILTERED ledger query still returns nothing at all — "no filter" is
    // not "everything", so there is no accidental firehose behind either grade.
    expect(await h.gate.dispatch(OPERATOR, undefined, 'ledger', {})).toEqual([])
    expect(await h.gate.dispatch(member, undefined, 'ledger', {})).toEqual([])
    const rows = (await h.gate.dispatch(OPERATOR, undefined, 'ledger', {
      issueId: mine.id,
    })) as unknown[]
    expect(rows).toHaveLength(1)
  })

  it('lets only the recipient (or the operator) reply, and never consumes queued status on show', async () => {
    const h = await mailHarness()
    const from = await h.createIssue({ title: 'from' })
    const to = await h.createIssue({ title: 'to' })
    const bystander = await h.createIssue({ title: 'bystander' })
    h.put({ sessionId: asSessionId('sFrom'), issueId: from.id, phase: 'idle' })
    h.put({ sessionId: asSessionId('sTo'), issueId: to.id, phase: 'idle' })
    const original = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: from.id, sessionId: asSessionId('sFrom') },
      { to: { kind: 'session', id: 'sTo' }, body: 'q', urgency: 'next-turn' },
    )
    const oid = original.message.id

    await expect(
      h.gate.dispatch(h.agentCap(bystander.id, asSessionId('sBy')), undefined, 'reply', {
        id: oid,
        body: 'no',
      }),
    ).rejects.toThrow('only the recipient of a message may reply to it')
    await expect(
      h.gate.dispatch(h.agentCap(bystander.id, asSessionId('sBy')), undefined, 'show', { id: oid }),
    ).rejects.toThrow('not allowed to view a message you neither sent nor received')
    await expect(
      h.gate.dispatch(h.agentCap(bystander.id, asSessionId('sBy')), undefined, 'dismiss', {
        id: oid,
      }),
    ).rejects.toThrow('only the recipient of a message may dismiss it')
    await expect(h.gate.dispatch(OPERATOR, undefined, 'show', { id: 'msg_nope' })).rejects.toThrow(
      'unknown message msg_nope',
    )

    // `show` is a pure read: the SENDER may re-read what it sent, and neither
    // read consumes the row.
    const shown = (await h.gate.dispatch(
      h.agentCap(from.id, asSessionId('sFrom')),
      undefined,
      'show',
      {
        id: oid,
      },
    )) as { deliveryStatus: string }
    expect(shown.deliveryStatus).toBe('dispatched')
    expect((await h.svc.message(oid))!.deliveryStatus).toBe('dispatched')

    // The recipient may reply; so may the operator. The reply names who it
    // went to, as the wire labels the original's sender (POD-2146).
    const sender = (await h.gate.dispatch(OPERATOR, undefined, 'show', { id: oid })) as {
      from: string
    }
    expect(sender.from).toMatch(/^issue:/)
    expect(
      await h.gate.dispatch(h.agentCap(to.id, asSessionId('sTo')), undefined, 'reply', {
        id: oid,
        body: 'yes',
      }),
    ).toMatchObject({ ok: true, to: sender.from })
  })

  it('dismisses a recipient-owned message straight to `read` without opening the inbox', async () => {
    const h = await mailHarness()
    const to = await h.createIssue({ title: 'to' })
    h.put({ sessionId: asSessionId('sTo'), issueId: to.id, phase: 'idle' })
    const r = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: to.id }, body: 'x' },
    )
    const wire = (await h.gate.dispatch(
      h.agentCap(to.id, asSessionId('sTo')),
      undefined,
      'dismiss',
      {
        id: r.message.id,
      },
    )) as { deliveryStatus: string; readAt: string | null }
    expect(wire.deliveryStatus).toBe('confirmed')
    expect(wire.readAt).toBe(h.now())
  })

  it('returns pendingReminders only for the CALLING session, and nothing for a session-less caller', async () => {
    const h = await mailHarness()
    const iss = await h.createIssue({ title: 'target' })
    h.put({ sessionId: asSessionId('s1'), issueId: iss.id, phase: 'idle' })
    const sent = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'session', id: 's1' }, body: 'answer me', expectsResponse: true },
    )
    // Delivered once the session's daemon takes it.
    await h.svc.onQueuedInputApplied(sent.message.id, asSessionId('s1'))
    expect(await h.gate.dispatch(OPERATOR, undefined, 'pendingReminders', {})).toEqual([])
    expect(
      await h.gate.dispatch(
        h.agentCap(iss.id, asSessionId('s1')),
        undefined,
        'pendingReminders',
        {},
      ),
    ).toEqual([{ id: expect.any(String), from: 'operator', body: 'answer me' }])
  })
})

// ---------------------------------------------------------------------------
// A6 — THE OPERATOR PRINCIPAL CLASS, end to end. POD-728 dissolves this class
// into named people, and every behaviour below is a decision point: which of
// them survives per-user? Each is pinned as its own assertion so the answer
// shows up in the diff.
// ---------------------------------------------------------------------------

describe('the operator principal class (A6)', () => {
  it('is exempt from the wake cooldown, and the sweep does not brake it either', async () => {
    const h = await mailHarness()
    const iss = await h.createIssue({ title: 'sleeper' })
    h.put({ sessionId: asSessionId('s1'), issueId: iss.id, status: 'hibernated' })
    const to = { kind: 'session' as const, id: 's1' }

    // Three wakes back to back, no clock movement: all keep `wake`. An agent
    // sender would be clamped on the second (see the D5 cooldown pin).
    for (const body of ['1', '2', '3']) {
      const r = await h.svc.send(
        messageTestWriter(),
        { kind: 'operator' },
        { to, body, lifecycle: 'wake' },
      )
      expect(r.message.lifecycle).toBe('wake')
      expect(r.message.clampedFrom).toBeNull()
    }
    // recordWake RETURNS EARLY for an operator: no durable cooldown row is
    // written at all. The key also shows senderKey collapsing every operator to
    // the literal string 'operator' (see the senderKey pin below).
    expect(await h.store.messages.getWakeCooldown(`operator|${iss.id}`)).toBeNull()

    // And the sweep does not brake an operator wake: a still-queued operator
    // wake is re-attempted whatever the cooldown window says.
    h.transport.ok = false
    const queuedWake = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to, body: '4', lifecycle: 'wake' },
    )
    const before = h.pushes.length
    await h.runDelivery()
    expect(h.pushes.length).toBeGreaterThan(before)
    expect((await h.svc.message(queuedWake.message.id))!.deliveryStatus).toBe('stored')
  })

  it('renders the labels as "the operator" on both sides', async () => {
    const h = await mailHarness()
    const iss = await h.createIssue({ title: 'target' })
    h.put({ sessionId: asSessionId('s1'), issueId: iss.id, phase: 'idle' })
    // fromLabel: only reachable through the ONE framed operator case, a question.
    const q = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'session', id: 's1' }, body: 'q', kind: 'question' },
    )
    expect(h.pushes[0]!.text).toContain('· from the operator · to your session ·')
    expect(q.message.kind).toBe('question')

    // toLabel: an operator-ADDRESSED row is never pushed (see the queueing pin),
    // so render it directly — the label is "the operator".
    const escalation = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: iss.id, sessionId: asSessionId('s1') },
      { to: { kind: 'operator' }, body: 'help' },
    )
    expect(await h.svc.renderFor(escalation.message)).toBe(
      `[podium message ${escalation.message.id} · from issue:REP-${iss.seq} · to the operator · ` +
        `reply: podium mail reply ${escalation.message.id}]\nhelp\n` +
        `[end podium message ${escalation.message.id}]`,
    )
  })

  it('keeps a toKind:operator row queued for UI pickup, skipped by both attemptDelivery and the sweep', async () => {
    const h = await mailHarness()
    const iss = await h.createIssue({ title: 'escalating' })
    h.put({ sessionId: asSessionId('s1'), issueId: iss.id, phase: 'idle' })
    const r = await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: iss.id, sessionId: asSessionId('s1') },
      { to: { kind: 'operator' }, body: 'human, please look' },
    )
    // Its "delivery" is the operator reading their inbox, not a black hole.
    expect(r).toMatchObject({ ok: true, queued: true, disposition: 'queued' })
    expect(h.pushes).toEqual([])
    h.advance(WAKE_COOLDOWN_MS * 10)
    await h.runDelivery()
    expect(h.pushes).toEqual([])
    expect((await h.svc.message(r.message.id))!.deliveryStatus).toBe('stored')
    // An inbox read does NOT consume an operator-addressed row either.
    await h.svc.readInbox(messageTestWriter(), [{ kind: 'operator' }], { consume: null })
    expect((await h.svc.message(r.message.id))!.deliveryStatus).toBe('stored')
  })

  it('falls back to kind operator in replyTarget for superagent, operator and system senders', async () => {
    const h = await mailHarness()
    const iss = await h.createIssue({ title: 'target' })
    const rows: MessageRow[] = await Promise.all(
      (['superagent', 'operator', 'system'] as const).map(
        async (fromKind) =>
          (
            await h.svc.send(
              messageTestWriter(),
              fromKind === 'system' ? { kind: 'system', name: 'steward' } : { kind: fromKind },
              { to: { kind: 'issue', id: iss.id }, body: fromKind },
            )
          ).message,
      ),
    )
    for (const row of rows) {
      // SINGLE-OPERATOR: every non-agent sender's replies land in the
      // ONE operator box. §3.1.6 S1/S2/S3 make the superagent and attention
      // routing per-user, so POD-728 must decide whose box these go to.
      expect(await h.svc.replyTarget(row)).toEqual({ kind: 'operator' })
    }
  })

  it('keys superagent cooldowns by their accountable user', async () => {
    const h = await mailHarness()
    const iss = await h.createIssue({ title: 'sleeper' })
    h.put({ sessionId: asSessionId('s1'), issueId: iss.id, status: 'hibernated' })
    const to = { kind: 'session' as const, id: 's1' }

    const first = await h.svc.send(
      messageTestWriter(),
      { kind: 'superagent' },
      { to, body: '1', lifecycle: 'wake' },
    )
    expect(first.message.lifecycle).toBe('wake')
    // Superagent automation is private per owner, so its unattended-wake brake
    // is keyed by that accountable user rather than shared across the instance.
    expect(
      await h.store.messages.getWakeCooldown(`superagent:${firstAdminMemberId()}|${iss.id}`),
    ).toBe(h.now())
    const second = await h.svc.send(
      messageTestWriter(),
      { kind: 'superagent' },
      { to, body: '2', lifecycle: 'wake' },
    )
    expect(second.message.lifecycle).toBe('wait')
    expect(JSON.parse(second.message.clampedFrom!).reasons).toEqual([
      'wake cooldown (1 per 10min per sender+issue)',
    ])
    // An agent sender, by contrast, is keyed per session.
    expect(await h.store.messages.getWakeCooldown(`agent:s1|${iss.id}`)).toBeNull()
  })

  it('collapses every operator to one principal for the responds-to-request check', async () => {
    const h = await mailHarness()
    const iss = await h.createIssue({ title: 'target' })
    h.put({ sessionId: asSessionId('s1'), issueId: iss.id, phase: 'idle' })
    // An operator asks for a response...
    const asked = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'session', id: 's1' }, body: 'reply please', expectsResponse: true },
    )
    // ... and "another" operator replies in-thread. senderKey collapses BOTH to
    // the literal string 'operator', so this reads as the requester answering
    // its own request and does NOT satisfy it. SINGLE-OPERATOR: with
    // named people (§3.2 attribution) these are two different principals and one
    // of them genuinely IS the answer.
    await h.svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      {
        to: { kind: 'session', id: 's1' },
        kind: 'message',
        inReplyTo: asked.message.id,
        body: 'answering as a different human',
      },
    )
    expect((await h.svc.message(asked.message.id))!.ackedBy).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// A7 — the LEGACY RAW REF reply regression class (POD-463): rows migrated by
// 016 hold `issue:#N` in from_issue. A reply must resolve it, and must never
// hand an unresolvable ref to the issue_messages mirror's foreign key.
// ---------------------------------------------------------------------------

describe('reply to a legacy raw-ref sender (A7, POD-463)', () => {
  const legacyRow = async (
    h: Awaited<ReturnType<typeof mailHarness>>,
    fromIssue: string,
    fromSession: string | null,
  ): Promise<MessageRow> => {
    const row: MessageRow = {
      id: `msg_legacy_${fromIssue.replace(/\W/g, '')}_${fromSession ?? 'none'}`,
      threadId: asThreadId('thr_legacy'),
      inReplyTo: null,
      fromKind: 'agent',
      fromSession: fromSession === null ? null : asSessionId(fromSession),
      fromName: null,
      // The migrated shape: a REF STRING where an id belongs.
      fromIssue: asIssueId(fromIssue),
      toKind: 'operator',
      toId: null,
      kind: 'message',
      urgency: 'fyi',
      lifecycle: 'wait',
      body: 'from the old world',
      expiresAt: null,
      createdAt: h.now(),
      deliveryStatus: 'stored',
      deliveredAt: null,
      deliveredTo: null,
      ackedBy: null,
      hop: 0,
      clampedFrom: null,
      remindedAt: null,
      factKey: null,
      factTarget: null,
      expectsResponse: false,
    }
    await h.store.messages.addMessage(fixtureWriteScope(), row)
    return row
  }

  it('resolves a legacy `issue:#N` sender ref to the real issue and mirrors under the real id', async () => {
    const h = await mailHarness()
    const iss = await h.createIssue({ title: 'legacy sender' })
    const original = await legacyRow(h, `issue:#${iss.seq}`, null)
    expect(await h.svc.replyTarget(original)).toEqual({ kind: 'issue', id: iss.id })

    const reply = await h.svc.sendReply(
      messageTestWriter(),
      { kind: 'operator' },
      { inReplyTo: original.id, body: 'ack' },
    )
    expect(reply.message.toId).toBe(iss.id)
    // The legacy mirror row is written under the RESOLVED id, not the ref string.
    expect(await h.store.issues.getIssueMessage(reply.message.id)).toMatchObject({
      issueId: iss.id,
    })
  })

  it('falls through to the sender SESSION when the legacy ref does not resolve', async () => {
    const h = await mailHarness()
    h.put({ sessionId: asSessionId('sLegacy'), cwd: '/elsewhere', phase: 'idle' })
    // A ref no issue owns. Anything that doesn't resolve must NOT reach the FK.
    const original = await legacyRow(h, 'issue:#99999', 'sLegacy')
    expect(await h.svc.replyTarget(original)).toEqual({ kind: 'session', id: 'sLegacy' })
    const reply = await h.svc.sendReply(
      messageTestWriter(),
      { kind: 'operator' },
      { inReplyTo: original.id, body: 'ack' },
    )
    expect(reply.message).toMatchObject({ toKind: 'session', toId: 'sLegacy' })
    // Session-addressed: no mirror row at all, so no FK to violate.
    expect(await h.store.issues.getIssueMessage(reply.message.id)).toBeNull()
  })

  it('falls back to the operator box when an unresolvable ref has no session either', async () => {
    const h = await mailHarness()
    const original = await legacyRow(h, 'issue:#99999', null)
    expect(await h.svc.replyTarget(original)).toEqual({ kind: 'operator' })
    // The reply lands in the operator box instead of raising a raw SQLite
    // FOREIGN KEY error out of the mirror insert (#463).
    const reply = await h.svc.sendReply(
      messageTestWriter(),
      { kind: 'operator' },
      { inReplyTo: original.id, body: 'ack' },
    )
    expect(reply.message.toKind).toBe('operator')
    expect(await h.store.issues.getIssueMessage(reply.message.id)).toBeNull()
  })

  it('prefers a LIVE sender session over the sender issue, and the issue once that session is gone', async () => {
    const h = await mailHarness()
    const iss = await h.createIssue({ title: 'sender issue' })
    h.put({ sessionId: asSessionId('sAlive'), issueId: iss.id, phase: 'idle' })
    const original = await legacyRow(h, `issue:#${iss.seq}`, 'sAlive')
    expect(await h.svc.replyTarget(original)).toEqual({ kind: 'session', id: 'sAlive' })
    h.sessions.length = 0
    expect(await h.svc.replyTarget(original)).toEqual({ kind: 'issue', id: iss.id })
  })
})
