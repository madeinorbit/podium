import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, type PodiumConfig, saveConfig } from '@podium/runtime/config'
import { encodeJoin } from '@podium/runtime/join'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type InstallFinishOptions,
  parseInstallFinishArgs,
  runInstallFinish,
} from './install-finish'
import { scriptedIO } from './setup-ui'

const priorStateDir = process.env.PODIUM_STATE_DIR!

describe('parseInstallFinishArgs', () => {
  const req = ['--dest', '/d', '--bin', '/b', '--command', 'podium']
  const ok = (argv: string[], env: NodeJS.ProcessEnv = {}) => {
    const r = parseInstallFinishArgs(argv, env)
    if ('error' in r) throw new Error(`unexpected parse error: ${r.error}`)
    return r
  }

  it('defaults the channel, instance, agents and interactivity', () => {
    expect(ok(req)).toMatchObject({
      channel: 'stable',
      instance: 'default',
      dest: '/d',
      bin: '/b',
      command: 'podium',
      agents: [],
      vps: false,
      modifyPath: true,
      interactive: true,
    })
  })

  it('reads the join token from the ENVIRONMENT, never argv [R6]', () => {
    // A live pairing code in argv is readable by every other user on the box through
    // /proc/*/cmdline. We control both sides of this call, so it travels in the environment.
    expect(ok(req, { PODIUM_JOIN_TOKEN: 'tok' }).joinToken).toBe('tok')
    const viaArgv = parseInstallFinishArgs([...req, '--join', 'tok'], {})
    expect(viaArgv).toEqual({ error: expect.stringContaining('--join') })
  })

  it('parses the flags install.sh passes', () => {
    const o = ok([
      ...req,
      '--channel',
      'edge',
      '--instance',
      'work',
      '--agents',
      'codex,claude-code',
      '--vps',
      '--no-modify-path',
      '--no-interactive',
    ])
    expect(o).toMatchObject({
      channel: 'edge',
      instance: 'work',
      agents: ['codex', 'claude-code'],
      vps: true,
      modifyPath: false,
      interactive: false,
    })
  })

  it('accepts --managed and --shared and changes nothing [R10]', () => {
    // Inert by decision — POD-3309 owns whether they should mean anything.
    expect(ok([...req, '--managed'])).toEqual(ok([...req, '--shared']))
    expect(ok([...req, '--managed'])).toEqual(ok(req))
  })

  it('rejects an unknown flag and a missing required one', () => {
    expect(parseInstallFinishArgs([...req, '--nope'], {})).toEqual({
      error: expect.stringContaining('--nope'),
    })
    expect(parseInstallFinishArgs(['--dest', '/d'], {})).toEqual({
      error: expect.stringContaining('--bin'),
    })
  })

  it('rejects a channel that is not stable, edge or dev', () => {
    expect(parseInstallFinishArgs([...req, '--channel', 'nightly'], {})).toEqual({
      error: expect.stringContaining('nightly'),
    })
  })

  it('accepts the dev channel [POD-3274]', () => {
    expect(parseInstallFinishArgs([...req, '--channel', 'dev'], {})).toMatchObject({
      channel: 'dev',
    })
  })
})

