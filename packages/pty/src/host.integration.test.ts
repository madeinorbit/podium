/**
 * SPEC-6 acceptance, items 1–11: the podium-host binary driven from Node through
 * the real adapter. Every claim the host makes is exercised against a child
 * that reports its own TIOCGWINSZ and counts every SIGWINCH — only the child
 * can say whether it was signalled.
 *
 * Integration lane (the Rust host, built from the vendored crate on first use;
 * real processes, real ptys); never the unit lane.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createDurableProcess } from './durable-process.js'
import {
  attachHostAgent,
  connectHost,
  createHostFrameDecoder,
  encodeHello,
  encodeHostFrame,
  HOST_TAIL,
  type HostDurableAttachment,
  HostErr,
  HostFrame,
  hostCreateArgs,
  hostHasSession,
  hostSocketDir,
  hostSocketPath,
  killHostSession,
  listLiveHostLabels,
  readHostOutput,
  spawnHostAgent,
  WriterLeaseRefusedError,
} from './host.js'
import { hostBinFeatures, resolveHostBin } from './host-bin.js'
import type { StatusRecord } from './osc-status.js'
import type { DurableAttachment } from './session.js'

/** The Rust host, built from the vendored crate on first use; without one these tests skip. */
const hostAvailable = resolveHostBin() !== undefined

const WINSIZE_FIXTURE = fileURLToPath(new URL('../test/fixtures/winsize-log.mjs', import.meta.url))

/** Prints numbered lines as fast as it can, forever: every byte is accounted for. */
const COUNTING_SRC = `
let n = 0
const tick = () => { for (let i = 0; i < 50; i++) process.stdout.write(\`L\${n++}\\n\`) ; setTimeout(tick, 5) }
tick()
`

let root = ''
let bin = ''
let countingFixture = ''
const saved: Record<string, string | undefined> = {}
const labels: string[] = []
const sessions: DurableAttachment[] = []

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const started = Date.now()
  while (!pred()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await wait(20)
  }
}
function reader(session: DurableAttachment): { text: () => string } {
  let buf = ''
  session.onFrame((f) => {
    buf += Buffer.from(f.data).toString('utf8')
  })
  return { text: () => buf }
}
const winches = (text: string): Array<{ n: number; cols: number; rows: number }> =>
  [...text.matchAll(/SIGWINCH#(\d+) cols=(\d+) rows=(\d+)/g)].map((m) => ({
    n: Number(m[1]),
    cols: Number(m[2]),
    rows: Number(m[3]),
  }))

function label(tag: string): string {
  const l = `podium-host-itest-${process.pid}-${tag}-${labels.length}`
  labels.push(l)
  return l
}

async function spawn(
  tag: string,
  cmd: string,
  args: string[],
  cols = 80,
  rows = 24,
): Promise<HostDurableAttachment> {
  const s = await spawnHostAgent({ label: label(tag), cmd, args, cols, rows })
  sessions.push(s)
  return s
}

/** Raw create, bypassing the adapter: for the stale/live socket and --no-pty cases. */
function rawCreate(args: string[]): { status: number | null; stderr: string } {
  const r = spawnSync(bin, ['create', ...args], { encoding: 'utf8', env: process.env })
  return { status: r.status, stderr: r.stderr ?? '' }
}

beforeAll(() => {
  if (!hostAvailable) return
  root = mkdtempSync(join(tmpdir(), 'podium-host-it-'))
  for (const k of [
    'PODIUM_STATE_DIR',
    'PODIUM_HOST_SOCKET_DIR',
    'PODIUM_NO_SCOPE',
    'PODIUM_HOST_BIN',
  ]) {
    saved[k] = process.env[k]
  }
  process.env.PODIUM_STATE_DIR = join(root, 'state')
  process.env.PODIUM_HOST_SOCKET_DIR = join(root, 'sock')
  process.env.PODIUM_NO_SCOPE = '1' // the scope has its own tests; these drive the host
  delete process.env.PODIUM_HOST_BIN
  bin = resolveHostBin({ fresh: true }) as string
  countingFixture = join(root, 'counting.mjs')
  writeFileSync(countingFixture, COUNTING_SRC)
})

