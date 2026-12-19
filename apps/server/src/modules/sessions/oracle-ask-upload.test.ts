/**
 * ORACLE — the last two hand-written sessions router mutations (POD-379 for
 * POD-382): `sessions.ask` and `sessions.uploadImage`.
 *
 * POD-382 deletes EVERY hand-written sessions mutation and audits that none
 * remain, so the oracle has to cover the whole router inventory, not only the
 * writes the frozen brief listed. These two are the remainder:
 *
 *  - `ask` — the seance. It is a MESSAGE, not
 *    a bespoke path: a `kind:'question'` row at next-turn + wake, then a BOUNDED
 *    wait for the ack. Its authz is the MessageGate's session-target gate, the
 *    same containment the relay send arm applies, which is why it is the one
 *    sessions mutation whose tRPC surface and relay surface share a code path.
 *  - `uploadImage` — a saved machine command: staged bytes in, an absolute path on the
 *    session's machine out. It carries no mutationId, is absent from the relay
 *    allowlist, and answers failures as attachment refusals.
 */

import { asMachineId, asSessionId } from '@podium/model'
import { type ControlMessage, UploadPlaceCommandBody } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachCommandDaemon } from '../../test-support/host-daemon'
import { reportToServer, TEST_DAEMON_DATABASE_ID } from '../../test-support/machine-reports'
import {
  disposeOracles,
  MUST_NOT_CHANGE,
  makeOracle,
  messageOf,
  waitFor,
  willChange,
} from './oracle-support'
import { shellImageUploads } from './upload-submit'

afterEach(() => disposeOracles())

const GHOST = '00000000-0000-4000-8000-000000000000'
const AGENT_ONLY = willChange(
  'POD-1073',
  'agent-capability path only — there is no human-vs-human authz today',
)

/** A daemon that stores an upload command and reports its one result. */
async function answerUploads(
  o: Awaited<ReturnType<typeof makeOracle>>,
  reply: (body: UploadPlaceCommandBody) => { path: string; error?: string },
  machineId = o.store.hostMachine!.id,
): Promise<ControlMessage[]> {
  const seen: ControlMessage[] = []
  const answered = new Set<string>()
  // The fake link holder stores the same row a machine process stores on attach.
  await o.store.machineLinks.hold(machineId, 'test-machine-process', 'test-pipe', Date.now())
  await attachCommandDaemon(o.reg, machineId, (msg) => {
    seen.push(msg)
    if (machineId === o.store.hostMachine!.id) o.daemon.push(msg)
    if (msg.type === 'machineCommand' && msg.kind === 'upload.place' && !answered.has(msg.id)) {
      answered.add(msg.id)
      const result = reply(UploadPlaceCommandBody.parse(msg.body))
      void (async () => {
        const heads = await o.store.machineCommands.heads(machineId, Date.now())
        await o.reg.gateway.routeDaemonFrame(machineId, {
          type: 'machineCommandsReceived',
          databaseId: heads.databaseId ?? TEST_DAEMON_DATABASE_ID,
          epoch: msg.epoch,
          mark: msg.seq,
        })
        await reportToServer(o.reg, machineId, 'machineCommandResult', {
          epoch: msg.epoch,
          id: msg.id,
          state: result.error ? 'failed' : 'succeeded',
          ...(result.error
            ? { reason: 'write-failed', result: { error: result.error } }
            : { result: { path: result.path } }),
        })
      })()
    }
  })
  return seen
}

const uploads = (frames: readonly ControlMessage[]): UploadPlaceCommandBody[] =>
  frames.flatMap((frame) =>
    frame.type === 'machineCommand' && frame.kind === 'upload.place'
      ? [UploadPlaceCommandBody.parse(frame.body)]
      : [],
  )

function shortenUploadWait(o: Awaited<ReturnType<typeof makeOracle>>) {
  // The api services' uploader: every request reaches it there (POD-8161).
  ;(o.reg.services as { shellImageUploads: unknown }).shellImageUploads = shellImageUploads({
    store: o.store,
    waitMs: 25,
    submit: async (principal, input) =>
      await o.reg.services.syncWrite.submitDetailed(input, principal, 'trpc'),
  })
}