describe('runInstallFinish', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-finish-'))
    process.env.PODIUM_STATE_DIR = dir
  })
  afterEach(() => {
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(dir, { recursive: true, force: true })
  })

  const opts = (over: Partial<InstallFinishOptions> = {}): InstallFinishOptions => ({
    channel: 'stable',
    instance: 'default',
    dest: join(dir, 'payload'),
    bin: join(dir, 'bin'),
    command: 'podium',
    agents: [],
    vps: false,
    modifyPath: true,
    interactive: true,
    ...over,
  })

  const deps = (over: Record<string, unknown> = {}) => ({
    applyChannel: vi.fn(),
    persistPath: vi.fn(() => ({ written: [], persisted: true })),
    probeSupervision: vi.fn(() => ({ systemd: true })),
    installAgents: vi.fn(async () => []),
    runJoinSetup: vi.fn(async () => ({
      name: 'box',
      result: { effectivePersistence: 'systemd' as const, message: 'started' },
    })),
    runCliSetup: vi.fn(async () => {}),
    runVpsSetup: vi.fn(async () => {}),
    // Pinned, and never left to the default: without it the report would read the REAL
    // ~/.podium/config.json, so these tests would say different things on a developer's
    // machine than on a bare one.
    readConfig: vi.fn(() => ({})),
    passwordIsSet: vi.fn(async () => false),
    isTTY: () => true,
    home: dir,
    port: 18787,
    ...over,
  })

  it('persists the update channel BEFORE any other step [R4]', async () => {
    const order: string[] = []
    const d = deps({
      applyChannel: vi.fn(() => order.push('channel')),
      persistPath: vi.fn(() => {
        order.push('path')
        return { written: [], persisted: true }
      }),
      probeSupervision: vi.fn(() => {
        order.push('supervision')
        return { systemd: true }
      }),
    })
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts({ interactive: false }), d)
    expect(order[0]).toBe('channel')
    expect(d.applyChannel).toHaveBeenCalledWith('stable')
  })

  // A dev box takes its updates from a source server's feed, not from GitHub, so nothing will
  // ever offer it a newer build. Left unsaid, that silence reads as "up to date" [POD-3274].
  it('says a dev install will not update itself', async () => {
    const { io, output } = scriptedIO([])
    await runInstallFinish(io, opts({ channel: 'dev', interactive: false }), deps())
    expect(output.join('\n')).toContain('It will not update itself.')
  })

  it('says nothing about updates on the channels that do update themselves', async () => {
    const { io, output } = scriptedIO([])
    await runInstallFinish(io, opts({ channel: 'edge', interactive: false }), deps())
    expect(output.join('\n')).not.toContain('It will not update itself.')
  })

  it('pairs without prompting when a join token is present [R6]', async () => {
    const token = encodeJoin({ v: 1, serverUrl: 'wss://relay.example', pairCode: 'P1' })
    const d = deps()
    const { io, prompts } = scriptedIO([])
    await runInstallFinish(io, opts({ joinToken: token }), d)
    expect(d.runJoinSetup).toHaveBeenCalledWith(token, 'systemd', 18787)
    expect(d.runCliSetup).not.toHaveBeenCalled()
    expect(prompts).toEqual([])
  })

  it('pairs as detached when this host cannot supervise [R6]', async () => {
    const token = encodeJoin({ v: 1, serverUrl: 'wss://relay.example', pairCode: 'P1' })
    const d = deps({ probeSupervision: vi.fn(() => ({ systemd: false, why: 'no bus' })) })
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts({ joinToken: token }), d)
    expect(d.runJoinSetup).toHaveBeenCalledWith(token, 'detached', 18787)
  })

  it('runs the interactive setup on a TTY with no join token [R7]', async () => {
    const d = deps()
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts(), d)
    expect(d.runCliSetup).toHaveBeenCalled()
    expect(d.runVpsSetup).not.toHaveBeenCalled()
  })

  it('asks the setup flow to ACTIVATE IMMEDIATELY, because this box is being installed', async () => {
    // Found end-to-end on two containers: without it the freshly installed hub starts before
    // `persistence` is written, so /readiness answers `activation_pending / restart_required`
    // with the data plane BLOCKED — minting a join code on the brand-new hub returned
    // `server_not_ready`, `stale: ["persistence"]`. A one-paste install must not need a
    // restart before it works.
    const d = deps()
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts(), d)
    expect(d.runCliSetup).toHaveBeenCalledWith(io, 18787, { activateImmediately: true })
  })

  it('selects the VPS flow under --vps [R7]', async () => {
    const d = deps()
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts({ vps: true }), d)
    expect(d.runVpsSetup).toHaveBeenCalled()
    expect(d.runCliSetup).not.toHaveBeenCalled()
  })

  it('never prompts without a TTY, and points at podium setup instead [R8]', async () => {
    const d = deps({ isTTY: () => false })
    const { io, prompts, commands } = scriptedIO([])
    await runInstallFinish(io, opts(), d)
    expect(d.runCliSetup).not.toHaveBeenCalled()
    expect(prompts).toEqual([])
    expect(commands).toContain('podium')
  })

  it('honours --no-interactive even on a TTY [R8]', async () => {
    const d = deps({ isTTY: () => true })
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts({ interactive: false }), d)
    expect(d.runCliSetup).not.toHaveBeenCalled()
  })

  it('skips PATH persistence under --no-modify-path', async () => {
    const d = deps()
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts({ modifyPath: false, interactive: false }), d)
    expect(d.persistPath).not.toHaveBeenCalled()
  })

  it('renders every copyable command through command(), never as prose [R9]', async () => {
    const token = encodeJoin({ v: 1, serverUrl: 'wss://relay.example', pairCode: 'P1' })
    const d = deps()
    const { io, commands } = scriptedIO([])
    await runInstallFinish(io, opts({ joinToken: token, command: 'podium-work' }), d)
    expect(commands).toContain('podium-work status')
    expect(commands).toContain('podium-work stop')
  })

  it('does not tell an operator to configure a box the setup just configured', async () => {
    // The first version of the report said "Run this to configure this machine" to anything
    // that had not JOINED. The two-container run printed exactly that one line under a setup
    // flow that had configured and started a hub.
    const d = deps({
      readConfig: vi
        .fn()
        .mockReturnValueOnce({})
        .mockReturnValue({ mode: 'server', publicUrl: 'https://hub.example' }),
    })
    const { io, output, commands } = scriptedIO([])
    await runInstallFinish(io, opts(), d)
    const all = output.join('\n')
    expect(all).not.toContain('configure this machine')
    expect(all).toContain('set up and running')
    // The URL is what the operator came for, and it is a thing to COPY.
    expect(commands).toContain('https://hub.example')
    expect(commands).toContain('podium status')
    expect(all).toContain('Ready.')
  })

  it.each([
    {
      scenario: 'stopped service',
      mode: 'all-in-one',
      persistence: 'systemd',
      password: false,
      vps: false,
    },
    {
      scenario: 'authenticated foreground server',
      mode: 'server',
      persistence: undefined,
      password: true,
      vps: false,
    },
    {
      scenario: 'configured VPS',
      mode: 'all-in-one',
      persistence: 'systemd',
      password: true,
      vps: true,
    },
  ] as const)('keeps settings when reinstalling over a $scenario', async ({
    mode,
    persistence,
    password,
    vps,
  }) => {
    const config: PodiumConfig = {
      mode,
      persistence,
      networkOption: 'cloudflare-tunnel',
      publicUrl: 'https://hub.example',
    }
    saveConfig(config)
    const d = deps({
      applyChannel: undefined,
      readConfig: undefined,
      passwordIsSet: vi.fn(async () => password),
    })
    const { io, output, prompts, commands } = scriptedIO([])
    await runInstallFinish(io, opts({ vps, channel: 'edge' }), d)
    expect(loadConfig()).toMatchObject({ ...config, updateChannel: 'edge' })
    expect(d.runCliSetup).not.toHaveBeenCalled()
    expect(d.runVpsSetup).not.toHaveBeenCalled()
    expect(prompts).toEqual([])
    expect(output.join('\n')).toContain('Existing server settings kept')
    expect(commands).toContain('https://hub.example')
  })

  it.each([
    'daemon',
    'client',
  ] as const)('asks nothing on a machine of another server (%s) and leaves it there', async (mode) => {
    const config: PodiumConfig = { mode, serverUrl: 'wss://hub.example', persistence: 'systemd' }
    saveConfig(config)
    const d = deps({ applyChannel: undefined, readConfig: undefined })
    const { io, output, prompts } = scriptedIO([])
    await runInstallFinish(io, opts({ channel: 'edge' }), d)
    expect(loadConfig()).toMatchObject({ ...config, updateChannel: 'edge' })
    expect(d.runCliSetup).not.toHaveBeenCalled()
    expect(prompts).toEqual([])
    expect(output.join('\n')).toContain('still belongs to wss://hub.example')
  })

  it('continues setup when an interrupted run only saved a role and URL', async () => {
    const d = deps({
      readConfig: vi.fn(() => ({ mode: 'server', publicUrl: 'https://hub.example' })),
    })
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts(), d)
    expect(d.passwordIsSet).toHaveBeenCalled()
    expect(d.runCliSetup).toHaveBeenCalled()
  })

  it('still points an UNCONFIGURED box at `podium`', async () => {
    const d = deps({ isTTY: () => false })
    const { io, output, commands } = scriptedIO([])
    await runInstallFinish(io, opts(), d)
    expect(commands).toContain('podium')
    expect(output.join('\n')).toContain('Installed.')
  })

  it('does not claim to have STARTED a box it only re-installed over', async () => {
    // No TTY, no join token, but a config was already there: nothing in this run started
    // anything, so the report must not say it is running.
    const d = deps({
      isTTY: () => false,
      readConfig: vi.fn(() => ({ mode: 'all-in-one', publicUrl: 'https://old.example' })),
    })
    const { io, output, commands } = scriptedIO([])
    await runInstallFinish(io, opts(), d)
    const all = output.join('\n')
    expect(all).toContain('already configured')
    expect(all).not.toContain('set up and running')
    expect(all).not.toContain('configure this machine')
    expect(commands).toContain('podium status')
  })

  it('boxes the PATH export when this shell cannot yet see the command [R9]', async () => {
    const d = deps({
      persistPath: vi.fn(() => ({ written: ['/h/.profile'], persisted: true })),
      pathOf: () => '/usr/bin:/bin', // bin dir absent from PATH
    })
    const { io, commands } = scriptedIO([])
    await runInstallFinish(io, opts({ interactive: false }), d)
    expect(commands.some((c) => c.startsWith('export PATH='))).toBe(true)
  })

  it('installs only the requested agents, and none when none were asked for', async () => {
    const d = deps()
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts({ interactive: false }), d)
    expect(d.installAgents).not.toHaveBeenCalled()

    const d2 = deps()
    const { io: io2 } = scriptedIO([])
    await runInstallFinish(io2, opts({ interactive: false, agents: ['codex'] }), d2)
    expect(d2.installAgents).toHaveBeenCalledWith(io2, ['codex'])
  })

  it('pairs BEFORE installing agents, so a slow download cannot expire the code', async () => {
    // install.sh:430-441 ordered these deliberately: a one-use join code is short-lived, and
    // fetching three vendor CLIs onto a bare machine is slow enough to outlast one.
    const order: string[] = []
    const token = encodeJoin({ v: 1, serverUrl: 'wss://relay.example', pairCode: 'P1' })
    const d = deps({
      runJoinSetup: vi.fn(async () => {
        order.push('join')
        return {
          name: 'box',
          result: { effectivePersistence: 'systemd' as const, message: '' },
        }
      }),
      installAgents: vi.fn(async () => {
        order.push('agents')
        return []
      }),
    })
    const { io } = scriptedIO([])
    await runInstallFinish(io, opts({ joinToken: token, agents: ['codex'] }), d)
    expect(order).toEqual(['join', 'agents'])
  })

  it('does not install agents when the join failed — there is nothing to install them for', async () => {
    const token = encodeJoin({ v: 1, serverUrl: 'wss://relay.example', pairCode: 'P1' })
    const d = deps({
      runJoinSetup: vi.fn(async () => {
        throw new Error('pairing code already used')
      }),
    })
    const { io } = scriptedIO([])
    await expect(
      runInstallFinish(io, opts({ joinToken: token, agents: ['codex'] }), d),
    ).rejects.toThrow()
    expect(d.installAgents).not.toHaveBeenCalled()
  })

  it('says what supervision the host will actually get, when it is not systemd', async () => {
    const d = deps({
      probeSupervision: vi.fn(() => ({
        systemd: false,
        why: 'this host does not run systemd',
        fix: 'add an "@reboot" entry with `crontab -e`',
      })),
    })
    const { io, output } = scriptedIO([])
    await runInstallFinish(io, opts({ interactive: false }), d)
    const all = output.join('\n')
    expect(all).toContain('does not run systemd')
    expect(all).toContain('crontab -e')
  })

  it('reports a failed join without pretending the machine is ready', async () => {
    const token = encodeJoin({ v: 1, serverUrl: 'wss://relay.example', pairCode: 'P1' })
    const d = deps({
      runJoinSetup: vi.fn(async () => {
        throw new Error('pairing code already used')
      }),
    })
    const { io, output } = scriptedIO([])
    await expect(runInstallFinish(io, opts({ joinToken: token }), d)).rejects.toThrow(
      'pairing code already used',
    )
    expect(output.join('\n')).not.toContain('joined your Podium')
  })
})
