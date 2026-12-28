// The stream engine under the session-owned engine ports, hermetically:
// spawn, adopt, journal, stop and kill — over fake owner attachments, no
// daemon, no CLI.

import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { manifestFor } from '../../../registry.js'
import { wasNeverSent } from '../../errors.js'
import {
  createMemoryBindingRecords,
  flattenEngineSpawn,
  type MemoryBindingRecords,
  type TestEngineSpawn,
} from '../../testing/binding-records.js'
import {
  testEngineTerms,
  testHarnessContext,
  testSessionTerms,
} from '../../testing/harness-context.js'
import type { AttachmentRef } from '../../turns.js'
import type {
  EngineAttachment,
  EngineChannelLoss,
  EngineProcessOwner,
  EngineSpawnRequest,
  EngineSupervisor,
} from '../engine-supervision.js'
import { EngineBindUnrecoverable } from '../engine-supervision.js'
import { claudeEngineFacts } from './engine-facts.js'
import {
  type ClaudeEngineHostDeps,
  type ClaudeEngineJournalEntry,
  ClaudeEngineLeaseRefused,
  claudeUserContentFor,
  createClaudeEngineHost,
} from './engine-host.js'
import type { ClaudeSdkTurnHandle } from './runtime.js'

const SESSION_ID = 'claude-engine-session' as SessionId
/** The session's pinned installation (POD-6546): argv[0] comes from here. */
const CONTEXT = testHarnessContext({ kind: 'claude-code', executable: '/bin/claude' })

const FACTS = claudeEngineFacts({
  kind: manifestFor('claude-code')!.kind,
  inventory: manifestFor('claude-code')!.inventory,
})

function fakeAttachment(opts: { lease?: boolean; childPid?: number } = {}): EngineAttachment & {
  writes: string[]
  signals: number[]
  disposed: boolean
  emitStdout(text: string): void
  exit(code: number, signal: number): void
  lose(loss: EngineChannelLoss): void
} {
  const writes: string[] = []
  const signals: number[] = []
  const dataCbs = new Set<(seq: bigint, data: Buffer) => void>()
  const exitCbs = new Set<(code: number, signal: number) => void>()
  const lostCbs = new Set<(loss: EngineChannelLoss) => void>()
  const attachment = {
    writes,
    signals,
    disposed: false,
    ready: Promise.resolve({
      lease: opts.lease ?? true,
      ...(opts.childPid !== undefined ? { childPid: opts.childPid } : {}),
    }),
    connection: {
      onData: (cb: (seq: bigint, data: Buffer) => void) => {
        dataCbs.add(cb)
        return () => dataCbs.delete(cb)
      },
      onExit: (cb: (code: number, signal: number) => void) => {
        exitCbs.add(cb)
        return () => exitCbs.delete(cb)
      },
      onLost: (cb: (loss: EngineChannelLoss) => void) => {
        lostCbs.add(cb)
        return () => lostCbs.delete(cb)
      },
      signal: (signum: number) => {
        signals.push(signum)
      },
      write: async (data: Uint8Array) => {
        writes.push(Buffer.from(data).toString('utf8'))
        return data.byteLength
      },
    },
    dispose: () => {
      attachment.disposed = true
    },
    emitStdout: (text: string) => {
      for (const cb of [...dataCbs]) cb(0n, Buffer.from(text))
    },
    exit: (code: number, signal: number) => {
      for (const cb of [...exitCbs]) cb(code, signal)
    },
    lose: (loss: EngineChannelLoss) => {
      for (const cb of [...lostCbs]) cb(loss)
    },
  }
  return attachment
}

/**
 * Both ports the family consumes, built from one set of hooks: the
 * session-owned process verbs (`engines`) carry the behavior under test,
 * while the scope port (`supervision`) answers nothing on this platform.
 * Spread at the call site: `fakePorts({ spawn: ... })`.
 */
function fakePorts(hooks: {
  engineAlive?: boolean
  attach?: ReturnType<typeof fakeAttachment>
  spawn?: ReturnType<typeof fakeAttachment>
  destroyed?: string[]
}): {
  supervision: Pick<EngineSupervisor, 'scopeUnitFor'>
  engines: EngineProcessOwner
  spawned: TestEngineSpawn[]
} {
  const spawned: TestEngineSpawn[] = []
  return {
    spawned,
    supervision: { scopeUnitFor: () => undefined },
    engines: {
      startEngine: async (req) => {
        spawned.push(flattenEngineSpawn(req))
        if (!hooks.spawn) throw new Error('unexpected startEngine')
        return { attachment: hooks.spawn }
      },
      reattachEngine: async () => {
        if (!hooks.attach) throw new Error('unexpected reattachEngine')
        return { attachment: hooks.attach }
      },
      engineAlive: async () => hooks.engineAlive ?? false,
      destroyEngine: async (label) => {
        hooks.destroyed?.push(label)
      },
    },
  }
}

