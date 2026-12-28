/**
 * A CLAUDE TURN KEEPS RUNNING THROUGH A DAEMON UPDATE (POD-9262).
 *
 * The daemon stops in order for an update. It used to interrupt every open
 * turn on the way out, so each update cancelled whatever Claude was doing, and
 * the next daemon showed the session as idle. server-host-survival kills its
 * first generation, which never runs that code; here both lives stop in order.
 *
 * Integration lane: the real podium-host, with a stand-in for the CLI.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serverFamilyLaunch } from '@podium/harness/driver/testing'
import type { SessionId } from '@podium/model'
import { createDurableProcess, resolveHostBin } from '@podium/process/durable'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { releaseTestReportStores } from '../fixtures/report-store'
import { claudeLabel, claudeLife } from '../test-support/claude-life'
import { stubHarnessContext } from '../test-support/stub-harness-context'

/** The CLI's stream-json side: acks a line, runs it until told to finish, and
 *  ends the turn on an interrupt. Every message it reads goes to a log. */
const STUB = `
const fs = require('node:fs')
if (process.argv.includes('--version')) { console.log('2.1.358 (Claude Code)'); process.exit(0) }
const dir = process.env.STUB_DIR
const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
fs.appendFileSync(dir + '/pids', process.pid + '\\n')
let open = 0
const waitingFor = new Set()
const end = (result) => { if (open) { open = 0; say({ type: 'result', ...result }) } }
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  fs.appendFileSync(dir + '/read', (m.request ? m.request.subtype : m.type) + '\\n')
  if (m.type === 'control_response') { waitingFor.delete(m.response.request_id); return }
  if (m.type === 'control_request') {
    say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
    if (m.request.subtype === 'interrupt') end({ subtype: 'error_during_execution' })
  } else if (m.type === 'user') {
    open += 1
    say({ type: 'command_lifecycle', command_uuid: m.uuid, state: 'queued' })
    say({ type: 'command_lifecycle', command_uuid: m.uuid, state: 'started' })
  }
})
setInterval(() => {
  if (open && fs.existsSync(dir + '/ask')) {
    fs.rmSync(dir + '/ask')
    say({ type: 'control_request', request_id: 'in-the-gap', request: { subtype: 'hook_callback', callback_id: 'podium_boundary_UserPromptSubmit', input: {} } })
    say({ type: 'control_request', request_id: 'question', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'a' }, tool_use_id: 't1' } })
    fs.appendFileSync(dir + '/asked', '')
    waitingFor.add('in-the-gap').add('question')
  }
  if (waitingFor.size) return
  if (open && fs.existsSync(dir + '/finish')) { fs.rmSync(dir + '/finish'); end({ subtype: 'success', result: 'done' }) }
}, 20)
`