/** A live idle claude-code session the seance can address. */
async function liveSession(
  o: Awaited<ReturnType<typeof makeOracle>>,
  sessionId: string,
  cwd = '/p',
): Promise<void> {
  await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId: asSessionId(sessionId),
    cmd: 'claude',
    cwd,
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  await reportToServer(o.reg, o.reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
    sessionId: asSessionId(sessionId),
    state: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
  })
}

describe('oracle: sessions.ask (the seance)', () => {
  it(`${MUST_NOT_CHANGE}: an unanswered ask returns the bounded-wait shape — answered:false, the question id, and a live status snapshot`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await liveSession(o, sessionId)

    const result = (await o.call.sessions.ask({
      sessionId,
      question: 'which way?',
      // Bounded to zero so the characterization is the SHAPE, not the timeout.
      timeoutSeconds: 0,
    })) as Record<string, unknown>

    expect(result).toMatchObject({
      answered: false,
      reason: 'no answer yet — the question is delivered/queued; check back or await the ack',
      snapshot: { sessionId, status: 'live', phase: 'idle' },
    })
    expect(typeof result.questionId).toBe('string')
  })

  it(`${MUST_NOT_CHANGE}: ask is a MESSAGE — it lands in the ledger as a question addressed to the target`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await liveSession(o, sessionId)

    const result = (await o.call.sessions.ask({
      sessionId,
      question: 'which way?',
      timeoutSeconds: 0,
    })) as { questionId: string }

    const row = await o.store.messages.getMessage(result.questionId)
    expect(row).toMatchObject({
      kind: 'question',
      toKind: 'session',
      toId: sessionId,
      body: 'which way?',
      urgency: 'next-turn',
      lifecycle: 'wake',
    })
  })

  it(`${MUST_NOT_CHANGE}: an ANSWERED ask returns answered:true with the answer, the ack id and a live snapshot`, async () => {
    const o = await makeOracle()
    // Issues are placed on a machine that reported their repo (2b803efb5).
    await o.store.repos.addRepo('/r', o.store.hostMachine!.id)
    const issue = await o.reg.issues.crud.create(o.reg.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'issue A',
      startNow: false,
    })
    await o.reg.issues.crud.update(o.reg.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/r/.worktrees/a',
    })
    const target = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r/.worktrees/a',
      issueId: issue.id,
    })
    await liveSession(o, target.sessionId, '/r/.worktrees/a')

    // Start the seance WITHOUT awaiting: the answer has to arrive DURING the
    // bounded wait, which is the half a timeoutSeconds:0 test can never reach.
    const pending = o.call.sessions.ask({
      sessionId: target.sessionId,
      question: 'which way?',
      timeoutSeconds: 5,
    })

    // Wait on the question ROW appearing (predicate, never a sleep), then answer
    // it as the target agent would: a relayed messages.reply, which stamps the ack.
    let questionId = ''
    await waitFor(async () => {
      const rows = await o.store.messages.listLedger({ sessionId: target.sessionId })
      const q = rows.find((m) => m.kind === 'question')
      if (q) questionId = q.id
      return Boolean(q)
    }, 'the question row to be written')

    const replied = await o.relay({
      requestId: 'ack-the-question',
      sessionId: target.sessionId,
      router: 'messages',
      proc: 'reply',
      input: { id: questionId, body: 'left, then straight on' },
    })
    expect(replied.ok).toBe(true)

    const result = (await pending) as Record<string, unknown>

    expect(result).toMatchObject({
      answered: true,
      questionId,
      answer: 'left, then straight on',
      snapshot: { sessionId: target.sessionId, status: 'live', phase: 'idle' },
    })
    // The ack id is the REPLY's message id — the round trip is traceable in the
    // ledger, not just reported back as a string.
    expect(await o.store.messages.getMessage(result.ackId as string)).toMatchObject({
      inReplyTo: questionId,
      body: 'left, then straight on',
    })
    expect((await o.store.messages.getMessage(questionId))?.ackedBy).toBe(result.ackId)
  })

  it(`${MUST_NOT_CHANGE}: ask against an unknown session THROWS 'session not found' — the gate resolves the target before sending`, async () => {
    const o = await makeOracle()

    expect(
      await messageOf(() =>
        // timeoutSeconds:0 so a REMOVED target gate fails here as a wrong RESULT
        // shape, not as a 20s vitest timeout that hides what changed.
        o.call.sessions.ask({ sessionId: GHOST, question: 'anyone?', timeoutSeconds: 0 }),
      ),
    ).toBe('session not found')
  })

  it(`${MUST_NOT_CHANGE}: ask carries NO mutationId — a repeated ask asks again, and nothing is recorded to dedupe against`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await liveSession(o, sessionId)

    const first = (await o.call.sessions.ask({
      sessionId,
      question: 'twice?',
      timeoutSeconds: 0,
    })) as { questionId: string }
    const second = (await o.call.sessions.ask({
      sessionId,
      question: 'twice?',
      timeoutSeconds: 0,
    })) as { questionId: string }

    // Two distinct question rows: the seance is NOT replay-protected, and it is
    // not outbox-covered either (live conversation must fail fast, never queue).
    expect(second.questionId).not.toBe(first.questionId)
    expect(await o.store.messages.getMessage(first.questionId)).toBeDefined()
    expect(await o.store.messages.getMessage(second.questionId)).toBeDefined()
  })

  it(`${AGENT_ONLY}: ask is NOT relay-reachable — the allowlist refuses it BEFORE the dispatch arm that implements it`, async () => {
    const o = await makeOracle()
    // Issues are placed on a machine that reported their repo (2b803efb5).
    await o.store.repos.addRepo('/r', o.store.hostMachine!.id)
    const a = await o.reg.issues.crud.create(o.reg.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'issue A',
      startNow: false,
    })
    await o.reg.issues.crud.update(o.reg.issues.reports.store.serverWriter, a.id, {
      worktreePath: '/r/.worktrees/a',
    })
    const agent = await o.reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/.worktrees/a',
    })
    const peer = await o.reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/.worktrees/a',
      issueId: a.id,
    })

    const reply = await o.relay({
      requestId: 'ask-via-relay',
      sessionId: agent.sessionId,
      router: 'sessions',
      proc: 'ask',
      input: { sessionId: peer.sessionId, question: 'status?', timeoutSeconds: 0 },
    })

    // NOTE FOR THE MIGRATION, and the reason this is pinned rather than assumed:
    // relay.ts's sessions arm has an explicit `if (proc === 'ask')` branch routing
    // to the MessageGate, but RELAY_ALLOWED.sessions does not list 'ask' (nor
    // 'recap'), and the allowlist runs first — so that branch is UNREACHABLE
    // today. A command-plane cutover that merges the two lists would silently
    // GRANT agents the seance. That is a policy change, not a refactor.
    expect(reply.ok).toBe(false)
    expect(reply.error).toBe('sessions.ask is not permitted via relay')
    // No question row was created for the refused call.
    expect(await o.store.messages.listLedger({ sessionId: peer.sessionId })).toEqual([])
  })
})