/** The session layer's binding record for this family, in memory. */
function journalStore(): MemoryBindingRecords<ClaudeEngineJournalEntry> {
  return createMemoryBindingRecords<ClaudeEngineJournalEntry>()
}

function hostDeps(
  ports: { supervision: Pick<EngineSupervisor, 'scopeUnitFor'>; engines: EngineProcessOwner },
  journal: MemoryBindingRecords<ClaudeEngineJournalEntry>,
  extra: Partial<ClaudeEngineHostDeps> = {},
): ClaudeEngineHostDeps {
  return {
    facts: FACTS,
    supervision: ports.supervision,
    engines: {
      ...ports.engines,
      bound: journal.bound,
      released: journal.released,
      recorded: journal.recorded,
    },
    buildEnv: ({ sessionEnv }) => ({ ...(sessionEnv ?? {}) }),
    gracefulExitMs: 50,
    homeDir: '/state/agent-home',
    ...testEngineTerms(),
    harnessContextFor: async () => CONTEXT,
    ...extra,
  }
}

function turnInput(text = 'hello', resumeValue = 'resume-1', fresh = true) {
  return {
    sessionId: SESSION_ID,
    spec: {
      harnessContext: CONTEXT,
      ...testSessionTerms(),
      workdir: '/project',
      model: {},
      instructions: { supported: false as const, reason: 'fixture' },
      mcpServers: { supported: false as const, reason: 'fixture' },
    },
    turn: { text },
    resumeValue,
    newConversation: fresh,
    userMessageUuid: USER_UUID,
    onPartialText: () => {},
    onPermission: () => {},
  } as unknown as Parameters<ReturnType<typeof createClaudeEngineHost>['startTurn']>[0]
}

const frame = (value: unknown): string => JSON.stringify(value)
const USER_UUID = '0190f2a4-7c1e-7d3a-9b5e-2f6c8d4a1e70'

/** Drive the stub CLI side: answer initialize, report a session, end a turn. */
function answerHandshake(
  attachment: ReturnType<typeof fakeAttachment>,
  sessionId = 'claude-native-1',
): void {
  const init = attachment.writes
    .map((line) => JSON.parse(line))
    .find((msg) => msg.type === 'control_request' && msg.request?.subtype === 'initialize')
  expect(init).toBeDefined()
  attachment.emitStdout(
    `${frame({ type: 'control_response', response: { subtype: 'success', request_id: init.request_id, response: {} } })}\n`,
  )
  attachment.emitStdout(`${frame({ type: 'system', subtype: 'init', session_id: sessionId })}\n`)
}

function endTurn(attachment: ReturnType<typeof fakeAttachment>, output = 'answered'): void {
  attachment.emitStdout(`${frame({ type: 'result', subtype: 'success', result: output })}\n`)
}

describe('the claude stream engine journal and a delivered credential (epic Task 5)', () => {
  /** Obviously fake. */
  const PLANTED = 'sk-FAKE-planted-claude-journal-0005'

  it('journals no secret the session layer delivered at engine start', async () => {
    const attachment = fakeAttachment({ childPid: 4343 })
    const { supervision, engines, spawned } = fakePorts({ spawn: attachment })
    // The daemon's session layer applies the session's credential BELOW the
    // family, at the one place every engine starts (SessionEngineScope).
    const delivering: EngineProcessOwner = {
      ...engines,
      startEngine: (req) =>
        engines.startEngine({
          ...req,
          env: { ...req.env, ANTHROPIC_API_KEY: PLANTED },
          stripEnv: req.stripEnv.filter((key) => key !== 'ANTHROPIC_API_KEY'),
        }),
    }
    const journal = journalStore()
    const host = createClaudeEngineHost(hostDeps({ supervision, engines: delivering }, journal))
    const handle = host.startTurn(turnInput())
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    // Canary: the engine process was handed the secret.
    expect(spawned[0]?.env.ANTHROPIC_API_KEY).toBe(PLANTED)
    answerHandshake(attachment, 'claude-native-journal')
    await vi.waitFor(() =>
      expect(
        attachment.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user'),
      ).toBe(true),
    )
    endTurn(attachment)
    await handle.done
    const entry = journal.recorded(SESSION_ID)
    expect(entry?.claudeSessionId).toBe('claude-native-journal')
    const written = JSON.stringify(entry)
    expect(written).not.toContain(PLANTED)
    expect(written).not.toContain(Buffer.from(PLANTED).toString('base64'))
  })
})

