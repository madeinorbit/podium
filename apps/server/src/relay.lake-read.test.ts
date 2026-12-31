import { asMachineId, firstAdminMemberId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import type { SessionStore } from './store'
import { forceFeature } from './test-support/features'
import { LAKE_BACKENDS, type LakeTestBackend } from './test-support/lake-backends'
import { openTestStore } from './test-support/open-test-store'

// Lake reads resolve segments through the transcript index, which exists only
// when the search flag is on (PDM-25).
forceFeature('command-palette', true)

// The lake's mirror of a session's native file (docs/spec/search-v1.md §2.2), and its search
// index. The conversation read no longer reads the lake (POD-9056: the item store answers it);
// POD-8478 retires the lake. Every case runs on both lake backends
// (local disk and in-memory object-store semantics; POD-6963 design 2.3), and
// fixtures write their lake bytes through the parted lake, never at a path.

/** Real Claude Code JSONL — the lake holds native bytes verbatim, so the fixture
 *  must be the genuine record shape (message envelope, uuid, timestamp). */
const LAKE_LINES = [
  JSON.stringify({
    type: 'user',
    uuid: 'u-1',
    timestamp: '2026-07-01T10:00:00.000Z',
    message: { role: 'user', content: 'where does the flux capacitor live?' },
  }),
  JSON.stringify({
    type: 'assistant',
    uuid: 'a-1',
    timestamp: '2026-07-01T10:00:05.000Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'The flux capacitor lives in engine.ts' }],
      stop_reason: 'end_turn',
    },
  }),
  '', // Claude terminates every record with a newline — the lake copy has it too
].join('\n')

/**
 * The daemon's side of the mirror query (POD-8163): `transcript.mirror-read` answers
 * `mirror(request)`; any other kind is `unknown-kind`.
 */
function answering(
  registry: SessionRegistry,
  answer: {
    mirror?: (request: { offset: number; maxBytes: number }) => unknown
  },
  asked: ControlMessage[] = [],
) {
  return (message: ControlMessage) => {
    asked.push(message)
    if (message.type !== 'machineQuery') return
    const reply =
      message.kind === 'transcript.mirror-read'
        ? answer.mirror?.(message.request as { offset: number; maxBytes: number })
        : undefined
    void registry.gateway.routeDaemonFrame(
      'm1',
      reply === undefined
        ? { type: 'machineQueryAnswer', id: message.id, ok: false, reason: 'unknown-kind' }
        : { type: 'machineQueryAnswer', id: message.id, ok: true, answer: reply },
    )
  }
}

