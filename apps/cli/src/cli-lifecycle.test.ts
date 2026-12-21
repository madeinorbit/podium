import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import { CRASH_MAX_EVENTS, type CrashEvent } from '@podium/runtime/crash-store'
import type { RunRecord } from '@podium/runtime/run-registry'
import { describe, expect, it } from 'vitest'
import {
  exportCrashCommand,
  humanUptime,
  logFilesFor,
  logsCommand,
  logUnitsFor,
  parseExportCrashArgs,
  parseLogsArgs,
  renderCrashBundle,
  renderLogLine,
  renderStatus,
  restartCommand,
  selectedUnits,
  statusCommand,
} from './cli-lifecycle'

const T0 = Date.parse('2026-07-06T12:00:00.000Z')

describe('humanUptime', () => {
  it('formats seconds/minutes/hours/days', () => {
    expect(humanUptime(new Date(T0).toISOString(), T0 + 5_000)).toBe('5s')
    expect(humanUptime(new Date(T0).toISOString(), T0 + 5 * 60_000)).toBe('5m')
    expect(humanUptime(new Date(T0).toISOString(), T0 + 3 * 3600_000)).toBe('3h')
    expect(humanUptime(new Date(T0).toISOString(), T0 + 2 * 86400_000)).toBe('2d')
  })
  it('handles a bad timestamp', () => {
    expect(humanUptime('not-a-date', T0)).toBe('unknown')
  })
})

const rec = (over: Partial<RunRecord>): RunRecord => ({
  role: 'server',
  pid: 100,
  startedAt: new Date(T0).toISOString(),
  ...over,
})