describe('a lost channel to the claude engine (POD-9253)', () => {
  const users = (attachment: ReturnType<typeof fakeAttachment>) =>
    attachment.writes.filter((line) => JSON.parse(line).type === 'user').length

  async function openTurn(hooks: Parameters<typeof fakePorts>[0]) {
    const attachment = hooks.spawn as ReturnType<typeof fakeAttachment>
    const ports = fakePorts(hooks)
    const host = createClaudeEngineHost(hostDeps(ports, journalStore()))
    const handle = host.startTurn(turnInput('first', 'conversation-1'))
    await vi.waitFor(() => expect(ports.spawned).toHaveLength(1))
    answerHandshake(attachment, 'conversation-1')
    await vi.waitFor(() => expect(users(attachment)).toBe(1))
    return { host, handle, ports }
  }

  it('fails the turn, ends an engine that may hold half a line, and starts afresh', async () => {
    const first = fakeAttachment({ childPid: 1 })
    const hooks = { spawn: first, destroyed: [] as string[], engineAlive: false }
    const { host, handle, ports } = await openTurn(hooks)

    first.lose({ detail: 'the connection dropped', inputUncertain: true })
    await expect(handle.done).rejects.toThrow(
      'Podium lost its connection to Claude before the turn finished: the connection dropped',
    )
    // The line was written: unproven, never a refusal that invites a resend...
    const refused = await handle.accepted?.catch((error: unknown) => error)
    expect(wasNeverSent(refused)).toBe(false)
    // ...until the engine is gone and the transcript can settle it.
    await handle.exited
    expect(hooks.destroyed).toEqual(['podium-cl-claude-engine-session'])

    const second = fakeAttachment({ childPid: 2 })
    hooks.spawn = second
    const next = host.startTurn(turnInput('again', 'conversation-1', false))
    await vi.waitFor(() => expect(ports.spawned).toHaveLength(2))
    expect(first.disposed).toBe(true)
    answerHandshake(second, 'conversation-1')
    await vi.waitFor(() => expect(users(second)).toBe(1))
    endTurn(second)
    await expect(next.done).resolves.toMatchObject({ output: 'answered' })
    expect(users(first)).toBe(1)
    host.releaseEngines()
  })

  it('keeps an engine whose input is whole: the next turn adopts it', async () => {
    const first = fakeAttachment({ childPid: 1 })
    const survivor = fakeAttachment({ childPid: 1 })
    const hooks = {
      spawn: first,
      attach: survivor,
      destroyed: [] as string[],
      engineAlive: true,
    }
    // Nothing owns the label yet; the first turn spawns.
    const alive = { now: false }
    const ports = fakePorts(hooks)
    ports.engines.engineAlive = async () => alive.now
    const host = createClaudeEngineHost(hostDeps(ports, journalStore()))
    const handle = host.startTurn(turnInput('first', 'conversation-1'))
    await vi.waitFor(() => expect(ports.spawned).toHaveLength(1))
    answerHandshake(first, 'conversation-1')
    await vi.waitFor(() => expect(users(first)).toBe(1))
    alive.now = true

    first.lose({ detail: 'its host could not be reached again', inputUncertain: false })
    await expect(handle.done).rejects.toThrow('could not be reached')

    const next = host.startTurn(turnInput('again', 'conversation-1', false))
    await vi.waitFor(() => expect(survivor.writes).toHaveLength(1))
    expect(first.disposed).toBe(true)
    answerHandshake(survivor, 'conversation-1')
    await vi.waitFor(() => expect(users(survivor)).toBe(1))
    endTurn(survivor)
    await expect(next.done).resolves.toMatchObject({ output: 'answered' })
    expect(hooks.destroyed).toEqual([])
    expect(ports.spawned).toHaveLength(1)
    host.releaseEngines()
  })
})

