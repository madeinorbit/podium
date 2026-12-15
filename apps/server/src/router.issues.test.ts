import { asIssueId, asSessionId, subscriptionRowIdOf } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { firstAdminMemberId } from './command-principal'
import type { Capability } from './issue-authz'
import { composedLedgerOf } from './ledger-composition'
import { SessionRegistry } from './live/relay'
import { issueRegistry } from './modules/issues/registry'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { OPERATOR, permissiveFixturePrincipal } from './test-support/capabilities'
import { attachHostDaemon } from './test-support/host-daemon'
import { requestPartsOf } from './test-support/request-parts'
import { seedMailboxRow } from './test-support/seed-issue-mail'
import { seedRows } from './test-support/seed-rows'
import { seedSessionRow } from './test-support/session-row-seed'

/** Issues are placed under a machine that REPORTED their repo (2b803efb5): the host reports `/r`. */
async function reportRepo(registry: SessionRegistry): Promise<void> {
  await registry.sessionStore.repos.addRepo('/r', registry.sessionStore.hostMachine!.id)
}

describe('draft cleanup on the attachment command', () => {
  it('attaches the last draft session and removes the draft under the command provenance', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      await reportRepo(registry)
      const store = registry.sessionStore
      const writer = registry.issues.reports.store.serverWriter
      const draft = await registry.issues.attention.createDraftFor(writer, '/r')
      const target = await registry.issues.crud.create(writer, {
        repoPath: '/r',
        title: 'Named work',
        startNow: false,
      })
      const sessionId = asSessionId('draft-session')
      await seedRows(store, () =>
        seedSessionRow(store, fixtureWriteScope(), {
          id: sessionId,
          ownerUserId: firstAdminMemberId(),
          agentKind: 'claude-code',
          cwd: '/r',
          title: 'Draft session',
          name: null,
          machineId: store.hostMachine!.id,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'exited',
          exitCode: 0,
          durableLabel: 'podium-draft-session',
          createdAt: '2026-12-01T00:00:00.000Z',
          lastActiveAt: '2026-12-01T00:00:00.000Z',
          lastResumedAt: null,
          archived: false,
          workState: null,
          issueId: draft.id,
        }),
      )
      const caller = appRouter.createCaller({
        ...requestPartsOf(registry),
        capability: OPERATOR,
        principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
          parentSessionOf: () => undefined,
        }),
      })
      const ledger = composedLedgerOf(store)!.ledger
      const cursor = await ledger.cursor()
      const mutationId = 'attach-last-draft-session'
      const result = await caller.sync.submit({
        mutationId,
        command: 'issues.attachSession',
        version: 1,
        input: { sessionId, targetId: target.id },
      })

      expect(result).toMatchObject({ outcome: 'applied' })
      expect((await store.sessions.getSession(sessionId))?.issueId).toBe(target.id)
      expect(await store.issues.getIssue(draft.id)).toBeNull()
      const events = await store.events.listEventsSince(0, {
        kinds: ['issue.session_attached'],
        subject: target.id,
      })
      expect(events).toHaveLength(1)
      expect(events[0]?.payload).toMatchObject({ sessionId, from: draft.id })
      const changes = (await ledger.changesSince(cursor))!
      expect(changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ entity: 'session', id: sessionId, mutationId }),
          expect.objectContaining({ entity: 'issueCore', id: draft.id, op: 'remove', mutationId }),
        ]),
      )
    } finally {
      await registry.dispose()
    }
  })
})

function inputSchema(path: string) {
  // tRPC stores the parsed input parser on the procedure's _def.
  const proc = (appRouter as any)._def.procedures[path]
  return proc._def.inputs[0]
}

