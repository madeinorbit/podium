/**
 * THE TEN LEGS ON THE SERVER MOVE'S TRANSPORT (POD-8122): each leg builds its frame for the
 * machine it names, checks the answer against what it asked, and turns a missing answer into
 * `answer-unknown` (or `not-sent`), sent once.
 */
import { asMachineId, type MachineId } from '@podium/model'
import { SERVER_TRANSFER_MAX_CHUNK_BYTES } from '@podium/protocol'
import { ControlMessage, type DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { SERVER_MOVE_LEG_TIMEOUT_MS, serverMoveLegs } from './legs'
import type { ServerTransferManifest } from './types'

const SOURCE = asMachineId('source-machine')
const TARGET = asMachineId('target-machine')
const OTHER = asMachineId('other-machine')
const TRANSFER = '00000000-0000-4000-8000-000000000002'
const DIGEST = 'a'.repeat(64)

const manifest = (overrides: Partial<ServerTransferManifest> = {}): ServerTransferManifest => ({
  formatVersion: 2,
  operationId: 'operation-1',
  transferId: TRANSFER,
  sourceInstanceId: 'source-instance',
  sourceMachineId: SOURCE,
  targetMachineId: TARGET,
  appVersion: 'test',
  schemaLevel: 'level-1/schema-1',
  package: {
    digest: 'b'.repeat(64),
    manifestBytes: 2,
    parts: 1,
    partBytes: 2,
    workspaceId: 'local',
  },
  requiredBytes: 4,
  digest: DIGEST,
  ...overrides,
})

const prepareInput = (m: ServerTransferManifest) => ({
  transferId: m.transferId,
  sourceMachineId: asMachineId(m.sourceMachineId),
  manifest: m,
  publicUrl: 'https://target.example.test',
  bindHost: '0.0.0.0' as const,
  port: 443,
  reachabilityToken: 'r'.repeat(64),
})

/**
 * Legs whose machines answer with `answer(frame)`; `undefined` is no answer. Every frame is
 * parsed the way the wire parses it.
 */
function harness(
  options: {
    source?: MachineId
    linked?: ReadonlySet<MachineId>
    answer?: (frame: ControlMessage) => DaemonMessage | undefined
  } = {},
) {
  const sent: { machineId: MachineId; frame: ControlMessage }[] = []
  const legs = serverMoveLegs({
    send: (machineId, frame) => {
      const parsed = ControlMessage.parse(frame)
      sent.push({ machineId, frame: parsed })
      const reply = options.answer?.(parsed)
      if (reply)
        queueMicrotask(() => legs.onResult(machineId, reply as Parameters<typeof legs.onResult>[1]))
    },
    linked: (machineId) => (options.linked ?? new Set([TARGET, OTHER])).has(machineId),
    sourceMachineId: () => options.source,
    timeoutMs: { prepare: 50, chunk: 50, promote: 50, commit: 50 },
  })
  return { legs, sent }
}

const transferAnswer =
  (fields: Record<string, unknown>) =>
  (frame: ControlMessage): DaemonMessage =>
    ({
      type: 'serverTransferResult',
      requestId: (frame as { requestId: string }).requestId,
      transferId: TRANSFER,
      ...fields,
    }) as DaemonMessage

describe('the target legs', () => {
  it.each([
    undefined,
    SOURCE,
  ])('refuses a prepare before it is sent when the source binding does not hold (%s)', async (source) => {
    const h = harness({ ...(source ? { source } : {}) })
    const wrong = source
      ? manifest({ sourceMachineId: asMachineId('unrelated-daemon') })
      : manifest()
    await expect(
      h.legs.rpc.serverTransferPrepare(prepareInput(wrong), TARGET),
    ).resolves.toMatchObject({ ok: false, error: { code: 'identity-mismatch' } })
    expect(h.sent).toEqual([])
  })

  it('sends a prepare bound to the source and target, then digest-bound chunks of one frame each', async () => {
    const h = harness({
      source: SOURCE,
      answer: (frame) =>
        frame.type === 'serverTransferPrepareRequest'
          ? transferAnswer({
              operation: 'prepare',
              ok: true,
              state: 'staging',
              manifestDigest: DIGEST,
              targetCapability: 'server-only',
              buildVersion: 'test',
              wireSchemaDigest: 'wire-1',
              receivedBytes: 0,
              space: { availableBytes: 10, requiredBytes: 4, sufficient: true },
            })(frame)
          : frame.type === 'serverTransferChunkRequest'
            ? transferAnswer({
                operation: 'chunk',
                ok: true,
                state: 'staging',
                manifestDigest: DIGEST,
                part: frame.part,
                offset: frame.offset,
                receivedBytes: frame.expectedLength,
              })(frame)
            : undefined,
    })
    await expect(
      h.legs.rpc.serverTransferPrepare(prepareInput(manifest()), TARGET),
    ).resolves.toMatchObject({ ok: true, state: 'prepared', manifestDigest: DIGEST })
    await expect(
      h.legs.rpc.serverTransferChunk(
        {
          transferId: TRANSFER,
          manifestDigest: DIGEST,
          part: 'manifest',
          offset: 0,
          expectedLength: 4,
          data: Buffer.from('db-1'),
        },
        TARGET,
      ),
    ).resolves.toMatchObject({ ok: true, part: 'manifest', offset: 0, receivedBytes: 4 })
    expect(h.sent.map(({ machineId, frame }) => [machineId, frame.type])).toEqual([
      [TARGET, 'serverTransferPrepareRequest'],
      [TARGET, 'serverTransferChunkRequest'],
    ])
    expect(h.sent[1]?.frame).toMatchObject({ manifestDigest: DIGEST, expectedLength: 4 })
    // A chunk larger than one frame is refused, never split into several.
    await expect(
      h.legs.rpc.serverTransferChunk(
        {
          transferId: TRANSFER,
          manifestDigest: DIGEST,
          part: 'manifest',
          offset: 4,
          expectedLength: SERVER_TRANSFER_MAX_CHUNK_BYTES + 1,
          data: Buffer.alloc(SERVER_TRANSFER_MAX_CHUNK_BYTES + 1),
        },
        TARGET,
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'oversized-chunk' } })
    expect(h.sent).toHaveLength(2)
  })

  it('a chunk whose answer is lost is `answer-unknown` and is sent once', async () => {
    const h = harness({
      source: SOURCE,
      answer: (frame) =>
        frame.type === 'serverTransferPrepareRequest'
          ? transferAnswer({
              operation: 'prepare',
              ok: true,
              state: 'staging',
              manifestDigest: DIGEST,
              targetCapability: 'server-only',
              buildVersion: 'test',
              wireSchemaDigest: 'wire-1',
              space: { availableBytes: 10, requiredBytes: 4, sufficient: true },
            })(frame)
          : undefined,
    })
    await h.legs.rpc.serverTransferPrepare(prepareInput(manifest()), TARGET)
    await expect(
      h.legs.rpc.serverTransferChunk(
        {
          transferId: TRANSFER,
          manifestDigest: DIGEST,
          part: 'manifest',
          offset: 0,
          expectedLength: 4,
          data: Buffer.from('db-1'),
        },
        TARGET,
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'answer-unknown' } })
    expect(h.sent.filter(({ frame }) => frame.type === 'serverTransferChunkRequest')).toHaveLength(
      1,
    )
  })

  it('a promote with no link is not sent; one whose answer is lost is uncertain', async () => {
    const promote = {
      transferId: TRANSFER,
      manifestDigest: DIGEST,
      publicUrl: 'https://target.example.test',
      bindHost: '0.0.0.0' as const,
      port: 443,
      targetMode: 'server' as const,
      idempotencyKey: TRANSFER,
    }
    const offline = harness({ source: SOURCE, linked: new Set() })
    await expect(offline.legs.rpc.serverTransferPromote(promote, TARGET)).resolves.toMatchObject({
      ok: false,
      notSent: true,
      state: 'validated',
      error: { code: 'target-unreachable' },
    })
    expect(offline.sent).toEqual([])

    const lost = harness({ source: SOURCE })
    await expect(lost.legs.rpc.serverTransferPromote(promote, TARGET)).resolves.toMatchObject({
      ok: false,
      state: 'uncertain',
      unanswered: true,
      error: { code: 'commit-uncertain' },
    })
    expect(lost.sent).toHaveLength(1)

    const serverStart = { state: 'starting', runningMs: 5, quietMs: 1, failedStarts: 0 }
    const busy = harness({
      source: SOURCE,
      answer: transferAnswer({
        operation: 'promote',
        ok: true,
        state: 'promoting',
        manifestDigest: DIGEST,
        serverStart,
      }),
    })
    await expect(busy.legs.rpc.serverTransferPromote(promote, TARGET)).resolves.toEqual({
      ok: true,
      state: 'promoting',
      serverStart,
    })
  })

  it("each leg's time limit", () => {
    expect(SERVER_MOVE_LEG_TIMEOUT_MS).toEqual({
      prepare: 120_000,
      chunk: 30_000,
      validate: 120_000,
      promote: 30_000,
      abort: 30_000,
      acknowledge: 10_000,
      inspect: 10_000,
      probe: 20_000,
      commit: 20_000,
      resume: 10_000,
    })
  })
})