describe('the claude stream engine host', () => {
  it('reuses matching settings and resumes the conversation when model or effort changes', async () => {
    const hooks = { spawn: fakeAttachment({ childPid: 4242 }), destroyed: [] as string[] }
    const ports = fakePorts(hooks)
    const host = createClaudeEngineHost(hostDeps(ports, journalStore()))
    const input = turnInput('first', 'conversation-1')
    const run = async (model: { model?: string; effort?: string }, fresh = false) => {
      const users = () =>
        hooks.spawn.writes.filter((line) => JSON.parse(line).type === 'user').length
      const before = users()
      const handle = host.startTurn({
        ...input,
        newConversation: fresh,
        spec: { ...input.spec, model },
      })
      await vi.waitFor(() =>
        expect(hooks.spawn.writes.some((line) => JSON.parse(line).type === 'control_request')).toBe(
          true,
        ),
      )
      if (!hooks.spawn.writes.some((line) => JSON.parse(line).type === 'user')) {
        answerHandshake(hooks.spawn, 'conversation-1')
      }
      await vi.waitFor(() => expect(users()).toBe(before + 1))
      endTurn(hooks.spawn)
      await handle.done
    }

    await run({ model: 'opus', effort: 'high' }, true)
    expect(ports.spawned).toHaveLength(1)
    await run({ model: 'opus', effort: 'high' })
    expect(ports.spawned).toHaveLength(1)

    for (const policy of [
      { model: 'sonnet', effort: 'high' },
      { model: 'sonnet', effort: 'low' },
      { model: 'auto', effort: 'auto' },
    ]) {
      hooks.spawn = fakeAttachment({ childPid: 5000 + ports.spawned.length })
      const before = ports.spawned.length
      await run(policy)
      expect(ports.spawned).toHaveLength(before + 1)
      const args = ports.spawned.at(-1)!.args
      expect(args).toContain('--resume')
      expect(args[args.indexOf('--resume') + 1]).toBe('conversation-1')
      expect(args).not.toContain('--session-id')
      if (policy.model === 'auto') {
        expect(args).not.toContain('--model')
        expect(args).not.toContain('--effort')
      } else {
        expect(args[args.indexOf('--model') + 1]).toBe(policy.model)
        expect(args[args.indexOf('--effort') + 1]).toBe(policy.effort)
      }
    }
    expect(hooks.destroyed).toHaveLength(3)
    host.releaseEngines()
  })

  it('does not end an engine for a model change when its conversation is gone (POD-9290)', async () => {
    const attachment = fakeAttachment({ childPid: 4242 })
    const destroyed: string[] = []
    const ports = fakePorts({ spawn: attachment, destroyed })
    const gone = 'The file of this chat is gone.'
    const host = createClaudeEngineHost(
      hostDeps(ports, journalStore(), { conversationGone: async () => gone }),
    )
    const users = () => attachment.writes.filter((line) => JSON.parse(line).type === 'user').length
    const input = turnInput('first', 'conversation-1')
    const model = { model: 'opus', effort: 'high' }
    const first = host.startTurn({ ...input, spec: { ...input.spec, model } })
    await vi.waitFor(() => expect(attachment.writes.length).toBeGreaterThan(0))
    answerHandshake(attachment, 'conversation-1')
    await vi.waitFor(() => expect(users()).toBe(1))
    endTurn(attachment)
    await first.done

    // The message itself names another model: refused with the reason, and never sent.
    const next = { ...input, newConversation: false, spec: { ...input.spec, model } }
    const asked = host.startTurn({
      ...next,
      turn: { ...input.turn, overrides: { supported: true, value: { model: 'sonnet' } } },
    })
    asked.done.catch(() => {})
    const refusal = await asked.accepted.then(
      () => undefined,
      (error: Error) => error,
    )
    expect(refusal?.message).toBe(gone)
    expect(wasNeverSent(refusal)).toBe(true)

    // A policy saved before is not worth the conversation: the message goes to the same engine.
    const kept = host.startTurn({ ...next, spec: { ...input.spec, model: { model: 'sonnet' } } })
    await vi.waitFor(() => expect(users()).toBe(2))
    endTurn(attachment)
    await kept.done
    expect(ports.spawned).toHaveLength(1)
    expect(destroyed).toEqual([])
    host.releaseEngines()
  })

  it('never launches an engine for an opaque native read and observes across turns', async () => {
    const attachment = fakeAttachment()
    const ports = fakePorts({ spawn: attachment })
    const host = createClaudeEngineHost(hostDeps(ports, journalStore()))
    await expect(
      host.requestNative!(SESSION_ID, { synthetic: 'read' }, { timeoutMs: 100 }),
    ).rejects.toThrow('No running Claude engine')
    expect(ports.spawned).toHaveLength(0)
    const raw: unknown[] = []
    const off = host.observeNative!(SESSION_ID, (payload) => raw.push(payload))
    const turn = host.startTurn(turnInput())
    await vi.waitFor(() => expect(ports.spawned).toHaveLength(1))
    answerHandshake(attachment)
    await vi.waitFor(() =>
      expect(attachment.writes.some((line) => JSON.parse(line).type === 'user')).toBe(true),
    )
    endTurn(attachment)
    await turn.done
    const read = host.requestNative!(SESSION_ID, { synthetic: 'read' }, { timeoutMs: 500 })
    await vi.waitFor(() =>
      expect(
        attachment.writes
          .map((line) => JSON.parse(line))
          .some((value) => value.request?.synthetic === 'read'),
      ).toBe(true),
    )
    const request = attachment.writes.map((line) => JSON.parse(line)).at(-1)
    attachment.emitStdout(
      `${frame({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: { opaque: 'answer' } } })}\n`,
    )
    await expect(read).resolves.toEqual({ opaque: 'answer' })
    expect(raw).toHaveLength(4)
    off()
    attachment.emitStdout(`${frame({ type: 'synthetic', opaque: true })}\n`)
    expect(raw).toHaveLength(4)
    expect(ports.spawned).toHaveLength(1)
    host.releaseEngines()
  })
  it('spawns the engine under the host and journals the harness session id', async () => {
    const attachment = fakeAttachment({ childPid: 4242 })
    const { supervision, engines, spawned } = fakePorts({ spawn: attachment })
    const journal = journalStore()
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journal))

    const handle = host.startTurn(turnInput())
    // The spawn raced the test's next line; the handshake answer waits for it.
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    expect(spawned[0]).toMatchObject({
      label: 'podium-cl-claude-engine-session',
      cmd: '/bin/claude',
      cwd: '/project',
    })
    expect(spawned[0]?.args).toContain('--input-format')
    expect(spawned[0]?.args).toContain('--session-id')
    const args = spawned[0]!.args
    // The default posture's mode, from the Claude posture section (POD-6858).
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto')
    expect(args[args.indexOf('--permission-prompt-tool') + 1]).toBe('stdio')
    expect(spawned[0]?.env).toMatchObject({
      HOME: '/state/agent-home',
      CLAUDE_CONFIG_DIR: '/state/agent-home/.claude',
    })
    answerHandshake(attachment, 'claude-native-1')
    await vi.waitFor(() =>
      expect(
        attachment.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user'),
      ).toBe(true),
    )
    endTurn(attachment)
    await expect(handle.done).resolves.toMatchObject({
      resumeValue: 'claude-native-1',
      output: 'answered',
    })
    const entry = journal.recorded(SESSION_ID)
    expect(entry).toMatchObject({
      sessionId: SESSION_ID,
      claudeSessionId: 'claude-native-1',
      workdir: '/project',
      process: { key: 'podium-cl-claude-engine-session', pid: 4242 },
    })
  })

  it('writes the trust key in the .claude.json the engine child reads (POD-6858)', async () => {
    // The instance overlay pins CLAUDE_CONFIG_DIR to <home>/.claude, and Claude
    // reads .claude.json from there: a key in <home>/.claude.json would never
    // reach the engine.
    const attachment = fakeAttachment({ childPid: 4243 })
    const ports = fakePorts({ spawn: attachment })
    const terms: unknown[] = []
    const engines = {
      ...ports.engines,
      startEngine: async (req: Parameters<typeof ports.engines.startEngine>[0]) => {
        terms.push(req.command.terms)
        return ports.engines.startEngine(req)
      },
    }
    const host = createClaudeEngineHost(
      hostDeps({ supervision: ports.supervision, engines }, journalStore()),
    )
    host.startTurn(turnInput())
    await vi.waitFor(() => expect(terms).toHaveLength(1))
    expect(terms[0]).toMatchObject({
      homeEdits: [
        {
          kind: 'json-key',
          file: '/state/agent-home/.claude/.claude.json',
          path: ['projects', '/project', 'hasTrustDialogAccepted'],
          value: true,
          serves: 'workspace-trust',
          createIfMissing: true,
        },
      ],
      requestedMode: 'auto',
      unmet: [],
    })
    expect(ports.spawned[0]?.env).toMatchObject({
      CLAUDE_CONFIG_DIR: '/state/agent-home/.claude',
    })
  })

  it('reports the engine identity the generic server reap measures (POD-4612)', async () => {
    const attachment = fakeAttachment({ childPid: 4242 })
    const { engines, spawned } = fakePorts({ spawn: attachment })
    const supervision = { scopeUnitFor: (label: string) => `podium-scope-${label}.scope` }
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journalStore()))
    const label = 'podium-cl-claude-engine-session'

    // Before any engine: the durable key and the scope it would run in — the
    // scope is what lets a reap measure "nothing is running" — and no pid.
    expect(host.processFor?.(SESSION_ID)).toEqual({
      key: label,
      scopeUnit: `podium-scope-${label}.scope`,
    })

    const turn = host.startTurn(turnInput())
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    answerHandshake(attachment)
    await vi.waitFor(() =>
      expect(
        attachment.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user'),
      ).toBe(true),
    )
    endTurn(attachment)
    await turn.done

    // Held: the pid this generation's own attachment reported.
    expect(host.processFor?.(SESSION_ID)).toEqual({
      key: label,
      scopeUnit: `podium-scope-${label}.scope`,
      pid: 4242,
    })

    // Stopped: the hold is gone, so no pid survives into a later reap.
    const stopping = host.stopEngine(SESSION_ID, false)
    attachment.exit(0, 0)
    await stopping
    expect(host.processFor?.(SESSION_ID)).toEqual({
      key: label,
      scopeUnit: `podium-scope-${label}.scope`,
    })
  })

  it('reuses the held engine for the next turn', async () => {
    const attachment = fakeAttachment({ childPid: 4242 })
    const { supervision, engines, spawned } = fakePorts({ spawn: attachment })
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journalStore()))

    const first = host.startTurn(turnInput('one', 'resume-1', true))
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    answerHandshake(attachment, 'claude-native-1')
    await vi.waitFor(() =>
      expect(
        attachment.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user'),
      ).toBe(true),
    )
    endTurn(attachment, 'first')
    await expect(first.done).resolves.toMatchObject({ output: 'first' })

    const second = host.startTurn(turnInput('two', 'claude-native-1', false))
    // The second turn binds asynchronously (even to a held engine); its
    // result can only complete a turn the engine has received.
    await vi.waitFor(() =>
      expect(
        attachment.writes.map((line) => JSON.parse(line)).filter((msg) => msg.type === 'user'),
      ).toHaveLength(2),
    )
    endTurn(attachment, 'second')
    await expect(second.done).resolves.toMatchObject({
      resumeValue: 'claude-native-1',
      output: 'second',
    })
    // One engine, two turns — and the second turn carried no resume dance.
    expect(spawned).toHaveLength(1)
    const users = attachment.writes
      .map((line) => JSON.parse(line))
      .filter((msg) => msg.type === 'user')
    expect(users).toHaveLength(2)
  })

  it('adopts the surviving engine after a restart and completes the turn on it', async () => {
    const attachment = fakeAttachment({ childPid: 9999 })
    const { supervision, engines, spawned } = fakePorts({ engineAlive: true, attach: attachment })
    const journal = journalStore()
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journal))

    const handle = host.startTurn(turnInput('survive this', 'resume-1', false))
    await vi.waitFor(() =>
      expect(
        attachment.writes
          .map((line) => JSON.parse(line))
          .some((msg) => msg.type === 'control_request' && msg.request?.subtype === 'initialize'),
      ).toBe(true),
    )
    // Adopted, not spawned: the child predates this generation.
    expect(spawned).toHaveLength(0)
    // The survivor reports its own session; the turn sent after adopt
    // completes on it. The user line goes out asynchronously once the fresh
    // handshake is answered — the completion must wait for it.
    answerHandshake(attachment, 'claude-native-1')
    await vi.waitFor(() =>
      expect(
        attachment.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user'),
      ).toBe(true),
    )
    endTurn(attachment, 'survived')
    await expect(handle.done).resolves.toMatchObject({
      resumeValue: 'claude-native-1',
      output: 'survived',
    })
    expect(journal.recorded(SESSION_ID)?.process).toMatchObject({
      key: 'podium-cl-claude-engine-session',
      pid: 9999,
    })
  })

  it('writes the line under the turn uuid and is accepted on the CLI ack of it (POD-4836)', async () => {
    const attachment = fakeAttachment({ childPid: 4242 })
    const { supervision, engines, spawned } = fakePorts({ spawn: attachment })
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journalStore()))
    const handle = host.startTurn(turnInput())
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    expect(spawned[0]?.args).toContain('--replay-user-messages')
    answerHandshake(attachment)
    await vi.waitFor(() =>
      expect(
        attachment.writes.map((line) => JSON.parse(line)).find((msg) => msg.type === 'user')?.uuid,
      ).toBe(USER_UUID),
    )
    let acked = false
    void handle.accepted.then(() => {
      acked = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(acked).toBe(false)
    attachment.emitStdout(
      `${frame({ type: 'command_lifecycle', command_uuid: USER_UUID, state: 'queued' })}\n`,
    )
    await expect(handle.accepted).resolves.toBeUndefined()
    endTurn(attachment)
    await expect(handle.done).resolves.toMatchObject({ output: 'answered' })
  })

  it('refuses loudly when another daemon holds the writer lease', async () => {
    const attachment = fakeAttachment({ lease: false })
    const { supervision, engines } = fakePorts({ engineAlive: true, attach: attachment })
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journalStore()))
    const handle = host.startTurn(turnInput())
    await expect(handle.done).rejects.toBeInstanceOf(ClaudeEngineLeaseRefused)
    // No line was written, so none was accepted.
    await expect(handle.accepted).rejects.toBeInstanceOf(ClaudeEngineLeaseRefused)
  })

  it('reaps a stillborn engine and reports the bind failure', async () => {
    const attachment = fakeAttachment({ childPid: 1111 })
    const destroyed: string[] = []
    const { supervision, engines } = fakePorts({ spawn: attachment, destroyed })
    const journal = journalStore()
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journal))
    const handle = host.startTurn(turnInput())
    await vi.waitFor(() =>
      expect(
        attachment.writes
          .map((line) => JSON.parse(line))
          .some((msg) => msg.type === 'control_request' && msg.request?.subtype === 'initialize'),
      ).toBe(true),
    )
    // Initialize is answered with an error: the engine never binds.
    const init = attachment.writes
      .map((line) => JSON.parse(line))
      .find((msg) => msg.type === 'control_request' && msg.request?.subtype === 'initialize')
    attachment.emitStdout(
      `${frame({ type: 'control_response', response: { subtype: 'error', request_id: init.request_id, error: 'nope' } })}\n`,
    )
    await expect(handle.done).rejects.toBeInstanceOf(EngineBindUnrecoverable)
    await expect(handle.accepted).rejects.toBeInstanceOf(EngineBindUnrecoverable)
    await vi.waitFor(() => expect(destroyed).toEqual(['podium-cl-claude-engine-session']))
    expect(journal.recorded(SESSION_ID)).toBeUndefined()
  })

  it('stops the engine with a scope sweep, retiring the journal only on retire', async () => {
    const attachment = fakeAttachment({ childPid: 4242 })
    const destroyed: string[] = []
    const { supervision, engines, spawned } = fakePorts({ spawn: attachment, destroyed })
    const journal = journalStore()
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journal))
    const handle = host.startTurn(turnInput())
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    answerHandshake(attachment, 'claude-native-1')
    await vi.waitFor(() =>
      expect(
        attachment.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user'),
      ).toBe(true),
    )
    // Hibernate: the engine ends but the journal stays for the later resume.
    const stopping = host.stopEngine(SESSION_ID, false)
    attachment.exit(0, 0)
    await stopping
    expect(attachment.signals).toContain(15)
    expect(destroyed).toEqual(['podium-cl-claude-engine-session'])
    expect(journal.recorded(SESSION_ID)).toBeDefined()

    // Retire: the journal goes with the session.
    const attachment2 = fakeAttachment({ childPid: 5555 })
    const {
      supervision: supervision2,
      engines: engines2,
      spawned: spawned2,
    } = fakePorts({ spawn: attachment2 })
    const host2 = createClaudeEngineHost(
      hostDeps({ supervision: supervision2, engines: engines2 }, journal),
    )
    const handle2: ClaudeSdkTurnHandle = host2.startTurn(turnInput())
    void handle2
    await vi.waitFor(() => expect(spawned2).toHaveLength(1))
    answerHandshake(attachment2, 'claude-native-2')
    await vi.waitFor(() =>
      expect(journal.recorded(SESSION_ID)?.claudeSessionId).toBe('claude-native-2'),
    )
    const retiring = host2.stopEngine(SESSION_ID, true)
    attachment2.exit(0, 0)
    await retiring
    expect(journal.recorded(SESSION_ID)).toBeUndefined()
    await handle.done.catch(() => {})
  })

  it('releases holds without ending engines on dispose', async () => {
    const attachment = fakeAttachment({ childPid: 4242 })
    const destroyed: string[] = []
    const { supervision, engines, spawned } = fakePorts({ spawn: attachment, destroyed })
    const journal = journalStore()
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journal))
    host.startTurn(turnInput())
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    host.releaseEngines()
    expect(attachment.disposed).toBe(true)
    expect(destroyed).toEqual([])
    // The journal stays: the next generation adopts the survivor.
    answerHandshake(attachment, 'claude-native-1')
    await vi.waitFor(() => expect(journal.recorded(SESSION_ID)).toBeDefined())
  })

  it('escalates a silent interrupt with SIGINT through the host', async () => {
    vi.useFakeTimers()
    try {
      const attachment = fakeAttachment({ childPid: 4242 })
      const { supervision, engines, spawned } = fakePorts({ spawn: attachment })
      const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journalStore()))
      const handle = host.startTurn(turnInput())
      // Let the async bind run under fake timers.
      const binding = (async () => {
        for (let i = 0; i < 50 && spawned.length === 0; i++) {
          await vi.advanceTimersByTimeAsync(10)
        }
      })()
      await binding
      answerHandshake(attachment, 'claude-native-1')
      for (let i = 0; i < 50; i++) {
        const users = attachment.writes
          .map((line) => JSON.parse(line))
          .filter((msg) => msg.type === 'user')
        if (users.length > 0) break
        await vi.advanceTimersByTimeAsync(10)
      }
      const interrupt = handle.requestInterrupt
      if (!interrupt) throw new Error('the engine turn owes an interrupt answer')
      const ack = interrupt()
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(ack).resolves.toMatchObject({ outcome: 'unconfirmed' })
      expect(attachment.signals).toContain(2)
      host.releaseEngines()
    } finally {
      vi.useRealTimers()
    }
  }, 30_000)
})