afterEach(async () => {
  for (const s of sessions.splice(0)) {
    try {
      s.dispose()
    } catch {
      // already gone
    }
  }
  for (const l of labels.splice(0)) {
    try {
      await killHostSession(l)
    } catch {
      // already gone
    }
  }
})

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  resolveHostBin({ fresh: true })
  if (root) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!hostAvailable)('podium-host: SPEC-6 acceptance', () => {
  it('OSC 7501 replies require an explicit opt-in on a pty', () => {
    const cmd = { socketPath: 'socket', cwd: '.', cmd: 'child' }
    const pty = { ...cmd, cols: 80, rows: 24 }
    expect(hostCreateArgs(pty)).not.toContain('--agent-status')
    expect(hostCreateArgs({ ...pty, agentStatus: true })).toContain('--agent-status')
    expect(hostCreateArgs({ ...cmd, noPty: true, agentStatus: true })).not.toContain(
      '--agent-status',
    )
  })

  it.each([
    false,
    true,
  ])('OSC 7501 at a tail attach comes from the picture exactly once (watcher %s)', async (watching) => {
    const name = label(watching ? 'watched' : 'alone')
    const signals = mkdtempSync(join(root, 'status-'))
    const go = join(signals, 'go')
    const sent = join(signals, 'sent')
    const child = String.raw`
      stty raw -echo
      printf '\033]7501;?\033\\'
      expected=$(printf '\033]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\033\\')
      answer=$(dd bs=1 count="$3" 2>/dev/null)
      test "$answer" = "$expected"
      printf '\033]7501;state=working\007'
      while ! test -e "$1"; do sleep .01; done
      printf '\033]7501;state=blocked:kind=permission:msg=QXNr\007'
      touch "$2"
      exec sleep 60
    `
    const reply =
      '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'
    const first = await spawnHostAgent({
      label: name,
      cmd: '/bin/sh',
      args: ['-ec', child, 'child', go, sent, String(reply.length)],
      cols: 80,
      rows: 24,
      agentStatus: true,
    })
    sessions.push(first)
    const live: StatusRecord[] = []
    first.onStatus((record) => live.push(record))
    await waitFor(() => live.length > 0, 'support reply and working report')
    expect(live).toEqual([{ id: '', state: 'working' }])

    const watcher = watching ? connectHost(hostSocketPath(name), { mode: 'reader' }) : undefined
    try {
      let watched = ''
      watcher?.onData((_, bytes) => {
        watched += bytes.toString()
      })
      if (watcher) await watcher.welcome
      const closed = new Promise<void>((resolve) => first.connection.onClose(() => resolve()))
      first.dispose()
      await closed
      writeFileSync(go, '')
      await waitFor(() => existsSync(sent), 'child emitted blocked while detached')
      if (watcher) await waitFor(() => watched.includes('state=blocked'), 'watcher saw the report')

      const next = attachHostAgent({ label: name, fromSeq: 'tail', requireLease: true })
      sessions.push(next)
      const seen: StatusRecord[] = []
      next.onStatus((record) => seen.push(record))
      const data = reader(next)
      let pictures = 0
      next.onPicture(() => pictures++)
      await next.ready
      expect(seen).toEqual([])
      for (let i = 1; i <= 2; i++) {
        expect(next.requestPicture()).toBe(true)
        await waitFor(() => pictures === i, 'status picture')
      }
      expect(data.text()).toBe('')
      // Replaying history to draw a viewer must not rewind the observer.
      await next.replay(4096)
      expect(data.text()).toContain('state=working')
      expect(data.text()).not.toContain(reply)
      expect(seen).toEqual([{ id: '', state: 'blocked', kind: 'permission', msg: 'Ask' }])
    } finally {
      watcher?.detach()
    }
  }, 30_000)

  // An old binary built from the feature 3 crate, as with PODIUM_TEST_C_HOST_BIN.
  const oldHost = process.env.PODIUM_TEST_V3_HOST_BIN
  it.skipIf(!oldHost)(
    'OSC 7501 adoption of a level 3 host preserves the child without reporting status',
    async () => {
      const name = label('old')
      const socketPath = hostSocketPath(name)
      mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
      const opts = {
        socketPath,
        cols: 80,
        rows: 24,
        cmd: '/bin/sh',
        cwd: root,
        args: [
          '-ec',
          String.raw`read line; printf 'old:%s\033]7501;state=idle\007' "$line"; exec sleep 60`,
        ],
      }
      expect(hostBinFeatures(oldHost as string)).toBe(3)
      const created = spawnSync(oldHost as string, hostCreateArgs(opts), { encoding: 'utf8' })
      expect(created.status, created.stderr).toBe(0)
      const session = await spawnHostAgent({
        label: name,
        cols: 80,
        rows: 24,
        cmd: '/bin/false',
        agentStatus: true,
      })
      sessions.push(session)
      expect(session.adopted).toBe(true)
      expect((await session.ready).features).toBe(1)
      const seen: StatusRecord[] = []
      session.onStatus((record) => seen.push(record))
      const out = reader(session)
      session.writeBytes(Buffer.from('ping\n'))
      await waitFor(() => out.text().includes('old:ping\x1b]7501;state=idle'), 'original child')
      let picture = false
      session.onPicture(() => {
        picture = true
      })
      expect(session.requestPicture()).toBe(true)
      await waitFor(() => picture, 'original host picture')
      expect(seen).toEqual([])
    },
    30_000,
  )

  it('retains the initial OSC title of concurrent Bash shells until observers attach', async () => {
    const shells = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        spawn(`title-${i}`, '/bin/bash', [
          '--noprofile',
          '--norc',
          '-c',
          'printf "\\033]0;Shell %s\\007ready\\n" "$1"; while IFS= read -r line; do printf "\\033]0;Shell %s\\007reply\\n" "$1"; done',
          'title-fixture',
          String(i),
        ]),
      ),
    )
    const output = shells.map(reader)
    // Let startup output pass through the attachment before title observers
    // install, as it can while concurrent daemon launches await readiness.
    await Promise.all(shells.map((shell) => shell.replay(4096)))
    await waitFor(() => output.every((text) => text.text().includes('ready')), 'Bash startup')
    for (const [i, text] of output.entries()) {
      expect(text.text()).toContain(`\x1b]0;Shell ${i}\x07`)
    }

    const titles = shells.map((shell) => {
      const seen: string[] = []
      shell.onTitle((title) => seen.push(title))
      return seen
    })
    expect(titles).toEqual(shells.map((_, i) => [`Shell ${i}`]))
    for (const shell of shells) shell.writeBytes(Buffer.from('same-title\n'))
    await waitFor(() => output.every((text) => text.text().includes('reply')), 'Bash replies')
    expect(titles).toEqual(shells.map((_, i) => [`Shell ${i}`]))
  }, 30_000)

  it('builds and answers version', () => {
    expect(bin).toBeDefined()
    expect(spawnSync(bin, ['version'], { encoding: 'utf8' }).stdout).toMatch(
      /^podium-host \S+ features=4/,
    )
  })

  it('1. create + attach: WELCOME carries the child pid and the birth size, which the child sees', async () => {
    const s = await spawn('birth', process.execPath, [WINSIZE_FIXTURE], 101, 31)
    const w = await s.ready
    expect(w.childPid).toBeGreaterThan(0)
    expect(w.hostPid).toBeGreaterThan(0)
    expect(w.hasPty).toBe(true)
    expect({ cols: w.cols, rows: w.rows }).toEqual({ cols: 101, rows: 31 })
    expect(s.pid).toBe(w.childPid)
    expect(s.size?.()).toEqual({ cols: 101, rows: 31 })
    const t = reader(s)
    await waitFor(() => /WINSZ /.test(t.text()), 'the child to report its size')
    // The child's own TIOCGWINSZ IS the birth size: no attach resize moved it there.
    expect(t.text()).toMatch(/WINSZ cols=101 rows=31/)
    expect(winches(t.text())).toHaveLength(0)
    expect(s.adopted).toBeUndefined()
  }, 30_000)

  it('2. RESIZE: a change is acknowledged with the kernel size and one SIGWINCH; the same size is changed=0 and no signal', async () => {
    const s = await spawn('resize', process.execPath, [WINSIZE_FIXTURE], 80, 24)
    await s.ready
    const t = reader(s)
    await waitFor(() => /WINSZ /.test(t.text()), 'startup')

    const r1 = await s.connection.resize(120, 40)
    expect(r1).toEqual({ cols: 120, rows: 40, changed: true })
    await waitFor(() => winches(t.text()).length === 1, 'exactly one SIGWINCH')
    expect(winches(t.text())[0]).toMatchObject({ n: 1, cols: 120, rows: 40 })

    const r2 = await s.connection.resize(120, 40)
    expect(r2).toEqual({ cols: 120, rows: 40, changed: false })
    await wait(500)
    expect(winches(t.text())).toHaveLength(1) // zero new signals

    // Through the DurableAttachment: resize() moves size() when RESIZED arrives.
    s.resize(90, 30)
    await waitFor(() => s.size?.()?.cols === 90, 'size() to follow RESIZED')
    expect(s.size?.()).toEqual({ cols: 90, rows: 30 })
    await waitFor(() => winches(t.text()).length === 2, 'the second real change to signal once')
    expect(await s.connection.size()).toEqual({ cols: 90, rows: 30 })
  }, 30_000)

  it('3. attaching and detaching a second client (writer and reader) signals nothing and writes nothing', async () => {
    const s = await spawn('neutral', process.execPath, [WINSIZE_FIXTURE], 80, 24)
    await s.ready
    const t = reader(s)
    await waitFor(() => /WINSZ /.test(t.text()), 'startup')
    const before = t.text()

    const path = hostSocketPath(labels[0] as string)
    for (const mode of ['writer', 'reader'] as const) {
      const c = connectHost(path, { mode })
      const w = await c.welcome
      expect(w.lease).toBe(false) // the session holds the lease; a second writer is a reader
      c.detach()
      await wait(300)
    }
    // A second attach at a wholly different size, through the adapter, changes nothing either.
    const again = attachHostAgent({ label: labels[0] as string, fromSeq: 'tail' })
    await again.ready
    again.dispose()
    await wait(500)
    expect(winches(t.text())).toHaveLength(0)
    expect(t.text()).toBe(before) // no echoed bytes: nothing reached the child
  }, 30_000)

  it('4. writer lease: a second writer gets lease=0 and ERR 1 on WRITE; after the first detaches a new writer is granted', async () => {
    const s = await spawn('lease', 'cat', [], 80, 24)
    await s.ready
    const path = hostSocketPath(labels[0] as string)

    const second = connectHost(path, { mode: 'writer' })
    expect((await second.welcome).lease).toBe(false)
    await expect(second.write(Buffer.from('x'))).rejects.toMatchObject({ code: HostErr.NOT_WRITER })
    await expect(second.resize(10, 10)).rejects.toMatchObject({ code: HostErr.NOT_WRITER })
    second.detach()

    s.dispose() // DETACH: the lease is released
    await wait(300)
    const third = connectHost(path, { mode: 'writer' })
    let echoed = ''
    third.onData((_seq, d) => {
      echoed += d.toString()
    })
    expect((await third.welcome).lease).toBe(true)
    expect(await third.write(Buffer.from('hello\n'))).toBe(6)
    await waitFor(() => echoed.includes('hello'), 'cat to echo through the ring')
    third.detach()
  }, 30_000)

  it('5. resume: reconnecting with fromSeq = last seq duplicates and misses nothing; an ancient fromSeq gets GAP then data from seqLow', async () => {
    const s = await spawn('resume', process.execPath, [countingFixture], 80, 24)
    const w = await s.ready
    expect(w.seqLow).toBe(0n)
    const path = hostSocketPath(labels[0] as string)
    let all = ''
    s.onFrame((f) => {
      all += Buffer.from(f.data).toString('utf8')
    })
    await waitFor(() => all.length > 20_000, 'some output')
    const resumeAt = s.connection.lastSeq as bigint
    expect(resumeAt).toBe(BigInt(Buffer.byteLength(all)))
    s.dispose()

    // Reconnect from exactly where we left off.
    const again = attachHostAgent({
      label: labels[0] as string,
      socketPath: path,
      fromSeq: resumeAt,
    })
    sessions.push(again)
    // Listeners BEFORE awaiting WELCOME: the first DATA frames can share its chunk.
    let gap = false
    again.connection.onGap(() => {
      gap = true
    })
    let firstSeq: bigint | undefined
    again.connection.onData((seq, d) => {
      firstSeq ??= seq
      all += d.toString('utf8')
    })
    await again.ready
    await waitFor(() => all.length > 60_000, 'more output after the resume')
    expect(gap).toBe(false)
    expect(firstSeq).toBe(resumeAt)
    // Every line number appears exactly once, in order: no duplicate, no hole.
    const nums = all
      .split('\n')
      .filter(Boolean)
      .map((l) => Number(l.slice(1)))
    for (let i = 0; i < nums.length; i++) expect(nums[i]).toBe(i)
    again.dispose()

    // Overflow a small ring, then ask for the beginning: GAP, then data from seqLow.
    const l = label('ring')
    const sock = hostSocketPath(l)
    expect(
      rawCreate(['--socket', sock, '--ring-bytes', '4096', '--', process.execPath, countingFixture])
        .status,
    ).toBe(0)
    const probe = connectHost(sock, { mode: 'reader', fromSeq: HOST_TAIL })
    await probe.welcome
    await waitFor(() => (probe.lastSeq ?? 0n) > 10_000n, 'the small ring to wrap', 10_000)
    probe.destroy()
    const old = connectHost(sock, { mode: 'reader', fromSeq: 0n })
    const gaps: bigint[] = []
    const seqs: bigint[] = []
    old.onGap((low) => gaps.push(low))
    old.onData((seq) => seqs.push(seq))
    const ow = await old.welcome
    expect(ow.seqLow).toBeGreaterThan(0n)
    expect(ow.seqHigh - ow.seqLow).toBeLessThanOrEqual(4096n)
    await waitFor(() => seqs.length > 0, 'data after the gap')
    expect(gaps).toEqual([ow.seqLow])
    expect(seqs[0]).toBe(ow.seqLow)
    old.destroy()
  }, 40_000)

  it('REPLAY: the last N bytes come back with their original seqs, bracketed, and the child sees nothing', async () => {
    const s = await spawn('replay', process.execPath, [countingFixture], 80, 24)
    await s.ready
    let all = ''
    s.onFrame((f) => {
      all += Buffer.from(f.data).toString('utf8')
    })
    await waitFor(() => all.length > 30_000, 'some output')
    s.dispose()
    await wait(200)

    // A fresh client from the tail knows nothing; REPLAY hands it the last 10 000 bytes.
    const c = connectHost(hostSocketPath(labels[0] as string), {
      mode: 'writer',
      fromSeq: HOST_TAIL,
    })
    const got: Array<{ seq: bigint; data: Buffer }> = []
    c.onData((seq, d) => got.push({ seq, data: Buffer.from(d) }))
    const w = await c.welcome
    const before = w.seqHigh
    // Pause the child so seqHigh is stable while we compare (SIGSTOP is not
    // SIGWINCH). SIGNAL has no ack and the pty buffer keeps draining after the
    // stop, so PROVE the stop landed: poll STATUS until seqHigh is identical
    // across two reads 150 ms apart, and compute the expectation from that.
    c.signal(19)
    try {
      let st = await c.status()
      const deadline = Date.now() + 5000
      for (;;) {
        await wait(150)
        const again = await c.status()
        if (again.seqHigh === st.seqHigh) break
        st = again
        if (Date.now() > deadline) throw new Error('seqHigh never settled after SIGSTOP')
      }
      // Only frames that arrive AFTER the request are the replay's: the live
      // frames already received cover the same seqs with other chunk boundaries.
      const mark = got.length
      const r = await c.replay(10_000)
      expect(r.from).toBe(st.seqHigh - 10_000n)
      expect(r.bytes).toBe(10_000)
      const replayed = got.slice(mark)
      expect(replayed.at(-1)!.seq + BigInt(replayed.at(-1)!.data.length)).toBe(st.seqHigh)
      expect(replayed[0]?.seq).toBe(r.from)
      // Contiguous, original seqs.
      for (let i = 1; i < replayed.length; i++) {
        const prev = replayed[i - 1] as { seq: bigint; data: Buffer }
        expect(replayed[i]?.seq).toBe(prev.seq + BigInt(prev.data.length))
      }
      const text = Buffer.concat(replayed.map((g) => g.data)).toString('utf8')
      // The line numbers in the replayed tail are the ones that were current: they
      // continue exactly into the live stream's next line.
      const lines = text.split('\n').filter(Boolean)
      const first = Number((lines[1] as string).slice(1)) // lines[0] may be a partial line
      for (let i = 2; i < lines.length - 1; i++)
        expect(Number((lines[i] as string).slice(1))).toBe(first + i - 1)
      // lastSeq is a max: the replay did not move the resume point backwards.
      expect(c.lastSeq).toBeGreaterThanOrEqual(before)
    } finally {
      // Always resume and tear down, or a retry attaches to a stopped child. The
      // STATUS round trip proves the SIGCONT frame was processed before the
      // socket is destroyed (destroy drops unflushed writes).
      c.signal(18)
      await c.status().catch(() => {})
      c.destroy()
    }

    // Bigger than the ring: everything from seqLow, and the child sees no SIGWINCH.
    const l = label('replay-ring')
    const sock = hostSocketPath(l)
    expect(
      rawCreate([
        '--socket',
        sock,
        '--ring-bytes',
        '4096',
        '--cols',
        '80',
        '--rows',
        '24',
        '--',
        process.execPath,
        WINSIZE_FIXTURE,
      ]).status,
    ).toBe(0)
    const c2 = connectHost(sock, { mode: 'writer', fromSeq: 0n })
    let out = ''
    c2.onData((_s, d) => {
      out += d.toString()
    })
    await c2.welcome
    await waitFor(() => /WINSZ /.test(out), 'startup')
    const st2 = await c2.status()
    const r2 = await c2.replay(1 << 30)
    expect(r2.from).toBe(st2.seqLow)
    expect(BigInt(r2.bytes)).toBe(st2.seqHigh - st2.seqLow)
    await wait(400)
    expect(winches(out)).toHaveLength(0)
    c2.destroy()
  }, 40_000)

  it('6. exit: the real code reaches every client; STATUS during linger returns it; after linger the socket and host are gone', async () => {
    const l = label('exit')
    const sock = hostSocketPath(l)
    expect(
      rawCreate(['--socket', sock, '--linger-secs', '2', '--', 'sh', '-c', 'echo bye; exit 7'])
        .status,
    ).toBe(0)
    const a = connectHost(sock, { mode: 'writer', fromSeq: 0n })
    const b = connectHost(sock, { mode: 'reader', fromSeq: 0n })
    const exits: Array<[number, number]> = []
    a.onExit((c, sgn) => exits.push([c, sgn]))
    b.onExit((c, sgn) => exits.push([c, sgn]))
    let out = ''
    a.onData((_s, d) => {
      out += d.toString()
    })
    const w = await a.welcome
    await waitFor(() => exits.length === 2, 'EXITED at both clients')
    expect(exits).toEqual([
      [7, 0],
      [7, 0],
    ])
    expect(out).toContain('bye')
    const st = await a.status()
    expect(st).toMatchObject({ alive: false, exitCode: 7, signal: 0 })
    a.destroy()
    b.destroy()
    // A late client during linger still gets the replay and the exit.
    const late = connectHost(sock, { mode: 'reader', fromSeq: 0n })
    const lateExit = new Promise<number>((r) => late.onExit((c) => r(c)))
    await late.welcome
    expect(await lateExit).toBe(7)
    late.destroy()
    await waitFor(
      () => {
        try {
          statSync(sock)
          return false
        } catch {
          return true
        }
      },
      'the socket to be unlinked after linger',
      6000,
    )
    await waitFor(
      () => {
        try {
          process.kill(w.hostPid, 0)
          return false
        } catch {
          return true
        }
      },
      'the host process to exit',
      3000,
    )
  }, 30_000)

  it('6b. a kill ends a LONG linger: the owner releasing a finished one-shot turn frees the label (POD-4614)', async () => {
    const l = label('lkill')
    const sock = hostSocketPath(l)
    // Its own socket dir: this case must not lean on an earlier test's spawn.
    mkdirSync(dirname(sock), { recursive: true, mode: 0o700 })
    expect(
      rawCreate([
        '--socket',
        sock,
        '--linger-secs',
        '3600',
        '--no-pty',
        '--',
        'sh',
        '-c',
        'echo done',
      ]).status,
    ).toBe(0)
    const a = connectHost(sock, { mode: 'reader', fromSeq: 0n })
    const exited = new Promise<number>((r) => a.onExit((c) => r(c)))
    const w = await a.welcome
    expect(await exited).toBe(0)
    a.destroy()
    // Lingering for the hour it was asked to: the ring is still there.
    await new Promise((r) => setTimeout(r, 1500))
    expect(statSync(sock).isSocket()).toBe(true)
    // The owner releases it: the host must go on the short kill linger.
    const started = Date.now()
    await killHostSession(l)
    await waitFor(
      () => {
        try {
          process.kill(w.hostPid, 0)
          return false
        } catch {
          return true
        }
      },
      'the lingering host to exit after the kill',
      5000,
    )
    expect(Date.now() - started).toBeLessThan(5000)
    expect(() => statSync(sock)).toThrow()
  }, 30_000)

  it('7. KILL: SIGTERM first; a child that ignores it is SIGKILLed after 5 s; EXITED carries the signal', async () => {
    const l = label('kill')
    const sock = hostSocketPath(l)
    expect(
      rawCreate([
        '--socket',
        sock,
        '--',
        'sh',
        '-c',
        'trap "echo ignored-term" TERM; echo up; while :; do sleep 0.2; done',
      ]).status,
    ).toBe(0)
    const c = connectHost(sock, { mode: 'writer', fromSeq: 0n })
    let out = ''
    c.onData((_s, d) => {
      out += d.toString()
    })
    await c.welcome
    await waitFor(() => out.includes('up'), 'the child to start')
    const exit = new Promise<[number, number]>((r) => c.onExit((code, sgn) => r([code, sgn])))
    const t0 = Date.now()
    c.kill()
    await waitFor(() => out.includes('ignored-term'), 'SIGTERM to reach the child')
    const [code, sgn] = await exit
    const took = Date.now() - t0
    expect(sgn).toBe(9)
    expect(code).toBe(128 + 9)
    expect(took).toBeGreaterThanOrEqual(4500)
    expect(took).toBeLessThan(9000)
    c.destroy()
  }, 30_000)

  it('8. --no-pty: stdin/stdout round trip through the ring; RESIZE is refused with ERR 2', async () => {
    const l = label('nopty')
    const sock = hostSocketPath(l)
    expect(rawCreate(['--socket', sock, '--no-pty', '--', 'cat']).status).toBe(0)
    const c = connectHost(sock, { mode: 'writer', fromSeq: 0n })
    let out = ''
    c.onData((_s, d) => {
      out += d.toString()
    })
    const w = await c.welcome
    expect(w.hasPty).toBe(false)
    expect(await c.write(Buffer.from('ping\n'))).toBe(5)
    await waitFor(() => out === 'ping\n', 'cat to echo through pipes')
    await expect(c.resize(10, 10)).rejects.toMatchObject({ code: HostErr.NO_PTY })
    await expect(c.size()).rejects.toMatchObject({ code: HostErr.NO_PTY })
    c.destroy()
  }, 30_000)

  it('8b. the output is read beside its writer, whose lease and stream stay as they were (POD-9322)', async () => {
    const l = label('beside')
    const sock = hostSocketPath(l)
    expect(rawCreate(['--socket', sock, '--no-pty', '--', 'cat']).status).toBe(0)
    const c = connectHost(sock, { mode: 'writer', fromSeq: 0n })
    let out = ''
    c.onData((_s, d) => {
      out += d.toString()
    })
    expect((await c.welcome).lease).toBe(true)
    expect((await readHostOutput(l))?.toString()).toBe('')
    await c.write(Buffer.from('first\n'))
    await waitFor(() => out === 'first\n', 'the first line')
    expect((await readHostOutput(l))?.toString()).toBe('first\n')
    await c.write(Buffer.from('second\n'))
    await waitFor(() => out === 'first\nsecond\n', 'the writer to go on')
    c.destroy()
    expect(await readHostOutput(label('nobody'))).toBeUndefined()
  }, 30_000)

  it('9. a stale socket file is replaced by create; a live one makes create exit 3', async () => {
    const l = label('stale')
    const sock = hostSocketPath(l)
    // Live: something listens there, so create refuses with exit 3.
    const srv = createServer()
    await new Promise<void>((r) => srv.listen(sock, r))
    expect(rawCreate(['--socket', sock, '--', 'sleep', '30']).status).toBe(3)
    await new Promise<void>((r) => srv.close(() => r()))
    // Stale: a listener that exits without unlinking leaves a file nobody answers.
    spawnSync(process.execPath, [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(sock)}, () => process.exit(0))`,
    ])
    expect(statSync(sock).isSocket()).toBe(true)
    expect(rawCreate(['--socket', sock, '--', 'sleep', '30']).status).toBe(0)
    expect(await hostHasSession(l)).toBe(true)
    expect(await listLiveHostLabels()).toContain(l)
  }, 30_000)

  it('10. framing: one-byte chunks work; a bad type closes only that connection', async () => {
    const s = await spawn('framing', 'cat', [], 80, 24)
    await s.ready
    const path = hostSocketPath(labels[0] as string)
    const raw = createConnection(path)
    await new Promise<void>((r) => raw.once('connect', r))
    const decode = createHostFrameDecoder()
    const got: number[] = []
    raw.on('data', (d: Buffer) => {
      for (const f of decode(d)) got.push(f.type)
    })
    const hello = encodeHello('reader', HOST_TAIL)
    for (const byte of hello) {
      raw.write(Buffer.from([byte]))
      await wait(2)
    }
    const status = encodeHostFrame(HostFrame.STATUS)
    for (const byte of status) {
      raw.write(Buffer.from([byte]))
      await wait(2)
    }
    await waitFor(() => got.includes(HostFrame.STATUS_REPLY), 'a reply to byte-by-byte frames')
    expect(got[0]).toBe(HostFrame.WELCOME)

    const closed = new Promise<void>((r) => raw.once('close', () => r()))
    raw.write(encodeHostFrame(0x7f)) // no such type
    await closed
    expect(got.at(-1)).toBe(HostFrame.ERR)
    // The session's own connection is untouched.
    expect(await s.connection.status()).toMatchObject({ alive: true })
  }, 30_000)

  it('11. the socket is 0600 in a 0700 directory; a foreign uid is refused (skipped without a second uid)', async () => {
    const s = await spawn('mode', 'cat', [], 80, 24)
    await s.ready
    const sock = hostSocketPath(labels[0] as string)
    expect(statSync(sock).mode & 0o777).toBe(0o600)
    expect(statSync(hostSocketDir()).mode & 0o777).toBe(0o700)
    // A second uid needs root or sudo -n; neither is assumed here.
    const canSudo = spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' }).status === 0
    if (!canSudo || process.getuid?.() === 0) {
      console.log('SKIP peer-uid refusal: no second uid available on this host (sudo -n refused)')
      return
    }
    // Use a system interpreter: the test runner may live beneath a private
    // home directory that the other uid cannot traverse. Failure to execute it
    // says nothing about socket access. Both OS permissions and the host's uid
    // check must refuse a foreign reader before it receives a reply.
    const probe = `import socket, sys
s = socket.socket(socket.AF_UNIX)
s.settimeout(2)
try:
    s.connect(sys.argv[1])
except PermissionError:
    sys.exit(0)
s.sendall(bytes([0, 0, 0, 1, 5]))
sys.exit(0 if s.recv(1024) == b'' else 3)
`
    const r = spawnSync('sudo', ['-n', '-u', 'nobody', '/usr/bin/python3', '-c', probe, sock], {
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(r.status, r.stderr).toBe(0)
  }, 30_000)
})

describe.skipIf(!hostAvailable)(
  'podium-host writer lease: refusal and deliberate steal (POD-4434)',
  () => {
    it('refuses a second writer, refuses an adopting spawn, and hands the lease to a steal', async () => {
      const l = label('lease')
      // First daemon: spawns and holds the one writer lease.
      const first = await spawnHostAgent({
        label: l,
        cmd: 'sleep',
        args: ['30'],
        cols: 80,
        rows: 24,
        requireLease: true,
      })
      sessions.push(first)
      await expect(first.ready).resolves.toMatchObject({ lease: true })

      // Second daemon after an update overlap: its SPAWN adopts the live master,
      // but the lease is held — so it refuses loudly instead of reading silently.
      await expect(
        spawnHostAgent({
          label: l,
          cmd: 'sleep',
          args: ['30'],
          cols: 80,
          rows: 24,
          requireLease: true,
        }),
      ).rejects.toThrow(WriterLeaseRefusedError)
      // The refusal names the label (the daemon's reattachFailed/spawnError shows it).
      const refused = attachHostAgent({ label: l, fromSeq: 'tail', requireLease: true })
      await expect(refused.ready).rejects.toThrow(
        new RegExp(`refused the writer lease for '${l}'.*another writer is attached`),
      )
      refused.dispose()

      // Deliberate takeover: attach without the lease (stays connected), then steal.
      const taker = attachHostAgent({ label: l, fromSeq: 'tail' })
      sessions.push(taker)
      await expect(taker.ready).resolves.toMatchObject({ lease: false })
      let leaseLost = false
      first.connection.onLeaseLost(() => {
        leaseLost = true
      })
      // The attachment-level lease view the daemon's foreign-write counter reads (POD-4888).
      let attachmentLeaseLost = 0
      first.onLeaseLost?.(() => {
        attachmentLeaseLost += 1
      })
      expect(first.holdsWriterLease?.()).toBe(true)
      expect(taker.holdsWriterLease?.()).toBe(false)
      await taker.connection.steal()
      await waitFor(() => leaseLost, 'LEASE_LOST on the revoked holder')
      expect(attachmentLeaseLost).toBe(1)
      expect(first.holdsWriterLease?.()).toBe(false)
      expect(taker.holdsWriterLease?.()).toBe(true)

      // The loser can no longer write; the taker can. Order is deterministic:
      // STOLEN is queued after the revocation, and these writes postdate it.
      await expect(first.connection.write(Uint8Array.of(0x41))).rejects.toThrow(/not the writer/)
      await expect(taker.connection.write(Uint8Array.of(0x42))).resolves.toBe(1)

      // While the taker holds it, a fresh attach still refuses…
      const late = attachHostAgent({ label: l, fromSeq: 'tail', requireLease: true })
      await expect(late.ready).rejects.toThrow(WriterLeaseRefusedError)
      late.dispose()

      // …and once the taker detaches, the lease is free again.
      taker.dispose()
      sessions.splice(sessions.indexOf(taker), 1)
      const after = attachHostAgent({ label: l, fromSeq: 'tail', requireLease: true })
      sessions.push(after)
      await expect(after.ready).resolves.toMatchObject({ lease: true })
    }, 30_000)
  },
)

/**
 * A host whose program has exited keeps its socket while it lingers (30 s by
 * default, 1 s after a kill), so the label still answers. That host is not a
 * session: a spawn under the label must start a new program, never bind the
 * dead one (POD-7060: a respawn right after a kill got exit 3 from create,
 * adopted the lingering host and reported a start whose program was gone).
 */
describe.skipIf(!hostAvailable)('podium-host respawn over an exited host (POD-7060)', () => {
  it('a spawn under a label whose program exited on its own starts a new program', async () => {
    const l = label('relaunch')
    const first = await spawnHostAgent({
      label: l,
      cmd: 'sh',
      args: ['-c', 'exit 0'],
      cols: 80,
      rows: 24,
      lingerSecs: 30,
    })
    sessions.push(first)
    const firstHost = (await first.ready).hostPid
    await waitFor(() => first.connection.exited !== undefined, 'the first program to exit')
    // Lingering: the label answers, but no program runs under it.
    expect(await hostHasSession(l)).toBe(false)
    expect(statSync(hostSocketPath(l)).isSocket()).toBe(true)

    const second = await spawnHostAgent({
      label: l,
      cmd: 'sleep',
      args: ['30'],
      cols: 80,
      rows: 24,
    })
    sessions.push(second)
    const w = await second.ready
    expect(second.adopted).toBeFalsy()
    expect(w.hostPid).not.toBe(firstHost)
    expect(await hostHasSession(l)).toBe(true)
  }, 30_000)

  it('a spawn right after a kill starts a new program instead of binding the lingering host', async () => {
    const l = label('respawn')
    const first = await spawnHostAgent({ label: l, cmd: 'sleep', args: ['30'], cols: 80, rows: 24 })
    const firstHost = (await first.ready).hostPid
    first.dispose()
    // The kill returns once the program is gone; the host lingers ~1 s more.
    await killHostSession(l)
    expect(await hostHasSession(l)).toBe(false)

    const second = await spawnHostAgent({
      label: l,
      cmd: 'sleep',
      args: ['30'],
      cols: 80,
      rows: 24,
    })
    sessions.push(second)
    const w = await second.ready
    expect(second.adopted).toBeFalsy()
    expect(w.hostPid).not.toBe(firstHost)
    expect(await hostHasSession(l)).toBe(true)
  }, 30_000)
})

describe.skipIf(!hostAvailable)(
  'podium-host pty-less engines through DurableProcess (POD-4433)',
  () => {
    it('12. spawnHeadless round-trips stdin/stdout on the merged ring with hasPty=false', async () => {
      const durable = createDurableProcess()
      const l = label('engine')
      const s = await durable.spawnHeadless({
        label: l,
        cmd: process.execPath,
        args: ['-e', 'process.stdin.pipe(process.stdout)'],
        cwd: root,
      })
      sessions.push(s)
      const w = await s.ready
      expect(w.hasPty).toBe(false)
      expect(w.childPid).toBeGreaterThan(0)
      expect(s.pid).toBe(w.childPid)
      let out = ''
      s.connection.onData((_seq, d) => {
        out += d.toString()
      })
      await s.connection.write(Buffer.from('ping\n'))
      await waitFor(() => out === 'ping\n', 'pipe echo through the merged ring')
    }, 30_000)

    it('12b. a line longer than one frame reaches the engine whole (POD-9253)', async () => {
      const durable = createDurableProcess()
      const s = await durable.spawnHeadless({
        label: label('longline'),
        cmd: process.execPath,
        args: [
          '-e',
          `require('node:readline').createInterface({ input: process.stdin }).on('line', (l) =>
             console.log(l.length + ' ' + require('node:crypto').createHash('sha256').update(l).digest('hex')))`,
        ],
        cwd: root,
      })
      sessions.push(s)
      await s.ready
      let out = ''
      s.connection.onData((_seq, d) => {
        out += d.toString()
      })
      // The screenshot that hung a chat, as base64; then past the host's whole queue.
      const lines = [1_296_884, 20 << 20].map((size, i) => String(i).repeat(size))
      for (const l of [...lines, 'short']) void s.connection.write(Buffer.from(`${l}\n`))
      const want = [...lines, 'short'].map(
        (l) => `${l.length} ${createHash('sha256').update(l).digest('hex')}\n`,
      )
      await waitFor(() => out === want.join(''), 'three whole lines')
      expect(s.connection.isOpen).toBe(true)
    }, 60_000)

    it('13. size operations on a headless engine are refused with ERR NO_PTY', async () => {
      const durable = createDurableProcess()
      const l = label('nosize')
      const s = await durable.spawnHeadless({
        label: l,
        cmd: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: root,
      })
      sessions.push(s)
      await s.ready
      await expect(s.connection.resize(10, 10)).rejects.toMatchObject({ code: HostErr.NO_PTY })
      await expect(s.connection.size()).rejects.toMatchObject({ code: HostErr.NO_PTY })
    }, 30_000)

    it('14. a daemon restart re-attaches to the SAME child; EXITED carries the real status', async () => {
      const first = createDurableProcess()
      const l = label('restart')
      const s1 = await first.spawnHeadless({
        label: l,
        cmd: process.execPath,
        args: [
          '-e',
          `process.stdin.once('data', () => process.exit(3)); setInterval(() => {}, 1000)`,
        ],
        cwd: root,
      })
      const w1 = await s1.ready
      expect(w1.hasPty).toBe(false)
      // The daemon dies: its connection detaches, nothing is killed.
      s1.dispose()
      await wait(300)

      // A new daemon generation: the engine is still there, and the writer lease
      // is free again — a stale daemon holding it would refuse loudly instead.
      const second = createDurableProcess()
      expect(await second.has(l)).toBe(true)
      const s2 = await second.attachHeadless({ label: l, fromSeq: 'tail' })
      sessions.push(s2)
      const w2 = await s2.ready
      expect(w2.lease).toBe(true)
      expect(w2.childPid).toBe(w1.childPid)

      // Exit status arrives through the host's EXITED frame, not a dead pipe.
      const exited = new Promise<{ code: number; signal: number }>((resolve) =>
        s2.connection.onExit((code, signal) => resolve({ code, signal })),
      )
      await s2.connection.write(Buffer.from('quit\n'))
      const status = await exited
      expect(status.code).toBe(3)
    }, 30_000)

    it('15. stderr merges into the same ring and replay replays both', async () => {
      const durable = createDurableProcess()
      const l = label('merged')
      const s = await durable.spawnHeadless({
        label: l,
        cmd: process.execPath,
        args: ['-e', 'process.stdout.write("out\\n"); process.stderr.write("err\\n")'],
        cwd: root,
      })
      sessions.push(s)
      await s.ready
      let live = ''
      s.connection.onData((_seq, d) => {
        live += d.toString()
      })
      await waitFor(
        () => live.includes('out\n') && live.includes('err\n'),
        'both streams in the ring',
      )
      // A fresh reader replays the merged bytes with their original seqs.
      const path = hostSocketPath(l)
      const replayed = await new Promise<string>((resolve, reject) => {
        const c = connectHost(path, { mode: 'reader', fromSeq: 0n })
        let text = ''
        c.onData((_seq, d) => {
          text += d.toString()
        })
        c.welcome.then(() => c.replay(1 << 20).then(() => resolve(text), reject), reject)
        setTimeout(() => {
          c.destroy()
          resolve(text)
        }, 3000).unref?.()
      })
      expect(replayed).toContain('out\n')
      expect(replayed).toContain('err\n')
    }, 30_000)
  },
)

describe.skipIf(!hostAvailable)('podium-host hands a credential over on a pipe (POD-7378)', () => {
  /** Prints what the descriptor named by CRED_FD holds, and whether the bytes reach its env. */
  const READ_PIPE = [
    '-e',
    `const fs = require('node:fs')
     const fd = Number(process.env.CRED_FD)
     const held = fs.readFileSync('/proc/self/fd/' + fd, 'utf8')
     const inEnv = Object.values(process.env).some((v) => v && v.includes(held))
     process.stdout.write('held=' + held + ' env=' + inEnv + ' fd=' + fd + '\\n')`,
  ]

  async function run(contents: string, tag: string): Promise<string> {
    const durable = createDurableProcess()
    const s = await durable.spawnHeadless({
      label: label(tag),
      cmd: process.execPath,
      args: READ_PIPE,
      cwd: root,
      pipe: { variable: 'CRED_FD', contents },
    })
    sessions.push(s)
    await s.ready
    let out = ''
    s.connection.onData((_seq, d) => {
      out += d.toString()
    })
    await waitFor(() => out.includes('\n'), 'the child to report its pipe')
    return out
  }

  it('the child reads the secret from the named descriptor and not from its environment', async () => {
    const out = await run('sk-ant-api03-ITEST-PIPE-ONE', 'pipe')
    expect(out).toMatch(/^held=sk-ant-api03-ITEST-PIPE-ONE env=false fd=\d+\n$/)
  }, 30_000)

  it('every start gets its own pipe: a respawn reads the new secret', async () => {
    expect(await run('sk-ant-oat01-ITEST-FIRST', 'pipe-a')).toContain(
      'held=sk-ant-oat01-ITEST-FIRST ',
    )
    expect(await run('sk-ant-oat01-ITEST-SECOND', 'pipe-b')).toContain(
      'held=sk-ant-oat01-ITEST-SECOND ',
    )
  }, 30_000)

  it('an empty secret starts nothing', async () => {
    const durable = createDurableProcess()
    const l = label('pipe-empty')
    await expect(
      durable.spawnHeadless({
        label: l,
        cmd: process.execPath,
        args: ['-e', ''],
        cwd: root,
        pipe: { variable: 'CRED_FD', contents: ' \n' },
      }),
    ).rejects.toThrow(/empty, so the program was not started/)
    expect(await durable.has(l)).toBe(false)
  }, 30_000)
})