/** Shell uploads use saved commands; agent composer uploads stay held on the server. */
describe('oracle: sessions.uploadImage', () => {
  // NAME AUDIT: this used to be called "carries the bytes to the SESSION's
  // machine" while running on a one-machine fixture, so it passed with the
  // routing argument dropped. The routing claim now lives — and is only made —
  // in the two-machine test below. This one checks the payload round trip.
  it(`${MUST_NOT_CHANGE}: a successful upload returns the daemon's absolute path and forwards filename, mimeType and bytes verbatim`, async () => {
    const o = await makeOracle()
    // A shell: an agent session stages through its driver instead (see above).
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await answerUploads(o, (msg) => ({
      path: `/home/agent/.podium/uploads/${msg.sessionId}/x.png`,
    }))

    const result = await o.call.sessions.uploadImage({
      sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: Buffer.from('bytes').toString('base64'),
    })

    expect(result).toEqual({ path: `/home/agent/.podium/uploads/${sessionId}/x.png` })
    expect(uploads(o.daemon)).toContainEqual(
      expect.objectContaining({
        sessionId,
        filename: 'shot.png',
        mimeType: 'image/png',
        size: 5,
      }),
    )
  })

  it(`${MUST_NOT_CHANGE}: an agent session's upload is HELD on the server — no machine is touched, a ref with no path comes back (POD-2148)`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'codex', cwd: '/p' })
    o.reg.gateway.routeDaemonFrame(o.store.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'codex app-server',
      cwd: '/p',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
      driverId: 'codex-app-server',
    })
    o.daemon.length = 0

    const held = await o.call.sessions.uploadImage({
      sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: Buffer.from('bytes').toString('base64'),
    })
    // `path: ''` keeps a client cached from before from sending a path.
    expect(held).toEqual({
      path: '',
      attachment: {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        filename: 'shot.png',
        mediaType: 'image/png',
        kind: 'image',
      },
    })
    const id = 'attachment' in held && held.attachment ? held.attachment.id : ''
    expect(await o.reg.services.pendingUploads.meta(id)).toMatchObject({
      filename: 'shot.png',
      mediaType: 'image/png',
      size: 5,
    })
    // The bytes reach the agent's machine with the message, not now.
    expect(
      o.daemon.filter((msg) => msg.type === 'machineCommand' && msg.kind === 'upload.place'),
    ).toEqual([])
  })

  it(`${MUST_NOT_CHANGE}: a write failure is an attachment refusal with its useful sentence`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await answerUploads(o, () => ({ path: '', error: 'disk full' }))
    expect(
      await o.call.sessions.uploadImage({
        sessionId,
        filename: 'shot.png',
        mimeType: 'image/png',
        dataBase64: 'AA==',
      }),
    ).toMatchObject({
      refusal: { detail: expect.stringContaining('could not write the image') },
    })
  })

  it(`${MUST_NOT_CHANGE}: a success report without a path is refused`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await answerUploads(o, () => ({ path: '' }))
    expect(
      await o.call.sessions.uploadImage({
        sessionId,
        filename: 'shot.png',
        mimeType: 'image/png',
        dataBase64: 'AA==',
      }),
    ).toMatchObject({
      refusal: { detail: expect.stringContaining('did not confirm an image path') },
    })
  })

  it(`${MUST_NOT_CHANGE}: an upload is routed to the SESSION's machine, not the default one — on both upload paths`, async () => {
    // The second machine gets its own responder; the DEFAULT machine keeps the
    // recorder makeOracle installed and is never re-attached. Swapping the local
    // handler mid-test was a needless moving part — attachDaemon has retarget
    // side effects, and a handler swap is exactly the kind of ordering
    // dependence that makes a test flake instead of characterize.
    const o = await makeOracle({ offlineMachines: [{ id: asMachineId('other'), name: 'other' }] })
    const otherSeen = await answerUploads(
      o,
      () => ({ path: '/on/other/x.png' }),
      asMachineId('other'),
    )
    const { sessionId } = await o.call.sessions.create({
      agentKind: 'shell',
      cwd: '/p',
      machineId: 'other',
    })
    const agent = await o.call.sessions.create({
      agentKind: 'claude-code',
      cwd: '/p',
      machineId: 'other',
    })
    // Placement first, routing second: if this ever fails, the fixture is wrong,
    // not the behaviour under test.
    expect((await o.meta(sessionId)).machineId).toBe('other')
    expect((await o.meta(agent.sessionId)).machineId).toBe('other')
    otherSeen.length = 0
    o.daemon.length = 0

    const result = await o.call.sessions.uploadImage({
      sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: Buffer.from('bytes').toString('base64'),
    })

    // ROUTING IS AN INVARIANT, not an ownership question: the returned path has
    // to be valid in THIS session's prompt, so the bytes must land on the machine
    // that runs it. Tagged must-not-change deliberately — if POD-1079's ownership
    // work regresses routing, the red test must not be dismissible as "expected".
    // The ambient-authorization half is the separate characterization below.
    expect(result).toEqual({ path: '/on/other/x.png' })
    expect(uploads(otherSeen)).toEqual([
      expect.objectContaining({
        sessionId,
        filename: 'shot.png',
        mimeType: 'image/png',
        size: 5,
      }),
    ])
    expect(uploads(o.daemon)).toEqual([])

    // AN AGENT'S UPLOAD IS HELD ON THE SERVER (POD-2148): no machine is
    // written at upload. The routing invariant moves to delivery, where the
    // inbox stages the file on the machine running the session at that moment.
    const held = await o.call.sessions.uploadImage({
      sessionId: agent.sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: Buffer.from('bytes').toString('base64'),
    })
    expect(held).toEqual({
      path: '',
      attachment: expect.objectContaining({ filename: 'shot.png' }),
    })
    expect(uploads(otherSeen)).toHaveLength(1)
    expect(
      o.daemon.filter((m) => m.type === 'machineCommand' && m.kind === 'upload.place'),
    ).toEqual([])
  })

  it(`${willChange('POD-1079', "machines become owned compute; 'use' defaults to the owner only")}: nothing checks whether the caller may USE the machine an upload lands on`, async () => {
    // The routing test above pins WHERE the bytes go. This pins that no check
    // stands between the caller and that machine: the upload writes to a machine
    // this operator has no declared relationship with, because there is no owner
    // column and no per-machine grant to consult (§3.1.4 M1/M2). Under POD-1079
    // an upload onto a machine the principal lacks `use` on must be refused.
    const o = await makeOracle({
      offlineMachines: [{ id: asMachineId('someones-laptop'), name: 'Personal Mac' }],
    })
    const seen = await answerUploads(
      o,
      () => ({ path: '/Users/someone/.podium/uploads/x.png' }),
      asMachineId('someones-laptop'),
    )
    // A shell, so the RPC path's shape holds (an agent stages instead; the
    // machine gate sits before both paths and consults nothing either way).
    const { sessionId } = await o.call.sessions.create({
      agentKind: 'shell',
      cwd: '/p',
      machineId: 'someones-laptop',
    })
    seen.length = 0

    const result = await o.call.sessions.uploadImage({
      sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: 'AA==',
    })

    // Accepted, with no capability, grant or ownership consulted anywhere.
    expect(result).toEqual({ path: '/Users/someone/.podium/uploads/x.png' })
    expect(uploads(seen)).toHaveLength(1)
  })

  it(`${willChange('POD-1073', 'invisible must later fail identically to nonexistent — §3.1.5')}: an upload for an UNKNOWN session is dispatched anyway, to the default machine`, async () => {
    const o = await makeOracle()
    await answerUploads(o, () => ({ path: '/home/agent/.podium/uploads/ghost/x.png' }))

    // No existence gate at all: the write is routed to the default machine and
    // lands. This is the session-existence behaviour §3.1.5 has to close, NOT the
    // machine-ownership question above — an owner would still be able to dispatch
    // a ghost upload to their own machine once POD-1079 lands.
    expect(
      await o.call.sessions.uploadImage({
        sessionId: GHOST,
        filename: 'shot.png',
        mimeType: 'image/png',
        dataBase64: 'AA==',
      }),
    ).toEqual({ path: '/home/agent/.podium/uploads/ghost/x.png' })
    expect(uploads(o.daemon)).toContainEqual(
      expect.objectContaining({ size: 1, filename: 'shot.png' }),
    )
  })

  /* POD-1203. The home composer attaches BEFORE its session exists, and the
   * absolute path it gets back has to be valid on the machine that mission is
   * about to run on — the default machine is a coin flip. `machineId` answers
   * the routing question the missing session cannot. */
  it(`${MUST_NOT_CHANGE}: routes an upload for a session that does not exist yet to the machine the caller named`, async () => {
    const o = await makeOracle({ offlineMachines: [{ id: asMachineId('other'), name: 'other' }] })
    const otherSeen = await answerUploads(
      o,
      () => ({ path: '/on/other/x.png' }),
      asMachineId('other'),
    )

    const result = await o.call.sessions.uploadImage({
      sessionId: GHOST,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: 'AA==',
      machineId: asMachineId('other'),
    })

    expect(result).toEqual({ path: '/on/other/x.png' })
    expect(uploads(otherSeen)).toHaveLength(1)
    // Not the default machine, which is where it would have gone without it.
    expect(uploads(o.daemon)).toEqual([])
  })

  /* The routing invariant above is not weakened by the new field: when the
   * session is known IT decides, so a caller cannot redirect a live session's
   * bytes onto a machine of its choosing and hand the agent a path its own disk
   * does not have. */
  it(`${MUST_NOT_CHANGE}: a KNOWN session's machine still wins over a caller-named one`, async () => {
    const o = await makeOracle({ offlineMachines: [{ id: asMachineId('other'), name: 'other' }] })
    const otherSeen = await answerUploads(
      o,
      () => ({ path: '/on/other/x.png' }),
      asMachineId('other'),
    )
    // A shell, on the RPC path: the one path that reads `input.machineId` at
    // all (the agent stage path routes by the session alone).
    const { sessionId } = await o.call.sessions.create({
      agentKind: 'shell',
      cwd: '/p',
      machineId: 'other',
    })
    otherSeen.length = 0
    o.daemon.length = 0

    const result = await o.call.sessions.uploadImage({
      sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: 'AA==',
      machineId: o.store.hostMachine!.id,
    })

    expect(result).toEqual({ path: '/on/other/x.png' })
    expect(uploads(otherSeen)).toHaveLength(1)
    expect(uploads(o.daemon)).toEqual([])
  })

  it(`${MUST_NOT_CHANGE}: an offline shell upload waits on its record and answers the offline sentence`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await o.reg.gateway.routeDaemonFrame(o.store.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'bash',
      cwd: '/p',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })
    o.reg.gateway.detachDaemon(o.store.hostMachine!.id)
    shortenUploadWait(o)
    o.daemon.length = 0
    const result = await o.call.sessions.uploadImage({
      sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: 'AA==',
    })
    expect(result).toMatchObject({
      refusal: { detail: expect.stringContaining('is offline; the image was not uploaded') },
    })
    expect(uploads(o.daemon)).toEqual([])
  })

  it(`${MUST_NOT_CHANGE}: a handed-over shell upload that loses its answer is abandoned at the wait bound`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await attachCommandDaemon(o.reg, o.store.hostMachine!.id, (msg) => o.daemon.push(msg))
    shortenUploadWait(o)
    const result = await o.call.sessions.uploadImage({
      sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: 'AA==',
    })
    expect(result).toMatchObject({
      refusal: { detail: 'The image was not uploaded. Try attaching it again.' },
    })
    expect(uploads(o.daemon)).toHaveLength(1)
    const command = o.daemon.find(
      (frame) => frame.type === 'machineCommand' && frame.kind === 'upload.place',
    )
    if (command?.type !== 'machineCommand') throw new Error('upload was not handed over')
    expect(await o.store.machineCommands.get(command.id)).toMatchObject({
      state: 'unknown',
      reason: 'not-uploaded',
    })
    expect(await o.store.machineCommandFiles.get(command.id, 'bytes')).toBeUndefined()
  })

  it(`${AGENT_ONLY}: uploadImage is NOT relay-reachable — an agent writes files with its own tools, never through the server`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })

    const reply = await o.relay({
      requestId: 'upload-denied',
      sessionId,
      router: 'sessions',
      proc: 'uploadImage',
      input: { sessionId, filename: 'x.png', mimeType: 'image/png', dataBase64: 'AA==' },
    })

    expect(reply.ok).toBe(false)
    expect(reply.error).toBe('sessions.uploadImage is not permitted via relay')
  })

  it(`${MUST_NOT_CHANGE}: uploadImage carries no mutationId — two uploads are two saved commands, never deduped`, async () => {
    const o = await makeOracle()
    // A shell, on the RPC path (the agent stage path carries no mutationId
    // either; the routing test above sends it one stage per upload).
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    let served = 0
    await answerUploads(o, () => {
      served += 1
      return { path: `/uploads/${served}.png` }
    })

    const first = await o.call.sessions.uploadImage({
      sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: 'AA==',
    })
    const second = await o.call.sessions.uploadImage({
      sessionId,
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: 'AA==',
    })

    expect([first, second]).toEqual([{ path: '/uploads/1.png' }, { path: '/uploads/2.png' }])
    expect(uploads(o.daemon)).toHaveLength(2)
  })

  for (const source of ['chat', 'mail'] as const) {
    it(`${MUST_NOT_CHANGE}: rejects forged local-file refs from ${source} after commit and before crossing to the daemon`, async () => {
      const o = await makeOracle()
      const { sessionId } = await o.call.sessions.create({ agentKind: 'codex', cwd: '/p' })
      await o.reg.gateway.routeDaemonFrame(o.store.hostMachine!.id, {
        type: 'bind',
        sessionId,
        cmd: 'codex app-server',
        cwd: '/p',
        agentKind: 'codex',
        geometry: { cols: 80, rows: 24 },
        driverId: 'codex-app-server',
      })
      await reportToServer(o.reg, o.store.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
      })
      o.daemon.length = 0
      const forged = {
        id: 'id_rsa',
        path: '/home/victim/.ssh/id_rsa',
        filename: 'id_rsa',
        mediaType: 'application/octet-stream',
        kind: 'file' as const,
      }

      // Both sends run in the sync write entry point's unit of work
      // (POD-6350): it stores the message and answers with its pending status; the delivery
      // attempt that refuses the forged reference runs after the commit
      // (POD-6349). The property this pins is unchanged: the attempt refuses the
      // reference, and nothing crosses to the daemon (asserted at the end).
      const messages = o.reg.services.messages as unknown as {
        attemptDelivery: (...args: unknown[]) => Promise<unknown>
      }
      const attempts = vi.spyOn(messages, 'attemptDelivery')
      try {
        if (source === 'chat') {
          await expect(
            o.call.sessions.sendText({
              sessionId,
              text: 'chat exfiltration',
              attachments: [forged],
            }),
          ).resolves.toMatchObject({ ok: true, queued: true })
          await vi.waitFor(() => expect(attempts).toHaveBeenCalled())
          await expect(attempts.mock.results[0]?.value).resolves.toMatchObject({
            ok: false,
            reason: 'file attachment reference was not staged for this session',
          })
        } else {
          await expect(
            o.call.messages.send({
              to: sessionId,
              body: 'mail exfiltration',
              attachments: [forged],
              urgency: 'next-turn',
            }),
          ).resolves.toMatchObject({ ok: true, disposition: 'held' })
          expect(attempts).not.toHaveBeenCalled()
          await vi.waitFor(async () => {
            const receipts = await o.store.events.listEventsSince(0, {
              kinds: ['message.receipt'],
            })
            expect(receipts).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  payload: expect.objectContaining({
                    outcome: 'refused',
                    refusedFor: 'staging_failed',
                    refusalDetail: 'file attachment reference was not staged for this session',
                  }),
                }),
              ]),
            )
          })
        }
        // The completed attempt left no durable turn for a later machine hand-off,
        // and the live machine link received neither a delivery nor the forged path.
        expect(await o.store.sync.listQueuedMessages(sessionId)).toEqual([])
        expect(
          o.daemon.filter(
            (message) => message.type === 'machineCommand' && message.kind === 'session.deliver',
          ),
        ).toEqual([])
        expect(JSON.stringify(o.daemon)).not.toContain(forged.path)
      } finally {
        attempts.mockRestore()
      }
    })
  }
})