describe('attachments on the user line (POD-6093)', () => {
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const ref = (over: Partial<AttachmentRef>): AttachmentRef => ({
    id: 'a1',
    path: '/staged/a1.png',
    filename: 'shot.png',
    mediaType: 'image/png',
    kind: 'image',
    ...over,
  })

  it('carries an image as a base64 block and a file as its path ahead of the text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'podium-claude-attach-'))
    const image = ref({ path: join(dir, 'a1.png') })
    await writeFile(image.path, PNG)
    const zip = ref({
      id: 'a2',
      path: join(dir, 'a2.zip'),
      filename: 'bundle.zip',
      mediaType: 'application/zip',
      kind: 'file',
    })
    const attachment = fakeAttachment()
    const { supervision, engines } = fakePorts({ spawn: attachment })
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journalStore()))
    const input = turnInput('what is in these?')
    const handle = host.startTurn({
      ...input,
      turn: { text: 'what is in these?', attachments: [image, zip] },
    })
    await vi.waitFor(() => expect(attachment.writes.length).toBeGreaterThan(0))
    answerHandshake(attachment)
    let line: { message: { content: unknown } } | undefined
    await vi.waitFor(() => {
      line = attachment.writes.map((raw) => JSON.parse(raw)).find((msg) => msg.type === 'user')
      expect(line).toBeDefined()
    })
    expect(line?.message.content).toEqual([
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: Buffer.from(PNG).toString('base64'),
        },
      },
      { type: 'text', text: `${zip.path}\nwhat is in these?` },
    ])
    endTurn(attachment)
    await expect(handle.done).resolves.toMatchObject({ output: 'answered' })
  })

  it('refuses a turn whose image cannot be read, before an engine is started', async () => {
    const attachment = fakeAttachment()
    const { supervision, engines, spawned } = fakePorts({ spawn: attachment })
    const host = createClaudeEngineHost(hostDeps({ supervision, engines }, journalStore()))
    const input = turnInput()
    const handle = host.startTurn({
      ...input,
      turn: { text: 'look', attachments: [ref({ path: '/nonexistent/podium/a1.png' })] },
    })
    const refused = await handle.accepted.then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(wasNeverSent(refused)).toBe(true)
    expect(spawned).toHaveLength(0)
  })

  it('keeps a plain turn a plain string, and an image-only turn free of an empty text block', async () => {
    await expect(claudeUserContentFor({ text: 'hi' })).resolves.toBe('hi')
    const read = async () => PNG
    await expect(claudeUserContentFor({ text: '', attachments: [ref({})] }, read)).resolves.toEqual(
      [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: Buffer.from(PNG).toString('base64'),
          },
        },
      ],
    )
  })

  it('sends an image the provider cannot show as pixels as a path instead', async () => {
    const svg = ref({ path: '/staged/a3.svg', filename: 'logo.svg', mediaType: 'image/svg+xml' })
    const read = vi.fn(async () => PNG)
    await expect(claudeUserContentFor({ text: 'see', attachments: [svg] }, read)).resolves.toEqual([
      { type: 'text', text: '/staged/a3.svg\nsee' },
    ])
    expect(read).not.toHaveBeenCalled()
  })
})