describe('issues router inputs (P1)', () => {
  it('create accepts priority/type/labels/parentId', () => {
    const parsed = inputSchema('issues.create').parse({
      repoPath: '/r',
      title: 'A',
      startNow: false,
      priority: 0,
      type: 'decision',
      labels: ['ui'],
      parentId: 'iss_e',
    })
    expect(parsed.priority).toBe(0)
    expect(parsed.type).toBe('decision')
  })

  it('depAdd requires fromId + toId', () => {
    expect(() => inputSchema('issues.depAdd').parse({ fromId: 'a' })).toThrow()
    expect(inputSchema('issues.depAdd').parse({ fromId: 'a', toId: 'b' }).type).toBeUndefined()
  })

  it('depAdd accepts only the fixed dependency types (POD-6100)', () => {
    for (const type of ['blocked-by', 'related', 'discovered-from', 'supersedes', 'duplicates'])
      expect(inputSchema('issues.depAdd').parse({ fromId: 'a', toId: 'b', type }).type).toBe(type)
    for (const type of ['blocks', 'waits-on', 'duplicate', 'parent-child', 'tracks'])
      expect(
        () => inputSchema('issues.depAdd').parse({ fromId: 'a', toId: 'b', type }),
        type,
      ).toThrow()
  })

  // POD-1342: the CLI's truncation footer tells the reader to raise these, so
  // they have to survive the wire — an id-only input would strip them silently.
  it('tree accepts the raisable depth/node caps and rejects out-of-range ones', () => {
    const schema = inputSchema('issues.tree')
    expect(schema.parse({ id: 'a' })).toEqual({ id: 'a' })
    expect(schema.parse({ id: 'a', maxDepth: 6, maxNodes: 400 })).toEqual({
      id: 'a',
      maxDepth: 6,
      maxNodes: 400,
    })
    expect(() => schema.parse({ id: 'a', maxNodes: 0 })).toThrow()
    expect(() => schema.parse({ id: 'a', maxDepth: 21 })).toThrow()
  })

  it('close accepts an optional reason', () => {
    expect(inputSchema('issues.close').parse({ id: 'a' }).id).toBe('a')
    expect(inputSchema('issues.close').parse({ id: 'a', reason: 'duplicate' }).reason).toBe(
      'duplicate',
    )
  })
})

// Subtree-scope enforcement in the issues middleware (P1a). Reuses the caller/registry
// pattern from issue-authz-gate.test.ts: an in-memory :memory: SessionRegistry, with