describe.skipIf(resolveHostBin() === undefined)('a Claude turn across a daemon update', () => {
  const KEYS = [
    'PODIUM_STATE_DIR',
    'PODIUM_HOST_SOCKET_DIR',
    'PODIUM_NO_SCOPE',
    'STUB_DIR',
  ] as const
  const saved = KEYS.map((key) => [key, process.env[key]] as const)
  const sessions: SessionId[] = []
  let root = ''
  let claude = ''

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cl-'))
    writeFileSync(join(root, 'stub.cjs'), STUB)
    claude = join(root, 'claude')
    writeFileSync(
      claude,
      `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'stub.cjs')}" "$@"\n`,
    )
    chmodSync(claude, 0o755)
    process.env.PODIUM_HOST_SOCKET_DIR = join(root, 's')
    process.env.PODIUM_NO_SCOPE = '1'
  })
  afterEach(async () => {
    for (const id of sessions.splice(0)) await createDurableProcess().kill(claudeLabel(id))
    releaseTestReportStores()
  })
  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })

  /** A session mid-turn whose daemon has just stopped for an update. */
  async function workingThroughStop(name: string) {
    const dir = join(root, name)
    mkdirSync(join(dir, 'work'), { recursive: true })
    process.env.PODIUM_STATE_DIR = dir
    process.env.STUB_DIR = dir
    const context = stubHarnessContext('claude-code', claude)
    const id = name as SessionId
    sessions.push(id)
    const first = claudeLife(dir, context)
    const handle = await first.runtime.launch(
      serverFamilyLaunch({
        harness: 'claude-code',
        harnessContext: context,
        sessionId: id,
        cwd: join(dir, 'work'),
      }),
    )
    const before = first.collect(handle)
    await handle.send(
      { id: 'm1', text: 'a long task' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await vi.waitFor(() =>
      expect(before.some((e) => e.t === 'turn' && e.ev.ev === 'started')).toBe(true),
    )
    const { turnStartedAt } = await handle.state()
    expect(turnStartedAt).toBeDefined()
    first.stop()
    const read = () => readFileSync(join(dir, 'read'), 'utf8').trim().split('\n')
    const pids = () => readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n')
    const finish = () => writeFileSync(join(dir, 'finish'), '')
    const adopt = async () => {
      const life = claudeLife(dir, context)
      const adopted = await life.runtime.adoptFromJournal(id)
      if (!adopted) throw new Error('nothing was adopted')
      return { life, adopted, events: life.collect(adopted) }
    }
    return { dir, turnStartedAt, read, pids, finish, adopt }
  }

  it('is still that turn in the next daemon, and closes when Claude ends it', async () => {
    const rig = await workingThroughStop('live')
    // Claude asks its daemon something while there is none, and waits for it.
    writeFileSync(join(rig.dir, 'ask'), '')
    await vi.waitFor(() => expect(existsSync(join(rig.dir, 'asked'))).toBe(true))
    const { life, adopted, events } = await rig.adopt()
    // The same turn, under the name a Stop knows it by, waiting for the person.
    await vi.waitFor(async () =>
      expect(await adopted.state()).toMatchObject({
        phase: 'needs_user',
        turnStartedAt: rig.turnStartedAt,
      }),
    )
    await expect(
      adopted.answer('claude-ask-question', { decision: 'allow' }, {}),
    ).resolves.toMatchObject({ ok: true })
    expect(rig.read()).not.toContain('interrupt')

    // A message sent now joins the running turn rather than opening another.
    await adopted.send({ id: 'm2', text: 'and this' }, { origin: 'human', delivery: 'steer' })
    expect(rig.read().filter((line) => line === 'user')).toHaveLength(2)

    rig.finish()
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          t: 'turn',
          turnEpoch: 1,
          ev: expect.objectContaining({ ev: 'completed', turnEpoch: 1, verdict: 'done' }),
        }),
      ),
    )
    expect(events.some((e) => e.t === 'turn' && e.ev.ev === 'started')).toBe(false)
    expect((await adopted.state()).phase).toBe('idle')
    expect(rig.pids()).toHaveLength(1)
    life.stop()
  }, 60_000)

  it('is closed by the next daemon when Claude ended it in between', async () => {
    const rig = await workingThroughStop('ended')
    rig.finish()
    await vi.waitFor(() => expect(existsSync(join(rig.dir, 'finish'))).toBe(false))
    const { life, adopted, events } = await rig.adopt()
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ t: 'turn', ev: expect.objectContaining({ ev: 'completed' }) }),
      ),
    )
    expect((await adopted.state()).phase).toBe('idle')

    // The session goes on in the same process, as the next turn.
    await adopted.send({ id: 'm2', text: 'next' }, { origin: 'human', delivery: 'when-ready' })
    await vi.waitFor(() =>
      expect(events.some((e) => e.t === 'turn' && e.ev.ev === 'started' && e.turnEpoch === 2)).toBe(
        true,
      ),
    )
    expect(rig.pids()).toHaveLength(1)
    life.stop()
  }, 60_000)

  it('leaves the session idle when its engine is gone', async () => {
    const rig = await workingThroughStop('gone')
    await createDurableProcess().kill(claudeLabel('gone' as SessionId))
    const { life, adopted } = await rig.adopt()
    expect((await adopted.state()).phase).toBe('idle')
    life.stop()
  }, 60_000)
})