describe('work beyond a turn (POD-9322)', () => {
  const SESSION = 'sess-beyond' as SessionId
  const host = (alive: boolean, output: Buffer | undefined) => {
    const read: string[] = []
    const ports = fakePorts({ engineAlive: alive })
    ports.engines.readEngineOutput = async (label) => {
      read.push(label)
      return output
    }
    const deps = hostDeps(ports, journalStore())
    deps.engines = { ...deps.engines, readEngineOutput: ports.engines.readEngineOutput } as never
    return { read, engine: createClaudeEngineHost(deps) }
  }
  const tasks = (n: number) =>
    Buffer.from(
      `${JSON.stringify({ type: 'result' })}\n${JSON.stringify({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: Array.from({ length: n }, (_, i) => ({ task_id: `t${i}` })),
      })}\n`,
    )

  it('is read from the output of the engine under the session label, attached or not', async () => {
    const busy = host(true, tasks(1))
    expect(await busy.engine.workBeyondTurn?.(SESSION)).toBe(true)
    expect(busy.read).toEqual([`podium-cl-${SESSION}`])
    expect(await host(true, tasks(0)).engine.workBeyondTurn?.(SESSION)).toBe(false)
  })

  it('is none without an engine, and unknown when the output cannot be read', async () => {
    const gone = host(false, tasks(1))
    expect(await gone.engine.workBeyondTurn?.(SESSION)).toBe(false)
    expect(gone.read).toEqual([])
    expect(await host(true, undefined).engine.workBeyondTurn?.(SESSION)).toBeUndefined()
  })
})