describe('renderStatus', () => {
  it('shows a named identity and its derived runtime port', () => {
    const out = renderStatus({
      live: [],
      config: { mode: 'server' },
      instanceId: 'blue',
      port: 23000,
      nowMs: Date.now(),
    })
    expect(out).toContain('Podium [blue]')
    expect(out).toContain('http://localhost:23000')
    expect(selectedUnits('blue')[0]).toBe('podium-blue.service')
    expect(selectedUnits('blue')).toEqual(
      expect.arrayContaining([
        'podium-blue.service',
        'podium-blue-server.service',
        'podium-blue-janitor.service',
        'podium-blue-daemon.service',
      ]),
    )
  })
  it('a host (all-in-one) box reports the split — server + daemon', () => {
    const out = renderStatus({
      live: [rec({ role: 'server', pid: 42, port: 18787 }), rec({ role: 'daemon', pid: 43 })],
      config: { mode: 'all-in-one', persistence: 'detached', port: 18787 },
      nowMs: T0 + 90_000,
    })
    expect(out).toContain('● server  up :18787  pid 42')
    expect(out).toContain('● daemon  up  pid 43')
    // The server owns its background worker: no janitor line (3074f7fd7a).
    expect(out).not.toContain('janitor')
  })

  it('an in-process all-in-one record (desktop sidecar) is surfaced directly', () => {
    const out = renderStatus({
      live: [rec({ role: 'all-in-one', pid: 42, port: 18787 })],
      config: { mode: 'all-in-one', port: 18787 },
      nowMs: T0,
    })
    expect(out).toContain('● all-in-one  up :18787')
  })

  it('prints the stable Connect link when the server offers one (POD-5921)', () => {
    const link = `https://connect.podium.do/to/pdm_${'a'.repeat(43)}`
    const config = {
      mode: 'server' as const,
      port: 18787,
      publicUrl: 'https://w.trycloudflare.com',
    }
    expect(renderStatus({ live: [], config, nowMs: T0, stableLink: link })).toContain(
      `  Stable link: ${link}`,
    )
    expect(renderStatus({ live: [], config, nowMs: T0 })).not.toContain('Stable link')
  })

  it('shows a down component when nothing is live for the mode', () => {
    const out = renderStatus({
      live: [],
      config: { mode: 'server', port: 18787 },
      nowMs: T0,
    })
    expect(out).toContain('○ server  down')
    expect(out).not.toContain('janitor')
  })

  it('reports a healthy server when its advisory run record is missing', () => {
    const out = renderStatus({
      live: [],
      config: { mode: 'server', port: 18787 },
      port: 18787,
      serverHealthy: true,
      nowMs: T0,
    })
    expect(out).toContain('● server  up :18787  (health)')
    expect(out).not.toContain('○ server  down')
  })

  it('prefers publicUrl for the URL line', () => {
    const out = renderStatus({
      live: [],
      config: { mode: 'daemon', publicUrl: 'https://box.ts.net' },
      nowMs: T0,
    })
    expect(out).toContain('URL: https://box.ts.net')
    expect(out).toContain('○ daemon  down')
  })

  describe('daemon connectivity truthfulness (#19)', () => {
    it('a live PID no longer implies "up" — the daemon-written link state is shown', () => {
      const out = renderStatus({
        live: [rec({ role: 'daemon', pid: 7 })],
        config: { mode: 'daemon', persistence: 'systemd' },
        nowMs: T0 + 65_000,
        connectivity: {
          status: {
            state: 'disconnected',
            serverUrl: 'wss://relay.example',
            lastHelloOkAt: new Date(T0).toISOString(),
            lastError: 'ECONNREFUSED',
            retryBackoffMs: 5000,
            updatedAt: new Date(T0 + 60_000).toISOString(),
          },
          identityVerified: true,
        },
      })
      expect(out).toContain('● daemon  up') // the process exists…
      expect(out).toContain('disconnected — ECONNREFUSED') // …but the link is honest
      expect(out).toContain('wss://relay.example')
      expect(out).toContain('retrying every ~5s')
      expect(out).toContain('last contact 1m ago')
    })

    it.each([
      ['deleted', 'This workspace was deleted.'],
      ['suspended', 'This workspace is suspended. Retrying every 10 minutes.'],
    ] as const)('reports a %s workspace without asking to re-pair', (state, message) => {
      const out = renderStatus({
        live: [],
        config: { mode: 'daemon' },
        nowMs: T0,
        connectivity: {
          status: { state, updatedAt: new Date(T0).toISOString() },
          identityVerified: true,
        },
      })
      expect(out).toContain(message)
      expect(out).not.toContain('Re-pair')
    })

    it('a blocked daemon explains the rejection and the re-pair recovery path', () => {
      const out = renderStatus({
        live: [],
        config: { mode: 'daemon', persistence: 'systemd' },
        nowMs: T0,
        connectivity: {
          status: {
            state: 'blocked',
            serverUrl: 'wss://relay.example',
            blockedReason: 'pairRejected: bad code',
            updatedAt: new Date(T0).toISOString(),
          },
          identityVerified: true,
        },
      })
      expect(out).toContain('BLOCKED — pairRejected: bad code')
      expect(out).toContain('podium set-server <join-code>')
    })

    it.each([
      ['connecting', 'connecting'],
      ['awaiting-ack', 'awaiting handshake acknowledgement'],
    ] as const)('reports an in-progress %s handshake without claiming connectivity', (state, text) => {
      const out = renderStatus({
        live: [rec({ role: 'daemon', pid: 7 })],
        config: { mode: 'daemon' },
        nowMs: T0,
        connectivity: {
          status: {
            state,
            serverUrl: 'wss://relay.example',
            updatedAt: new Date(T0).toISOString(),
          },
          identityVerified: true,
        },
      })
      expect(out).toContain(text)
      expect(out).not.toContain('✓ server link')
    })

    /**
     * POD-3837. The fence behind this line is a pid check strengthened by the
     * writer's boot id and process start time. Where the host cannot supply
     * those — macOS has no `/proc` — or where the record predates the stamp,
     * the verdict is the bare pid again, which cannot survive a reboot. Say so
     * rather than render a guess as a fact; `instance-guard`'s handle reports
     * the same degradation for the same reason.
     */
    it('says so when the writing process could only be checked by pid', () => {
      const out = renderStatus({
        live: [rec({ role: 'daemon', pid: 7 })],
        config: { mode: 'daemon' },
        nowMs: T0,
        connectivity: {
          status: {
            state: 'connected',
            serverUrl: 'wss://relay.example',
            processId: 7,
            updatedAt: new Date(T0).toISOString(),
          },
          identityVerified: false,
        },
      })
      expect(out).toContain('checked by pid alone')
    })

    it('stays quiet about the check when the writer identity was verified', () => {
      const out = renderStatus({
        live: [rec({ role: 'daemon', pid: 7 })],
        config: { mode: 'daemon' },
        nowMs: T0,
        connectivity: {
          status: {
            state: 'connected',
            serverUrl: 'wss://relay.example',
            processId: 7,
            updatedAt: new Date(T0).toISOString(),
          },
          identityVerified: true,
        },
      })
      expect(out).not.toContain('checked by pid alone')
    })

    it('a connected daemon reports the server URL and last contact', () => {
      const out = renderStatus({
        live: [rec({ role: 'daemon', pid: 7 })],
        config: { mode: 'daemon' },
        nowMs: T0 + 3_000,
        connectivity: {
          status: {
            state: 'connected',
            serverUrl: 'wss://relay.example',
            lastHelloOkAt: new Date(T0).toISOString(),
            updatedAt: new Date(T0).toISOString(),
          },
          identityVerified: true,
        },
      })
      expect(out).toContain('connected')
      expect(out).toContain('last contact 3s ago')
    })
  })

  it('unknown mode falls back to listing every role that is live', () => {
    const out = renderStatus({
      live: [rec({ role: 'daemon', pid: 7 })],
      config: {},
      nowMs: T0,
    })
    expect(out).toContain('● daemon  up')
  })
})