// an OPERATOR caller — A (a subtree root) and B (unrelated) — then constrained callers
// exercise the scope gate. overrideScope is optional on Context; scoped callers pass it.
describe('issues.* subtree scope (P1a)', () => {
  const registries: SessionRegistry[] = []
  let registry: SessionRegistry
  let A: { id: string; title: string }
  let B: { id: string; title: string }

  beforeEach(async () => {
    registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    registries.push(registry)
    await reportRepo(registry)
    const setup = appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })
    A = await setup.issues.create({ repoPath: '/r', title: 'epic root', startNow: false })
    B = await setup.issues.create({ repoPath: '/r', title: 'unrelated', startNow: false })
  })

  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  const callerWith = (rawCapability: Capability, overrideScope = false) => {
    const capability: Capability =
      rawCapability.scope.kind === 'subtree'
        ? {
            ...rawCapability,
            actorUser: rawCapability.actorUser ?? firstAdminMemberId(),
            onBehalfOf: rawCapability.onBehalfOf ?? firstAdminMemberId(),
          }
        : {
            ...rawCapability,
            actorUser: rawCapability.actorUser ?? firstAdminMemberId(),
            onBehalfOf: rawCapability.onBehalfOf ?? firstAdminMemberId(),
          }
    return appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, capability, {
        parentSessionOf: () => undefined,
      }),
      overrideScope,
    })
  }

  // POD-1342: the schema accepting the caps is not enough — the handler has to
  // forward them, and the payload has to echo which caps it actually applied.
  it('tree forwards the raised caps to the service and echoes them back', async () => {
    const c = appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })
    for (let i = 0; i < 4; i++)
      await c.issues.create({ repoPath: '/r', title: `k${i}`, parentId: A.id, startNow: false })
    const capped = await c.issues.tree({ id: A.id, maxNodes: 3 })
    expect(capped.totalNodes).toBe(3)
    expect(capped.omitted).toBe(2)
    expect(capped.maxNodes).toBe(3)
    const whole = await c.issues.tree({ id: A.id })
    expect(whole.totalNodes).toBe(5)
    expect(whole.omitted).toBe(0)
    expect(whole.maxNodes).toBe(100)
  })

  it('worker may write inside its subtree', async () => {
    const c = callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(A.id) },
    })
    await expect(c.issues.update({ id: A.id, patch: { brief: 'x' } })).resolves.toBeTruthy()
  })

  it('worker writing outside its subtree is rejected until overridden', async () => {
    const c = callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(A.id) },
    })
    await expect(c.issues.update({ id: B.id, patch: { brief: 'x' } })).rejects.toThrow(
      /outside your subtree/,
    )
    const c2 = callerWith(
      {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'worker',
        scope: { kind: 'subtree', rootId: asIssueId(A.id) },
      },
      true,
    )
    await expect(c2.issues.update({ id: B.id, patch: { brief: 'x' } })).resolves.toBeTruthy()
  })

  it('worker may always create and always read', async () => {
    const c = callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(A.id) },
    })
    await expect(
      c.issues.create({ repoPath: '/r', title: 'filed', startNow: false }),
    ).resolves.toBeTruthy()
    await expect(c.issues.get({ id: B.id })).resolves.toBeTruthy()
  })

  it('operator (default) is unaffected', async () => {
    const c = appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })
    await expect(c.issues.update({ id: B.id, patch: { brief: 'x' } })).resolves.toBeTruthy()
  })

  it('setNeedsHuman is scope-gated like other writes', async () => {
    const c = callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(A.id) },
    })
    await expect(c.issues.setNeedsHuman({ id: A.id, question: 'q' })).resolves.toBeTruthy()
    await expect(c.issues.setNeedsHuman({ id: B.id, question: 'q' })).rejects.toThrow(
      /outside your subtree/,
    )
  })

  it('setNeedsHuman accepts structured options; operator may attribute askedBy (issue #53)', async () => {
    const op = appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })
    const w = (await op.issues.setNeedsHuman({
      id: A.id,
      question: 'merge?',
      options: ['Yes', 'No'],
      askedBy: 'sess_asker',
    })) as { humanQuestionOptions?: string[]; humanQuestionAskedBy?: string }
    expect(w.humanQuestionOptions).toEqual(['Yes', 'No'])
    expect(w.humanQuestionAskedBy).toBe('sess_asker')
  })

  it('askedBy is server-authoritative for agents: own session only (issue #53 review)', async () => {
    const worker = (actorSessionId: string) =>
      callerWith({
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'worker',
        scope: { kind: 'subtree', rootId: asIssueId(A.id) },
        actorSessionId: asSessionId(actorSessionId),
      })
    // Spoof: a subtree worker pointing askedBy at an unrelated session is refused
    // outright — otherwise the human's later chip answer would be injected there.
    await expect(
      worker('sess_me').issues.setNeedsHuman({ id: A.id, question: 'q', askedBy: 'sess_victim' }),
    ).rejects.toThrow(/askedBy is server-authoritative/)
    // Legit: explicit own session, or omitted (defaults to the actor session).
    const own = (await worker('sess_me').issues.setNeedsHuman({
      id: A.id,
      question: 'q',
      askedBy: 'sess_me',
    })) as { humanQuestionAskedBy?: string }
    expect(own.humanQuestionAskedBy).toBe('sess_me')
    const defaulted = (await worker('sess_me').issues.setNeedsHuman({
      id: A.id,
      question: 'q2',
    })) as { humanQuestionAskedBy?: string }
    expect(defaulted.humanQuestionAskedBy).toBe('sess_me')
  })

  // Answering is driving the asking session (design §2.3, POD-6283 17082bb365):
  // the gate is that session's owner, not the task subtree, and it is proven in
  // private-sessions.test.ts ('Alice and her agent are refused; Bob's answer is
  // delivered'). What stays here is the delivery rule.
  it('answerQuestion never clears on failed delivery (issue #53)', async () => {
    const c = callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(A.id) },
      actorSessionId: asSessionId('sess_gone'),
    })
    // Asks as itself (server-authoritative default); that session isn't live in
    // this registry, so delivery below must fail and preserve the flag.
    await c.issues.setNeedsHuman({ id: A.id, question: 'merge?' })
    // The answer is a `session.answer` record (POD-6415) whose run re-reads its
    // writer: an agent writer whose session is gone may no longer act, and
    // nothing is delivered.
    await expect(c.issues.answerQuestion({ id: A.id, answer: 'Yes' })).rejects.toThrow(
      /may no longer/,
    )
    // A person answers; the asking session doesn't exist in this registry →
    // delivery fails → the pending question must survive.
    const human = appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })
    await expect(human.issues.answerQuestion({ id: A.id, answer: 'Yes' })).rejects.toThrow(
      /answer not delivered/,
    )
    const w = (await c.issues.get({ id: A.id })) as { needsHuman: boolean }
    expect(w.needsHuman).toBe(true)
  })

  it('issues.prime binds to the capability subtree root', async () => {
    const c = callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(A.id) },
    })
    const out = await c.issues.prime({ repoPath: '/r' })
    expect(out).toContain(A.title)
  })
})