describe('the endpoint legs to every machine', () => {
  const commit = {
    transferId: TRANSFER,
    publicUrl: 'https://new.example.test',
    targetMachineId: TARGET,
  }

  it('a commit is answered, refused, lost or not sent; each is told apart', async () => {
    const endpointAnswer = (ok: boolean) => (frame: ControlMessage) =>
      ({
        type: 'serverEndpointResult',
        requestId: (frame as { requestId: string }).requestId,
        transferId: TRANSFER,
        operation: 'commit',
        ok,
        ...(ok ? {} : { error: 'endpoint commit does not own this daemon quiesce' }),
      }) as DaemonMessage
    await expect(
      harness({ answer: endpointAnswer(true) }).legs.endpoints.commitMachine(commit, OTHER),
    ).resolves.toEqual({ ok: true })
    await expect(
      harness({ answer: endpointAnswer(false) }).legs.endpoints.commitMachine(commit, OTHER),
    ).resolves.toEqual({
      ok: false,
      answer: 'refused',
      error: 'endpoint commit does not own this daemon quiesce',
    })
    const lost = harness()
    await expect(lost.legs.endpoints.commitMachine(commit, OTHER)).resolves.toMatchObject({
      ok: false,
      answer: 'unknown',
    })
    expect(lost.sent).toHaveLength(1)
    const offline = harness({ linked: new Set([TARGET]) })
    await expect(offline.legs.endpoints.commitMachine(commit, OTHER)).resolves.toMatchObject({
      ok: false,
      answer: 'not-sent',
    })
    expect(offline.sent).toEqual([])
  })

  it('a resume refused with the URL the daemon committed to is told apart: it left', async () => {
    const refusal = (operation: 'resume' | 'commit') => (frame: ControlMessage) =>
      ({
        type: 'serverEndpointResult',
        requestId: (frame as { requestId: string }).requestId,
        transferId: TRANSFER,
        operation,
        ok: false,
        publicUrl: commit.publicUrl,
        error: `already committed to ${commit.publicUrl}; not resumed`,
      }) as DaemonMessage
    await expect(
      harness({ answer: refusal('resume') }).legs.endpoints.resumeMachine(TRANSFER, OTHER),
    ).resolves.toEqual({
      ok: false,
      answer: 'committed',
      publicUrl: commit.publicUrl,
      error: `already committed to ${commit.publicUrl}; not resumed`,
    })
    // Only a resume means that: a refused commit naming a URL is a refusal.
    await expect(
      harness({ answer: refusal('commit') }).legs.endpoints.commitMachine(commit, OTHER),
    ).resolves.toMatchObject({ ok: false, answer: 'refused' })
  })

  it("a closed link answers the machine's waiting commit `unknown` at once", async () => {
    const h = harness()
    const waiting = h.legs.endpoints.commitMachine(commit, OTHER)
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    h.legs.linkClosed(OTHER)
    await expect(waiting).resolves.toMatchObject({ ok: false, answer: 'unknown' })
  })
})