describe.each(
  LAKE_BACKENDS,
)('SessionRegistry transcript lake mirror on the $name lake', (backendKind) => {
  const cleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn()
  })

  async function setup() {
    const lake = backendKind.create()
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: asMachineId('m1'),
      name: 'Archive fixture',
      hostname: 'test',
      tokenHash: 'test',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    const registry = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      transcriptLake: lake.storage,
    })
    cleanups.push(async () => {
      await registry.dispose()
      lake.dispose()
    })
    return { lake, store, registry }
  }

  /** A claude session on machine `m1` with resume value `nativeId`, plus lake
   *  bytes + a segment row with mirrored_bytes > 0 — the mirrored-session fixture. */
  async function seedMirroredSession(
    registry: SessionRegistry,
    store: SessionStore,
    lake: LakeTestBackend,
    nativeId: string,
    lakeContent: string,
    incarnation = 1,
  ): Promise<string> {
    await registry.gateway.attachDaemon('m1', () => {})
    // The session resumes the native conversation: its row holds the resume reference the
    // lake read keys on (the read takes it from the row, POD-8163).
    const { sessionId } = await registry.live.issueSessionLifecycle.resumeSession({
      agentKind: 'claude-code',
      cwd: '/w',
      resume: { kind: 'claude-session', value: nativeId },
      conversationId: nativeId,
      machineId: asMachineId('m1'),
    })
    // The conversation's identity, as the binding mints it when the machine reports the reference.
    await store.conversations.registry.ensure({
      machineId: asMachineId('m1'),
      nativeId,
      providerId: 'claude-code',
    })
    await lake.write(asMachineId('m1'), nativeId, lakeContent, incarnation)
    await store.conversations.mirror.setMirrorCursor(
      asMachineId('m1'),
      nativeId,
      0,
      Buffer.byteLength(lakeContent),
      '2026-07-01T11:00:00Z',
    )
    return sessionId
  }

  it('carries daemon file identity through the server mirror boundary', async () => {
    const { lake, store, registry } = await setup()
    const nativeId = 'native-boundary'
    const sourcePath = '/home/u/.claude/projects/-proj/native-boundary.jsonl'
    let source = Buffer.from(
      `${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'predecessor transcript with enough history' },
      })}\n`,
    )
    let inode = '8961297'
    await store.conversations.registry.ensure({
      machineId: asMachineId('m1'),
      nativeId,
      providerId: 'claude-code-jsonl',
      path: sourcePath,
      sizeBytes: source.length,
    })
    await registry.gateway.attachDaemon(
      'm1',
      answering(registry, {
        mirror: (request) => {
          const bytes = source.subarray(request.offset, request.offset + request.maxBytes)
          return {
            data: bytes.toString('base64'),
            fileSize: source.length,
            eof: request.offset + bytes.length >= source.length,
            device: '7',
            inode,
          }
        },
      }),
      [CAP_MACHINE_QUERIES_V1],
    )
    await registry.live.transcriptLake.triggerSweep(asMachineId('m1'))
    // Each leg is a real daemon round-trip plus lake part I/O, so the 1s
    // waitFor default is too tight on a loaded CI host.
    await vi.waitFor(
      async () => {
        expect(await store.conversations.mirror.mirrorCursor(asMachineId('m1'), nativeId)).toBe(
          source.length,
        )
        expect(
          (await store.conversations.mirror.activeIncarnation(asMachineId('m1'), nativeId))?.inode,
        ).toBe('8961297')
      },
      { timeout: 8_000 },
    )

    const predecessor = source
    source = Buffer.from(
      `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'next' } })}\n`,
    )
    inode = '7115245'
    await store.conversations.mirror.setReportedBytes(asMachineId('m1'), nativeId, source.length)
    await registry.live.transcriptLake.triggerSweep(asMachineId('m1'))

    await vi.waitFor(
      async () => {
        // The first sweep may still be dropping its single-flight queue marker
        // when the replacement is installed; retriggering is how the next daemon
        // scan reports the dirty smaller file in production.
        await registry.live.transcriptLake.triggerSweep(asMachineId('m1'))
        expect(await store.conversations.mirror.mirrorCursor(asMachineId('m1'), nativeId)).toBe(
          source.length,
        )
        expect(
          await store.conversations.mirror.incarnations(asMachineId('m1'), nativeId),
        ).toHaveLength(2)
      },
      { timeout: 8_000 },
    )
    expect((await lake.read(asMachineId('m1'), nativeId, 1)).equals(predecessor)).toBe(true)
    expect((await lake.read(asMachineId('m1'), nativeId, 2)).equals(source)).toBe(true)
  })

  it('mirrors nothing while the switch is off, and goes on once it is on, without a restart (POD-9520)', async () => {
    const { store, registry } = await setup()
    const m1 = asMachineId('m1')
    const source = Buffer.from(LAKE_LINES)
    await store.conversations.registry.ensure({
      machineId: m1,
      nativeId: 'native-switch',
      providerId: 'claude-code-jsonl',
      path: '/home/u/.claude/projects/-proj/native-switch.jsonl',
      sizeBytes: source.length,
    })
    const mirror = async (on: boolean) =>
      await registry.services.settings.setSettingsFor(firstAdminMemberId(), {
        ...(await registry.services.settings.getSettings()),
        transcripts: { mirror: on },
      })
    await mirror(false)
    const asked: ControlMessage[] = []
    await registry.gateway.attachDaemon(
      'm1',
      answering(
        registry,
        {
          mirror: (request) => ({
            data: source
              .subarray(request.offset, request.offset + request.maxBytes)
              .toString('base64'),
            fileSize: source.length,
            eof: true,
          }),
        },
        asked,
      ),
      [CAP_MACHINE_QUERIES_V1],
    )
    await registry.live.transcriptLake.triggerSweep(m1)
    const reads = () =>
      asked.filter((m) => m.type === 'machineQuery' && m.kind === 'transcript.mirror-read')
    expect(reads()).toEqual([])
    expect(await store.conversations.mirror.mirrorCursor(m1, 'native-switch')).toBe(0)
    await mirror(true)
    // The change itself starts the sweep.
    await vi.waitFor(
      async () =>
        expect(await store.conversations.mirror.mirrorCursor(m1, 'native-switch')).toBe(
          source.length,
        ),
      { timeout: 8_000 },
    )
  })

  it('daemon attach backfills the FTS index for segments mirrored before this deploy', async () => {
    const { lake, store, registry } = await setup()
    // Pre-P5 state: lake bytes + mirrored_bytes > 0, indexed_bytes 0, and NO
    // onBytes hook will ever fire for it (the mirror is already caught up).
    await seedMirroredSession(registry, store, lake, 'native-old', LAKE_LINES)
    expect(await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'native-old')).toEqual(
      [],
    )

    // The attach trigger runs the backfill sweep (same seam as enqueueMachine).
    registry.gateway.detachDaemon('m1')
    await registry.gateway.attachDaemon('m1', () => {})
    await vi.waitFor(async () => {
      expect(
        (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'native-old')).map(
          (r) => r.content,
        ),
      ).toEqual(['where does the flux capacitor live?', 'The flux capacitor lives in engine.ts'])
    })
    expect(await store.conversations.transcriptIndex.segmentsToIndex(asMachineId('m1'))).toEqual([])
  })
})