// Per-session capability minting (P1b): the registry derives an agent's capability from the
// cwd its session runs in. A session inside an issue worktree gets a subtree cap rooted at
// that issue; anything else (or an unknown session) gets the most-restricted worker/none.
describe('SessionRegistry.capabilityForSession (P1b)', () => {
  const registries: SessionRegistry[] = []
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  it('capabilityForSession returns subtree cap for a session in an issue worktree, else none', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    registries.push(registry)
    await attachHostDaemon(registry, () => {}, { repos: ['/r'] })
    // create + set worktreePath directly (start() needs a daemon repoOp round-trip).
    const i = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'W',
      startNow: false,
    })
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, i.id, {
      worktreePath: '/r/.worktrees/issue-1-w',
    })
    const wt = (await registry.issues.reports.get(i.id))!.worktreePath as string

    const { sessionId: sid } = await registry.live.sessions.createSession({
      cwd: wt,
      agentKind: 'shell',
    })
    const cap = await registry.live.sessions.capabilityForSession(sid)
    // actorSessionId is stamped so close/unblock events can name their causer (#116).
    expect(cap).toEqual({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: i.id },
      actorSessionId: sid,
      onBehalfOf: firstAdminMemberId(),
    })

    const { sessionId: sid2 } = await registry.live.sessions.createSession({
      cwd: '/unowned',
      agentKind: 'shell',
    })
    expect(await registry.live.sessions.capabilityForSession(sid2)).toEqual({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'none' },
      actorSessionId: sid2,
      onBehalfOf: firstAdminMemberId(),
    })

    // No session behind the id → no actor to name.
    expect(
      await registry.live.sessions.capabilityForSession(asSessionId('no-such-session')),
    ).toEqual({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'none' },
    })
  })
})

// Structural guarantee: the scope gate only runs for defs that carry a `target`
// extractor, so a new write/manage command that mutates an EXISTING issue must
// declare one or it silently escapes the subtree check. The registry replaced
// the PROC_ACTION/SCOPED_TARGET string maps — coverage now reads the defs.
describe('scope-gate coverage (P1b)', () => {
  // Commands that mutate but have NO single existing-issue target (additive / not-an-issue):
  // attachSession is a deliberate exemption: the session re-homes itself onto an
  // issue OUTSIDE its subtree by design (issue-as-workspace), so no scope gate.
  const NO_TARGET = new Set([
    'create',
    'linearSearch',
    'attachSession',
    // mailSend is deliberately cross-scope (append-only mailbox; see the registry) —
    // like create, a write with no EXISTING-target extractor.
    'mailSend',
    // subscription add/remove act on the CALLER's own subscriptions (subscriber =
    // the caller); the source-within-subtree check runs in the handler itself (the
    // input has no single existing-issue target the guard could extract).
    'subscriptionAdd',
    'subscriptionRemove',
    // subscriptionSetEnabled targets a subscription id, not an issue; the
    // own-or-operator check runs in the handler itself.
    'subscriptionSetEnabled',
    // answerQuestion is gated on the ASKING SESSION's owner, decided by the
    // handler (design §2.3, POD-6283 17082bb365); a task target would admit the
    // task's assignee, who must not drive someone else's session.
    'answerQuestion',
  ])

  it('every write/manage command that targets an existing issue is scope-gated', () => {
    const need = Object.entries(issueRegistry.defs)
      .filter(([, d]) => d.action === 'write' || d.action === 'manage')
      .map(([p]) => p)
      .filter((p) => !NO_TARGET.has(p))
    const missing = need.filter(
      (p) => issueRegistry.defs[p as keyof typeof issueRegistry.defs].target === undefined,
    )
    expect(missing).toEqual([])
  })

  // The other half of the completeness pair (#25): every issues.* MUTATION the
  // router actually exposes must carry write/manage authority — a 'read'-tier
  // mutation would silently open a write to viewers. The only exemptions are the
  // documented read-authority bookkeeping mutations. Enumerated from the router
  // itself so the registry and the mounted surface can't drift.
  const READ_AUTHORITY_MUTATIONS = new Set([
    // markRead is a mutation in transport only — reading an issue marks it read,
    // so it deliberately carries 'read' authority (see the registry def comment).
    'markRead',
    // markUnread (#138) is the same read-tracking bookkeeping in reverse — also
    // node-local, never hub-forwarded, 'read' authority only.
    'markUnread',
    // mailInbox mutates (listing consumes unread status) but is authz-wise a read:
    // mailbox bookkeeping on behalf of the reader — viewers may check mail.
    'mailInbox',
    // setTucked (POD-333) is sidebar curation performed while READING the board —
    // it folds a finished row away and changes nothing about the work itself.
    // Node-local like markRead, never hub-forwarded, 'read' authority only.
    'setTucked',
    // join and dismissAssignment (POD-6290 f97c15fe73) write the caller's own
    // personal start/join and assignment records (design §4.4): per-user state,
    // self only (§4.1), with the setTucked policy; neither changes the task.
    'join',
    'dismissAssignment',
  ])

  it('every issues.* mutation exposed by the router carries write/manage authority', () => {
    const procedures = (
      appRouter as unknown as {
        _def: { procedures: Record<string, { _def: { type: string } }> }
      }
    )._def.procedures
    const mutations = Object.entries(procedures)
      .filter(([name, p]) => name.startsWith('issues.') && p._def.type === 'mutation')
      .map(([name]) => name.slice('issues.'.length))
    expect(mutations.length).toBeGreaterThan(20) // the enumeration actually works
    const defs = issueRegistry.defs as Record<string, { action: string }>
    const missing = mutations.filter(
      (p) => defs[p]?.action !== 'write' && defs[p]?.action !== 'manage',
    )
    expect(missing.sort()).toEqual([...READ_AUTHORITY_MUTATIONS].sort())
    // And every exempted command really is declared 'read', not merely missing.
    for (const p of READ_AUTHORITY_MUTATIONS) expect(defs[p]?.action).toBe('read')
  })
})

