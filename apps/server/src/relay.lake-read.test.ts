import { asMachineId, asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import type { SessionStore } from './store'
import { forceFeature } from './test-support/features'
import { LAKE_BACKENDS, type LakeTestBackend } from './test-support/lake-backends'
import { openTestStore } from './test-support/open-test-store'

// Lake reads resolve segments through the transcript index, which exists only
// when the search flag is on (PDM-25).
forceFeature('command-palette', true)

// Lake-fallback transcript reads (docs/spec/search-v1.md §2.2): with the daemon
// gone, the transcript read serves the window from the server's mirrored copy; with a
// daemon answering normally, the daemon result wins unless only the lake can
// provide a preserved predecessor chain. Every case runs on both lake backends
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
 * The daemon's side of the two transcript queries (POD-8163): `transcript.read` answers
 * `read(request)`, `transcript.mirror-read` answers `mirror(request)`; any other kind, and a
 * kind without an answer here, is `unknown-kind`.
 */
function answering(
  registry: SessionRegistry,
  answer: {
    read?: (request: { sessionId: string }) => unknown
    mirror?: (request: { offset: number; maxBytes: number }) => unknown
  },
  asked: ControlMessage[] = [],
) {
  return (message: ControlMessage) => {
    asked.push(message)
    if (message.type !== 'machineQuery') return
    const reply =
      message.kind === 'transcript.read'
        ? answer.read?.(message.request as { sessionId: string })
        : message.kind === 'transcript.mirror-read'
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
)('SessionRegistry lake-fallback transcript reads on the $name lake', (backendKind) => {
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
    const { sessionId } = await registry.modules.issueSessionLifecycle.resumeSession({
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

  it('serves the window from the lake when the machine is detached', async () => {
    const { lake, store, registry } = await setup()
    const sessionId = await seedMirroredSession(registry, store, lake, 'native-lake', LAKE_LINES)
    registry.gateway.detachDaemon('m1')

    const res = await registry.services.transcripts.read(
      { sessionId: asSessionId(sessionId), direction: 'before', limit: 10 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    expect(res.items.map((i) => i.text)).toEqual([
      'where does the flux capacitor live?',
      'The flux capacitor lives in engine.ts',
    ])
    expect(res.items.map((i) => i.role)).toEqual(['user', 'assistant'])
  })

  it('serves the lake when the daemon answers empty (native file pruned)', async () => {
    const { lake, store, registry } = await setup()
    const sessionId = await seedMirroredSession(registry, store, lake, 'native-pruned', LAKE_LINES)
    // Re-attach a daemon that answers every transcript.read with zero items — the
    // native file is gone from its disk.
    await registry.gateway.attachDaemon(
      'm1',
      answering(registry, { read: () => ({ items: [], hasMore: false }) }),
      [CAP_MACHINE_QUERIES_V1],
    )

    const res = await registry.services.transcripts.read(
      { sessionId: asSessionId(sessionId), direction: 'before', limit: 10 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    expect(res.items.map((i) => i.text)).toEqual([
      'where does the flux capacitor live?',
      'The flux capacitor lives in engine.ts',
    ])
  })

  it('prefers a normally-answering daemon: the lake is not consulted', async () => {
    const { lake, store, registry } = await setup()
    // Lake content DIFFERS from the daemon answer, so serving it would be visible.
    const lakeOnly = JSON.stringify({
      type: 'user',
      uuid: 'u-stale',
      timestamp: '2026-06-01T10:00:00.000Z',
      message: { role: 'user', content: 'STALE LAKE COPY — must not be served' },
    })
    const sessionId = await seedMirroredSession(registry, store, lake, 'native-live', lakeOnly)
    registry.gateway.detachDaemon('m1')
    await registry.gateway.attachDaemon(
      'm1',
      answering(registry, {
        read: () => ({
          items: [{ id: 'live-1', role: 'user', text: 'fresh from the daemon' }],
          hasMore: false,
        }),
      }),
      [CAP_MACHINE_QUERIES_V1],
    )

    const res = await registry.services.transcripts.read(
      { sessionId: asSessionId(sessionId), direction: 'before', limit: 10 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    expect(res.items.map((i) => i.text)).toEqual(['fresh from the daemon'])
  })

  it('reads retired and current file incarnations as one transcript chain', async () => {
    const { lake, store, registry } = await setup()
    const nativeId = 'native-reused'
    const predecessor = `${JSON.stringify({
      type: 'user',
      uuid: 'u-predecessor',
      timestamp: '2026-07-01T09:00:00.000Z',
      message: { role: 'user', content: 'history from the original inode' },
    })}\n`
    const current = `${JSON.stringify({
      type: 'assistant',
      uuid: 'a-current',
      timestamp: '2026-07-01T10:00:00.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'reply from replacement inode' }],
      },
    })}\n`
    // The predecessor's bytes stay under sequence 1; the replacement file's
    // bytes start sequence 2 once the rotation has made it active.
    const sessionId = await seedMirroredSession(registry, store, lake, nativeId, predecessor)
    await store.conversations.mirror.startIncarnation(
      asMachineId('m1'),
      nativeId,
      { device: '7', inode: '8961297' },
      '2026-07-01T09:00:00Z',
    )
    await store.conversations.mirror.rotateIncarnation(
      asMachineId('m1'),
      nativeId,
      { sequence: 1, device: '7', inode: '8961297' },
      { device: '7', inode: '7115245' },
      Buffer.byteLength(predecessor),
      '2026-07-01T10:00:00Z',
    )
    await lake.write(asMachineId('m1'), nativeId, current, 2)
    await store.conversations.mirror.setMirrorCursor(
      asMachineId('m1'),
      nativeId,
      0,
      Buffer.byteLength(current),
      '2026-07-01T10:00:01Z',
    )
    registry.gateway.detachDaemon('m1')
    // Even with an online daemon returning the replacement file, the lake owns
    // this read because it is the only source that can page across predecessors.
    await registry.gateway.attachDaemon(
      'm1',
      answering(registry, {
        read: () => ({
          items: [
            { id: 'daemon-current', role: 'assistant', text: 'daemon only saw the replacement' },
          ],
          hasMore: false,
        }),
      }),
      [CAP_MACHINE_QUERIES_V1],
    )

    const res = await registry.services.transcripts.read(
      { sessionId: asSessionId(sessionId), direction: 'before', limit: 10 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    expect(res.items.map((item) => item.text)).toEqual([
      'history from the original inode',
      'reply from replacement inode',
    ])
  })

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
    await registry.modules.transcriptLake.triggerSweep(asMachineId('m1'))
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
    await registry.modules.transcriptLake.triggerSweep(asMachineId('m1'))

    await vi.waitFor(
      async () => {
        // The first sweep may still be dropping its single-flight queue marker
        // when the replacement is installed; retriggering is how the next daemon
        // scan reports the dirty smaller file in production.
        await registry.modules.transcriptLake.triggerSweep(asMachineId('m1'))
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

  it('resolves empty when detached and nothing was mirrored (cursor at 0)', async () => {
    const { registry } = await setup()
    await registry.gateway.attachDaemon('m1', () => {})
    const { sessionId } = await registry.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'claude-code',
      cwd: '/w',
      resume: { kind: 'claude-session', value: 'native-unmirrored' },
      conversationId: 'native-unmirrored',
      machineId: asMachineId('m1'),
    })
    registry.gateway.detachDaemon('m1')

    const res = await registry.services.transcripts.read(
      { sessionId, direction: 'before', limit: 10 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    expect(res).toEqual({ items: [], hasMore: false, offline: { machineName: 'Archive fixture' } })
  })

  it('fails closed before daemon or lake access for another user', async () => {
    const { registry } = await setup()
    const sent: ControlMessage[] = []
    await registry.gateway.attachDaemon('m1', answering(registry, {}, sent), [
      CAP_MACHINE_QUERIES_V1,
    ])
    // The session is the machine custodian's own: a claude-code run for anyone
    // else on m1 is refused at spawn (design §2.4, §2.5; 26568b8f5f), so the
    // OTHER person here is the reader.
    const { sessionId } = await registry.modules.sessions.createSession({
      ownerUserId: firstAdminMemberId(),
      agentKind: 'claude-code',
      cwd: '/private',
    })
    const result = await registry.services.transcripts.read(
      { sessionId, direction: 'before', limit: 10 },
      { kind: 'user', id: asUserId('usr_transcript_reader') },
    )
    expect(result).toEqual({ items: [], hasMore: false })
    // No transcript query went to the machine.
    expect(
      sent.filter(
        (message) => message.type === 'machineQuery' && message.kind.startsWith('transcript'),
      ),
    ).toEqual([])
  })
})