describe('podium logs', () => {
  describe('parseLogsArgs', () => {
    it('reads the follow and pretty flags in either spelling', () => {
      expect(parseLogsArgs(['-f'])).toMatchObject({ follow: true, pretty: false })
      expect(parseLogsArgs(['--follow'])).toMatchObject({ follow: true })
      expect(parseLogsArgs(['--pretty'])).toMatchObject({ pretty: true, follow: false })
      expect(parseLogsArgs([])).toMatchObject({ follow: false, pretty: false, components: [] })
    })

    it('treats bare words as a component filter, in any order with the flags', () => {
      expect(parseLogsArgs(['server', '-f']).components).toEqual(['server'])
      expect(parseLogsArgs(['--pretty', 'daemon', 'janitor']).components).toEqual([
        'daemon',
        'janitor',
      ])
    })
  })

  describe('logFilesFor', () => {
    it('tails the structured file AND the stray-output file, and skips what is absent', () => {
      const dir = mkdtempSync(join(tmpdir(), 'podium-logs-'))
      try {
        writeFileSync(join(dir, 'server.ndjson'), '')
        // Raw stdout/stderr from the detached spawn: a bun panic lands here and
        // nowhere else, so it must not be filtered out.
        writeFileSync(join(dir, 'server.log'), '')
        writeFileSync(join(dir, 'daemon.ndjson'), '')
        // The supervisor's own log, and it comes FIRST: it is the process that
        // starts the others and the only one that can say why one is missing.
        writeFileSync(join(dir, 'parent.ndjson'), '')
        expect(logFilesFor([], dir)).toEqual([
          join(dir, 'parent.ndjson'),
          join(dir, 'server.ndjson'),
          join(dir, 'server.log'),
          join(dir, 'daemon.ndjson'),
        ])
        expect(logFilesFor(['parent'], dir)).toEqual([join(dir, 'parent.ndjson')])
        expect(logFilesFor(['daemon'], dir)).toEqual([join(dir, 'daemon.ndjson')])
        expect(logFilesFor(['janitor'], dir)).toEqual([])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('a NAMED component also finds a forwarded client’s per-origin file (POD-1947)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'podium-logs-'))
      try {
        mkdirSync(join(dir, 'clients', 'local'), { recursive: true })
        writeFileSync(join(dir, 'clients', 'local', 'web-m2.ndjson'), '')
        writeFileSync(join(dir, 'server.ndjson'), '')
        // The origin `podium logs level` just printed is what a reader types next.
        expect(logFilesFor(['web-m2'], dir)).toEqual([
          join(dir, 'clients', 'local', 'web-m2.ndjson'),
        ])
        // …but the bare command still means THIS host's processes. A default that
        // swept in every client that ever forwarded would bury the server's own.
        expect(logFilesFor([], dir)).toEqual([join(dir, 'server.ndjson')])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('reads the forwarded files of the workspace the operator names (POD-8104)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'podium-logs-'))
      try {
        for (const workspace of ['local', 'ws_a']) {
          mkdirSync(join(dir, 'fleet', workspace), { recursive: true })
          writeFileSync(join(dir, 'fleet', workspace, 'workstation.ndjson'), '')
        }
        expect(logFilesFor(['fleet-workstation'], dir)).toEqual([
          join(dir, 'fleet', 'local', 'workstation.ndjson'),
        ])
        expect(logFilesFor(['fleet-workstation'], dir, 'ws_a')).toEqual([
          join(dir, 'fleet', 'ws_a', 'workstation.ndjson'),
        ])
        expect(parseLogsArgs(['fleet-workstation', '--workspace', 'ws_a'])).toMatchObject({
          components: ['fleet-workstation'],
          workspace: 'ws_a',
        })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('includes the desktop shell’s native records in the default tail', () => {
      // The Rust half of the desktop app writes the same NDJSON shape into the
      // same directory (apps/desktop/src-tauri/src/logging.rs). A file nobody
      // tails is a file nobody reads, so its role has to be in the default set —
      // this is the assertion that fails if the two names ever drift apart.
      const dir = mkdtempSync(join(tmpdir(), 'podium-logs-'))
      try {
        writeFileSync(join(dir, 'desktop-native.ndjson'), '')
        expect(logFilesFor([], dir)).toEqual([join(dir, 'desktop-native.ndjson')])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('renderLogLine', () => {
    const record = {
      ts: '2026-08-11T14:03:22.847Z',
      level: 'warn',
      ns: 'daemon:pty',
      msg: 'resize dropped',
      sessionId: 's1',
      role: 'daemon',
    }

    it('renders a record as one readable line', () => {
      const out = renderLogLine(JSON.stringify(record))
      expect(out).toContain('14:03:22.847')
      expect(out).toContain('WARN ')
      expect(out).toContain('daemon:pty')
      expect(out).toContain('resize dropped')
      expect(out).toContain('sessionId=s1')
    })

    it('puts a serialized error stack on its own line', () => {
      const out = renderLogLine(
        JSON.stringify({
          ...record,
          err: { name: 'TypeError', message: 'x', stack: 'TypeError: x\n  at f' },
        }),
      )
      expect(out).toContain('\nTypeError: x\n  at f')
    })

    it('passes a non-record line through unchanged', () => {
      // `<role>.log` is full of these by design. A reader who asked for readable
      // output is worse off if the one raw stack trace goes missing.
      expect(renderLogLine('panic: something bun printed')).toBe('panic: something bun printed')
      expect(renderLogLine('')).toBe('')
      expect(renderLogLine('{not json')).toBe('{not json')
      // JSON, but not a log record — no ts/level/ns to render.
      expect(renderLogLine('{"hello":"world"}')).toBe('{"hello":"world"}')
    })
  })
})

describe('podium logs export-crash', () => {
  const event = (message: string): CrashEvent => ({
    id: 'abc123',
    receivedAt: '2026-08-11T14:03:22.847Z',
    origin: { role: 'web', v: '0.1.3', machineId: asMachineId('m1') },
    err: { name: 'TypeError', message, stack: 'TypeError: x\n  at f' },
    snapshot: [{ ts: '2026-08-11T14:03:22.800Z', level: 'debug', ns: 'web:app', msg: 'before' }],
  })

  describe('parseExportCrashArgs', () => {
    it('defaults to the retention ceiling and no output file', () => {
      expect(parseExportCrashArgs([])).toEqual({ limit: CRASH_MAX_EVENTS })
    })

    it('reads --limit and --out in both spellings', () => {
      expect(parseExportCrashArgs(['--limit', '3'])).toEqual({ limit: 3 })
      expect(parseExportCrashArgs(['--limit=3'])).toEqual({ limit: 3 })
      expect(parseExportCrashArgs(['--out', '/tmp/b.json'])).toMatchObject({ out: '/tmp/b.json' })
      expect(parseExportCrashArgs(['--out=/tmp/b.json'])).toMatchObject({ out: '/tmp/b.json' })
    })

    it('ignores a nonsense limit rather than exporting zero events', () => {
      // `--limit 0` and `--limit banana` both mean the user mistyped; silently
      // writing an empty bundle would look like "there were no crashes".
      expect(parseExportCrashArgs(['--limit', '0']).limit).toBe(CRASH_MAX_EVENTS)
      expect(parseExportCrashArgs(['--limit', 'banana']).limit).toBe(CRASH_MAX_EVENTS)
    })

    it('refuses a missing output path before another flag', () => {
      expect(() => parseExportCrashArgs(['--out', '--limit', '2'])).toThrow(/--out needs a value/)
    })
  })

  describe('renderCrashBundle', () => {
    it('carries the events whole, under an envelope that dates and names them', () => {
      const bundle = JSON.parse(
        renderCrashBundle([event('boom')], {
          exportedAt: '2026-08-12T09:00:00.000Z',
          instanceId: 'inst-1',
          version: '1.4.2',
        }),
      )
      expect(bundle).toMatchObject({
        kind: 'podium-crash-bundle',
        version: 1,
        exportedAt: '2026-08-12T09:00:00.000Z',
        instanceId: 'inst-1',
        podiumVersion: '1.4.2',
        count: 1,
      })
      expect(bundle.events[0].snapshot).toHaveLength(1)
    })

    it('does NOT scrub — the export is the deliberate full hand-off', () => {
      // The scrubbed path is telemetry.recordCrash, gated by consent. This one
      // is a conscious user act, so it keeps the message and the stack that
      // make a crash diagnosable.
      const bundle = renderCrashBundle([event('failed to read /home/alice/private.key')], {
        exportedAt: '2026-08-12T09:00:00.000Z',
      })
      expect(bundle).toContain('/home/alice/private.key')
      expect(bundle).toContain('at f')
    })
  })
})

/**
 * POD-3815. Observed live on the coordinator after an update: `podium status`
 * reported the machine's link as "disconnected (retrying every ~5s)" for ever
 * while the server was connected and healthy. The record was the OUTGOING
 * parent's last write — refused as superseded (POD-3752), which is a close with
 * no rejection frame, so it read the refusal as a dropped link, wrote
 * `disconnected` and exited. `connectivity.json` is shared and unfenced, so a
 * dead process went on describing the machine.
 *
 * Exercised through `statusCommand` rather than `renderStatus`, because the
 * defect is not in the rendering — the pure renderer was told the truth it was
 * given. It is in which record the command hands it.
 */
describe('statusCommand ignores a dead writer s link state (POD-3815)', () => {
  /** Beyond pid_max — guaranteed not alive. */
  const deadPid = 2 ** 30

  async function statusWith(record: Record<string, unknown>): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'podium-status-'))
    const savedStateDir = process.env.PODIUM_STATE_DIR
    const savedInstance = process.env.PODIUM_INSTANCE
    const lines: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => {
      lines.push(args.join(' '))
    }
    process.env.PODIUM_STATE_DIR = dir
    delete process.env.PODIUM_INSTANCE
    try {
      writeFileSync(
        join(dir, 'machine.json'),
        `${JSON.stringify({ version: 1, machineId: 'status-test', importedFiles: {}, connectivity: record }, null, 2)}\n`,
      )
      await statusCommand()
      return lines.join('\n')
    } finally {
      console.log = log
      if (savedStateDir === undefined) delete process.env.PODIUM_STATE_DIR
      else process.env.PODIUM_STATE_DIR = savedStateDir
      if (savedInstance !== undefined) process.env.PODIUM_INSTANCE = savedInstance
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const outgoingParentsLastWords = {
    state: 'disconnected',
    serverUrl: 'ws://localhost:18787',
    lastHelloOkAt: '2026-09-10T08:50:57.450Z',
    retryBackoffMs: 5_000,
    appVersion: '0.1.1-dev.93+158dfb1',
    updatedAt: '2026-09-10T08:50:57.458Z',
  }

  it('says nothing about the link when the process that wrote it is gone', async () => {
    const out = await statusWith({ ...outgoingParentsLastWords, processId: deadPid })
    expect(out).not.toContain('server link')
  })

  it('still reports the link when the writer is alive (the fence is not a mute button)', async () => {
    const out = await statusWith({ ...outgoingParentsLastWords, processId: process.pid })
    expect(out).toContain('server link')
    expect(out).toContain('disconnected')
  })
})

describe('unknown flags on podium logs (POD-3836)', () => {
  it('refuses a flag `podium logs` does not declare, naming the near miss', () => {
    expect(() => parseLogsArgs(['--pety'])).toThrow(
      /unknown flag --pety \(did you mean --pretty\?\)/,
    )
    expect(() => parseLogsArgs(['server', '-x'])).toThrow(/unknown flag -x/)
  })

  it('still takes components, -f and --pretty', () => {
    expect(parseLogsArgs(['server', 'daemon', '-f', '--pretty'])).toEqual({
      follow: true,
      pretty: true,
      components: ['server', 'daemon'],
    })
    expect(parseLogsArgs(['--follow'])).toEqual({ follow: true, pretty: false, components: [] })
  })

  it('refuses a flag export-crash does not declare', () => {
    expect(() => parseExportCrashArgs(['--lmit', '5'])).toThrow(
      /unknown flag --lmit \(did you mean --limit\?\)/,
    )
    expect(parseExportCrashArgs(['--limit', '5', '--out', '/tmp/x'])).toEqual({
      limit: 5,
      out: '/tmp/x',
    })
  })
})

describe('podium logs reports an unknown flag as a sentence, not a stack', () => {
  it('prints one line and exits non-zero', async () => {
    const errs: string[] = []
    const original = console.error
    const priorExit = process.exitCode
    console.error = (s: unknown) => errs.push(String(s))
    try {
      await logsCommand(['--pety'])
      exportCrashCommand(['--lmit', '5'])
    } finally {
      console.error = original
    }
    expect(process.exitCode).toBe(1)
    process.exitCode = priorExit
    expect(errs.join('\n')).toContain('podium logs: unknown flag --pety (did you mean --pretty?)')
    expect(errs.join('\n')).toContain('podium logs export-crash: unknown flag --lmit')
    // A stack would be many lines with `at `; this must be one sentence each.
    expect(errs.join('\n')).not.toContain('    at ')
  })
})

describe('tunnel lifecycle diagnostics', () => {
  it('selects the independent tunnel journal and scopes it to the instance', () => {
    expect(logUnitsFor(['tunnel'], 'blue')).toEqual(['podium-blue-tunnel.service'])
    expect(logUnitsFor([], 'blue')).toContain('podium-blue-tunnel.service')
    expect(logUnitsFor(['server', 'tunnel'], 'blue')).toEqual([
      'podium-blue.service',
      'podium-blue-server.service',
      'podium-blue-tunnel.service',
    ])
  })
  it('does not show a saved public URL as current when diagnosis says it is down', () => {
    const output = renderStatus({
      live: [],
      config: { mode: 'server', publicUrl: 'https://dead.trycloudflare.com' },
      nowMs: T0,
      diagnosis: { serverHealthy: false, checks: [] },
    })
    expect(output).not.toContain('URL:')
    expect(output).not.toContain('dead.trycloudflare.com')
  })
})

describe('restart', () => {
  it('restarts only this instance parent and existing tunnel units', async () => {
    const units: string[][] = []
    await restartCommand({
      config: { mode: 'server', persistence: 'systemd' },
      instanceId: 'blue',
      parentInstalled: async () => true,
      restart: (names) => {
        units.push(names)
      },
      wait: async () => true,
      tunnelExists: async (name) => {
        expect(name).toBe('podium-blue-tunnel.service')
        return true
      },
      out: () => {},
    })
    expect(units).toEqual([['podium-blue.service'], ['podium-blue-tunnel.service']])
  })
  it('stops detached parents before children and starts the existing mode again', async () => {
    const stopped: string[] = []
    let started = false
    await restartCommand({
      config: { mode: 'server', persistence: 'detached', port: 23456 },
      live: () => [rec({ role: 'server' }), rec({ role: 'parent' })],
      reclaim: async (role) => {
        stopped.push(role)
        return { reclaimed: true }
      },
      start: async (mode, port) => {
        expect(mode).toBe('server')
        expect(port).toBe(23456)
        expect(stopped).toEqual(['parent', 'server'])
        started = true
        return { serverUp: true }
      },
      tunnelExists: async () => false,
      out: () => {},
    })
    expect(started).toBe(true)
  })
  it('still restarts the tunnel if the server does not come back', async () => {
    const units: string[][] = []
    await expect(
      restartCommand({
        config: { mode: 'server', persistence: 'systemd' },
        parentInstalled: async () => true,
        restart: (names) => {
          units.push(names)
        },
        wait: async () => false,
        tunnelExists: async () => true,
      }),
    ).rejects.toThrow('server did not answer')
    expect(units.at(-1)).toEqual(['podium-tunnel.service'])
  })

  /**
   * THE BROWSER SETUP ONLY RECORDS `persistence` (POD-7924). Nothing had installed
   * the unit it names, so `systemctl --user restart` of a missing unit was the whole
   * plan. The first restart after a browser setup installs the service instead.
   */
  it('installs the service a browser setup recorded but never installed', async () => {
    const calls: string[] = []
    const saved: unknown[] = []
    await restartCommand({
      config: { mode: 'all-in-one', persistence: 'systemd', port: 23456 },
      parentInstalled: async () => false,
      restart: (names) => {
        calls.push(`restart ${names.join(' ')}`)
      },
      install: async (mode, port) => {
        calls.push(`install ${mode} ${port}`)
        return { effectivePersistence: 'systemd', message: 'Installed + started.' }
      },
      saveConfig: (config) => {
        saved.push(config.persistence)
      },
      wait: async () => true,
      tunnelExists: async () => false,
      out: (line) => calls.push(`out ${line}`),
    })
    expect(calls).toEqual([
      'install all-in-one 23456',
      'out Installed + started.',
      'out Podium restarted.',
    ])
    expect(saved).toEqual(['systemd'])
  })

  it('records the detached fallback when systemd cannot be installed', async () => {
    const saved: unknown[] = []
    await restartCommand({
      config: { mode: 'all-in-one', persistence: 'systemd' },
      parentInstalled: async () => false,
      install: async () => ({ effectivePersistence: 'detached', message: 'Started detached.' }),
      saveConfig: (config) => {
        saved.push(config.persistence)
      },
      wait: async () => true,
      tunnelExists: async () => false,
      out: () => {},
    })
    expect(saved).toEqual(['detached'])
  })

  it('stops the temporary setup process before starting the managed install', async () => {
    const calls: string[] = []
    await restartCommand({
      config: { mode: 'all-in-one', persistence: 'systemd' },
      predecessorPid: 4242,
      stopPredecessor: async (pid) => {
        calls.push(`stop ${pid}`)
      },
      parentInstalled: async () => false,
      install: async () => {
        calls.push('install')
        return { effectivePersistence: 'systemd', message: 'ok' }
      },
      saveConfig: () => {},
      wait: async () => true,
      tunnelExists: async () => false,
      out: () => {},
    })
    expect(calls).toEqual(['stop 4242', 'install'])
  })
})