// Agent mail procs (#103): mailSend is deliberately cross-scope; mailClaim enforces
// the subtree scope in-proc (its target lives behind a message id); omitted ids
// resolve to the caller's own bound issue.
describe('issues.mail* (agent mail #103)', () => {
  const registries: SessionRegistry[] = []
  let registry: SessionRegistry
  let A: { id: string; seq: number }
  let B: { id: string; seq: number }

  beforeEach(async () => {
    registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    registries.push(registry)
    await reportRepo(registry)
    const setup = appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })
    A = await setup.issues.create({ repoPath: '/r', title: 'mine', startNow: false })
    B = await setup.issues.create({ repoPath: '/r', title: 'other', startNow: false })
  })

  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  const callerWith = (rawCapability: Capability, overrideScope = false) => {
    const capability: Capability =
      rawCapability.scope.kind === 'subtree'
        ? {
            ...rawCapability,
            actorUser: rawCapability.actorUser ?? firstAdminMemberId(),
            onBehalfOf: rawCapability.onBehalfOf ?? firstAdminMemberId(),
          }
        : {
            ...rawCapability,
            actorUser: rawCapability.actorUser ?? firstAdminMemberId(),
            onBehalfOf: rawCapability.onBehalfOf ?? firstAdminMemberId(),
          }
    return appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, capability, {
        parentSessionOf: () => undefined,
      }),
      overrideScope,
    })
  }

  const scopedToA = () =>
    callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(A.id) },
    })

  it('mailSend to ANOTHER issue needs no --outside-scope; sender is issue:#<seq>', async () => {
    const m = await scopedToA().issues.mailSend({ id: B.id, body: 'heads up' })
    expect(m).toMatchObject({ issueId: B.id, fromAuthor: `issue:#${A.seq}`, status: 'unread' })
  })

  it('operator mailSend stamps from_author=operator', async () => {
    const m = await callerWith(OPERATOR).issues.mailSend({ id: A.id, body: 'hi' })
    expect(m.fromAuthor).toBe('operator')
  })

  it('mailInbox / mailPending with no id resolve to the caller bound issue', async () => {
    await seedMailboxRow(registry.sessionStore, asIssueId(A.id), 'operator', 'for A')
    const c = scopedToA()
    expect(await c.issues.mailPending()).toMatchObject({ unread: 1 })
    const inbox = await c.issues.mailInbox()
    expect(inbox).toHaveLength(1)
    expect(inbox[0]).toMatchObject({ body: 'for A', wasUnread: true })
    expect(await c.issues.mailPending()).toMatchObject({ unread: 0 })
  })

  it('a PEEK at another mailbox (operator or other agent) does not consume unread', async () => {
    await seedMailboxRow(registry.sessionStore, asIssueId(A.id), 'operator', 'for A')
    // operator peek
    const opInbox = await callerWith(OPERATOR).issues.mailInbox({ id: A.id })
    expect(opInbox[0]).toMatchObject({ status: 'unread', wasUnread: true })
    // other agent peek (reads are scope-free)
    const scopedToB = callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(B.id) },
    })
    await scopedToB.issues.mailInbox({ id: A.id })
    // recipient still sees it unread and consumes it
    expect(await scopedToA().issues.mailPending()).toMatchObject({ unread: 1 })
    const inbox = await scopedToA().issues.mailInbox()
    expect(inbox[0]).toMatchObject({ wasUnread: true })
    expect(await scopedToA().issues.mailPending()).toMatchObject({ unread: 0 })
  })

  it('mailInbox with no id and no bound issue is a BAD_REQUEST', async () => {
    const c = callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'none' },
    })
    await expect(c.issues.mailInbox()).rejects.toThrow(/no issue bound/)
  })

  it('mailClaim is scope-gated to the OWN issue via the message target', async () => {
    const op = callerWith(OPERATOR)
    const mine = await seedMailboxRow(registry.sessionStore, asIssueId(A.id), 'operator', 'mine')
    const theirs = await seedMailboxRow(
      registry.sessionStore,
      asIssueId(B.id),
      'operator',
      'theirs',
    )
    const c = scopedToA()
    const r = await c.issues.mailClaim({ messageId: mine.id })
    expect(r.claimed).toBe(true)
    expect(r.message.claimedBy).toBe(`issue:#${A.seq}`)
    await expect(c.issues.mailClaim({ messageId: theirs.id })).rejects.toThrow(
      /outside your subtree/,
    )
    const c2 = callerWith(
      {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'worker',
        scope: { kind: 'subtree', rootId: asIssueId(A.id) },
      },
      true,
    )
    await expect(c2.issues.mailClaim({ messageId: theirs.id })).resolves.toMatchObject({
      claimed: true,
    })
    await expect(c.issues.mailClaim({ messageId: 'msg_nope' })).rejects.toThrow(
      /unknown mail message/,
    )
  })

  it('second claim on the same message loses', async () => {
    const op = callerWith(OPERATOR)
    const m = await seedMailboxRow(registry.sessionStore, asIssueId(A.id), 'operator', 'race')
    expect((await op.issues.mailClaim({ messageId: m.id })).claimed).toBe(true)
    const again = await scopedToA().issues.mailClaim({ messageId: m.id })
    expect(again.claimed).toBe(false)
    expect(again.message.claimedBy).toBe('operator')
  })
})

// Basic create/list and the local (non-forwarded) update path (P7b). Folded from
// the former router-issues.test.ts (POD-619) — now with registry disposal.
describe('issues router create/list/update', () => {
  const registries: SessionRegistry[] = []
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })
  const caller = async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    registries.push(registry)
    await reportRepo(registry)
    // OPERATOR clears every issues.* gate so these create/update flows aren't blocked.
    return appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })
  }

  it('creates and lists', async () => {
    const c = await caller()
    const created = await c.issues.create({ repoPath: '/r', title: 'Fix login', startNow: false })
    expect(created.seq).toBe(1)
    expect((await c.issues.list({ repoPath: '/r' })).length).toBe(1)
  })

  it('updates stage locally (never takes the forwarded `{ queued: true }` branch, P7b)', async () => {
    const c = await caller()
    const created = await c.issues.create({ repoPath: '/r', title: 'X', startNow: false })
    const moved = await c.issues.update({ id: created.id, patch: { stage: 'in_progress' } })
    if ('queued' in moved) throw new Error('local update unexpectedly queued')
    expect(moved.stage).toBe('in_progress')
  })
})

// Event subscriptions (Phase B): subscriber defaults to the caller; a subtree caller
// may only watch sources within its subtree and only see/remove its own rows.
describe('issues.subscription* authz (Phase B)', () => {
  const registries: SessionRegistry[] = []
  let registry: SessionRegistry
  let A: { id: string; seq: number }
  let B: { id: string; seq: number }

  beforeEach(async () => {
    registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    registries.push(registry)
    await reportRepo(registry)
    const setup = appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })
    A = await setup.issues.create({ repoPath: '/r', title: 'root A', startNow: false })
    B = await setup.issues.create({ repoPath: '/r', title: 'root B', startNow: false })
  })

  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  const callerWith = (rawCapability: Capability, overrideScope = false) => {
    const capability: Capability =
      rawCapability.scope.kind === 'subtree'
        ? {
            ...rawCapability,
            actorUser: rawCapability.actorUser ?? firstAdminMemberId(),
            onBehalfOf: rawCapability.onBehalfOf ?? firstAdminMemberId(),
          }
        : {
            ...rawCapability,
            actorUser: rawCapability.actorUser ?? firstAdminMemberId(),
            onBehalfOf: rawCapability.onBehalfOf ?? firstAdminMemberId(),
          }
    return appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, capability, {
        parentSessionOf: () => undefined,
      }),
      overrideScope,
    })
  }
  const scopedTo = (id: string) =>
    callerWith({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(id) },
    })

  it('a subtree caller subscribes ITSELF (issue subscriber = its root)', async () => {
    const s = await scopedTo(A.id).issues.subscriptionAdd({
      event: 'issue.closed',
      source: { kind: 'issue', ref: A.id },
    })
    expect(s.subscriberKind).toBe('issue')
    expect(s.subscriberId).toBe(A.id)
    expect(s.origin).toBe('custom')
    expect(s.enabled).toBe(true)
  })

  it('a subtree caller cannot watch an issue source outside its subtree', async () => {
    await expect(
      scopedTo(A.id).issues.subscriptionAdd({
        event: 'issue.closed',
        source: { kind: 'issue', ref: B.id },
      }),
    ).rejects.toThrow(/outside your subtree/)
  })

  it('a relationship source is always in-scope', async () => {
    await expect(
      scopedTo(A.id).issues.subscriptionAdd({
        event: 'session.finished',
        source: { kind: 'relationship', ref: 'my-children' },
      }),
    ).resolves.toBeTruthy()
  })

  it("subscriptionList returns only the caller's own rows; operator sees all", async () => {
    await scopedTo(A.id).issues.subscriptionAdd({
      event: 'issue.closed',
      source: { kind: 'issue', ref: A.id },
    })
    await scopedTo(B.id).issues.subscriptionAdd({
      event: 'issue.closed',
      source: { kind: 'issue', ref: B.id },
    })
    expect((await scopedTo(A.id).issues.subscriptionList()).length).toBe(1)
    expect((await scopedTo(B.id).issues.subscriptionList()).length).toBe(1)
    expect((await callerWith(OPERATOR).issues.subscriptionList()).length).toBe(2)
    // The operator's listing comes in keyset pages (POD-6208).
    const [first, ...more] = await callerWith(OPERATOR).issues.subscriptionList({ limit: 1 })
    expect(more).toEqual([])
    const next = await callerWith(OPERATOR).issues.subscriptionList({ after: first!, limit: 1 })
    expect(next.map((s) => s.id)).not.toContain(first!.id)
    expect(next.length).toBe(1)
    expect(
      await callerWith(OPERATOR).issues.subscriptionList({ after: next[0]!, limit: 1 }),
    ).toEqual([])
  })

  /** A generic record write on the sync write entry point (POD-6676): a
   *  subscription's toggle and removal are its record's edits. */
  const submit = async (
    caller: ReturnType<typeof callerWith>,
    command: string,
    input: unknown,
  ): Promise<{ outcome: string }> =>
    (await caller.sync.submit({
      mutationId: `mut_${Math.random().toString(36).slice(2)}`,
      command,
      version: 1,
      input,
    })) as { outcome: string }

  it('a subtree caller may only remove its OWN subscription', async () => {
    const sa = await scopedTo(A.id).issues.subscriptionAdd({
      event: 'issue.closed',
      source: { kind: 'issue', ref: A.id },
    })
    const id = subscriptionRowIdOf(sa)
    // Another subscriber's subscription fails as an unknown one.
    expect((await submit(scopedTo(B.id), 'records.subscription.remove', { id })).outcome).toBe(
      'rejected',
    )
    expect((await submit(scopedTo(A.id), 'records.subscription.remove', { id })).outcome).toBe(
      'applied',
    )
    expect(await scopedTo(A.id).issues.subscriptionList()).toEqual([])
  })

  it('the operator creates a subscription for an EXPLICIT subscriber (Automations UI)', async () => {
    const s = await callerWith(OPERATOR).issues.subscriptionAdd({
      event: 'issue.stage_changed:review',
      source: { kind: 'relationship', ref: 'my-children' },
      subscriber: { kind: 'issue', id: B.id },
    })
    expect(s.subscriberKind).toBe('issue')
    expect(s.subscriberId).toBe(B.id)
  })

  it('the explicit subscriber is IGNORED for a constrained caller (subscribes itself)', async () => {
    const s = await scopedTo(A.id).issues.subscriptionAdd({
      event: 'session.finished',
      source: { kind: 'relationship', ref: 'my-children' },
      subscriber: { kind: 'issue', id: B.id }, // attempt to target B — must be ignored
    })
    expect(s.subscriberId).toBe(A.id)
  })

  it('operator toggles any subscription; a subtree caller only its own', async () => {
    const sa = await scopedTo(A.id).issues.subscriptionAdd({
      event: 'issue.closed',
      source: { kind: 'issue', ref: A.id },
    })
    const id = subscriptionRowIdOf(sa)
    const toggle = (enabled: boolean) => ({ id, patch: { enabled } })
    // Operator toggles it off, then a foreign subtree caller is refused.
    expect(
      (await submit(callerWith(OPERATOR), 'records.subscription.edit', toggle(false))).outcome,
    ).toBe('applied')
    expect((await callerWith(OPERATOR).issues.subscriptionList())[0]!.enabled).toBe(false)
    expect((await submit(scopedTo(B.id), 'records.subscription.edit', toggle(true))).outcome).toBe(
      'rejected',
    )
    // The owner may re-enable it.
    expect((await submit(scopedTo(A.id), 'records.subscription.edit', toggle(true))).outcome).toBe(
      'applied',
    )
    expect((await callerWith(OPERATOR).issues.subscriptionList())[0]!.enabled).toBe(true)
  })
})

/**
 * POD-1926 — A VANISHED ISSUE IS A 404, NOT A 500.
 *
 * These assert a transport property, not an aesthetic one. The client outbox
 * sorts drain failures through `classifyRefusal`
 * (packages/client-core/src/outbox.ts): `NOT_FOUND` is DEFINITIVE — dead-letter,
 * zero automatic retries — while an unrecognised code, which is what a bare
 * `Error` becomes once tRPC has turned it into INTERNAL_SERVER_ERROR, is
 * TRANSIENT, and ADR 3 D10 retries a transient failure until the 14-day age
 * limit. The code below is the difference between a queued write parking once
 * and the same write looping every 60s for a fortnight.
 *
 * Two holes fed the live incident and both are covered here:
 *   - `guardIssueCommand` extracts `def.target` only for a CONSTRAINED
 *     capability, so an OPERATOR reaches the service for every command;
 *   - the per-user commands declare no target extractor at all, for any caller.
 */
describe('issues.* on an issue that does not exist (POD-1926)', () => {
  const registries: SessionRegistry[] = []
  let registry: SessionRegistry

  beforeEach(async () => {
    registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    registries.push(registry)
  })

  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  const operator = () =>
    appRouter.createCaller({
      ...requestPartsOf(registry),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })

  const GONE = 'iss_00000000-0000-4000-8000-000000000000'

  /** The refusal's tRPC code, or undefined if the call did not refuse at all. */
  const codeOf = async (call: Promise<unknown>): Promise<string | undefined> => {
    try {
      await call
    } catch (err) {
      return (err as { code?: string }).code
    }
    return undefined
  }

  // The exact call from the incident: a read receipt queued for a draft the
  // reaper had already purged.
  it('markRead answers NOT_FOUND so the outbox parks it instead of retrying', async () => {
    expect(await codeOf(operator().issues.markRead({ id: GONE }))).toBe('NOT_FOUND')
  })

  it('the other per-user commands answer NOT_FOUND too', async () => {
    expect(await codeOf(operator().issues.markUnread({ id: GONE }))).toBe('NOT_FOUND')
    expect(await codeOf(operator().issues.setTucked({ id: GONE, tucked: true }))).toBe('NOT_FOUND')
  })

  // An operator skips the capability guard's target extraction entirely, so a
  // targeted command reached the service's bare throw as well.
  it('a targeted command from an operator answers NOT_FOUND, not a 500', async () => {
    expect(await codeOf(operator().issues.update({ id: GONE, patch: { title: 'x' } }))).toBe(
      'NOT_FOUND',
    )
  })

  // The regression itself, stated as the thing that must never come back.
  it('never answers INTERNAL_SERVER_ERROR for an id that does not exist', async () => {
    const codes = [
      await codeOf(operator().issues.markRead({ id: GONE })),
      await codeOf(operator().issues.markUnread({ id: GONE })),
      await codeOf(operator().issues.setTucked({ id: GONE, tucked: true })),
      await codeOf(operator().issues.update({ id: GONE, patch: { title: 'x' } })),
    ]
    expect(codes).not.toContain('INTERNAL_SERVER_ERROR')
    // …and every one of them must still REFUSE, or the assertion above is vacuous.
    expect(codes).not.toContain(undefined)
  })
})
