import { asMachineId } from '@podium/model'
import { defaultInstancePorts } from '@podium/runtime/instance'
import { describe, expect, it, vi } from 'vitest'
import {
  alreadyRunningMessage,
  daemonOptionsForPlan,
  helpText,
  type LaunchPlan,
  portInUseMessage,
  resolveCliFeatures,
  resolveModePlan,
  resolvePlan,
  shouldInferLocalSetupDefault,
  takeoverRunsHere,
  unknownLaunchToken,
  yieldToDetachedDaemonSuccessor,
} from './cli'

describe('resolveModePlan', () => {
  it('defaults to all-in-one + setup hint when nothing is configured', () => {
    expect(resolveModePlan([], {})).toEqual({ mode: 'all-in-one', showSetupHint: true })
  })
  it('uses the configured mode when present', () => {
    expect(resolveModePlan([], { mode: 'server' })).toEqual({
      mode: 'server',
      showSetupHint: false,
    })
  })
  it('an explicit subcommand overrides config', () => {
    expect(resolveModePlan(['daemon'], { mode: 'all-in-one' })).toMatchObject({ mode: 'daemon' })
  })
  it('--server flag is carried into the plan', () => {
    expect(resolveModePlan(['daemon', '--server', 'ws://h:1'], {})).toMatchObject({
      mode: 'daemon',
      serverUrl: 'ws://h:1',
    })
  })
  it('config.serverUrl is used when no flag', () => {
    expect(resolveModePlan(['daemon'], { serverUrl: 'ws://cfg:1' })).toMatchObject({
      serverUrl: 'ws://cfg:1',
    })
  })
  it('--pair and --name are carried into the plan for a fresh remote daemon', () => {
    expect(
      resolveModePlan(
        ['daemon', '--server', 'ws://h:1', '--pair', 'ABC123', '--name', 'laptop'],
        {},
      ),
    ).toEqual({
      mode: 'daemon',
      serverUrl: 'ws://h:1',
      pairCode: 'ABC123',
      name: 'laptop',
      showSetupHint: false,
    })
  })
  it('--pair and --name are absent when not passed', () => {
    const plan = resolveModePlan(['daemon', '--server', 'ws://h:1'], {})
    expect(plan).not.toHaveProperty('pairCode')
    expect(plan).not.toHaveProperty('name')
  })
  it('daemon pairCode falls back to config.pairCode when no --pair flag', () => {
    expect(
      resolveModePlan(['daemon'], { serverUrl: 'ws://cfg:1', pairCode: 'CFG999' }),
    ).toMatchObject({
      mode: 'daemon',
      serverUrl: 'ws://cfg:1',
      pairCode: 'CFG999',
    })
  })
  it('--pair flag wins over config.pairCode', () => {
    expect(
      resolveModePlan(['daemon', '--pair', 'FLAG1'], {
        serverUrl: 'ws://cfg:1',
        pairCode: 'CFG999',
      }),
    ).toMatchObject({ pairCode: 'FLAG1' })
  })
  it('carries the durable bind host into every server launch plan', () => {
    expect(resolveModePlan(['server'], { mode: 'server', bindHost: '0.0.0.0' })).toMatchObject({
      mode: 'server',
      bindHost: '0.0.0.0',
    })
  })
})

// ---------------------------------------------------------------------------
// resolvePlan — the one pure launch resolver. These tests PIN current behavior
// across the mode × persistence × TTY matrix (#251; POD-333 removed the
// pendingPersistence axis — the config migration resolves it before the plan).
// ---------------------------------------------------------------------------

/** resolvePlan with quiet defaults: empty env, no TTY (the headless/systemd baseline). */
function plan(
  config: Parameters<typeof resolvePlan>[0],
  argv: string[] = [],
  env: Record<string, string | undefined> = {},
  tty = false,
): LaunchPlan {
  return resolvePlan(config, argv, env, tty)
}

it('reads the local daemon link for machine status', () => {
  expect(plan({}, ['machine', 'status'])).toEqual({ kind: 'status' })
})

describe('podium install-finish (the installer handoff) [POD-3274]', () => {
  it('routes to its own plan, carrying the flags through untouched', () => {
    const argv = ['install-finish', '--dest', '/d', '--bin', '/b', '--command', 'podium']
    expect(plan({}, argv)).toEqual({ kind: 'install-finish', argv: argv.slice(1) })
  })

  it('routes even on a fresh box with no config, where setup would otherwise claim it', () => {
    // A fresh install IS the case this runs in, so a first-run setup branch must not win.
    expect(
      plan({}, ['install-finish', '--dest', '/d', '--bin', '/b', '--command', 'podium'], {}, true)
        .kind,
    ).toBe('install-finish')
  })
})

describe('ordinary local setup inference', () => {
  it('accepts source and desktop launchers only on a loopback bind', () => {
    expect(shouldInferLocalSetupDefault({ localSetupDefault: true }, {})).toBe(true)
    expect(shouldInferLocalSetupDefault({}, { PODIUM_DESKTOP_SUPERVISED: '1' })).toBe(true)
    expect(
      shouldInferLocalSetupDefault({ localSetupDefault: true }, { PODIUM_HOST: '0.0.0.0' }),
    ).toBe(false)
    expect(shouldInferLocalSetupDefault({}, {})).toBe(false)
    expect(shouldInferLocalSetupDefault({ localSetupDefault: true }, {}, ['setup'])).toBe(false)
    expect(shouldInferLocalSetupDefault({ localSetupDefault: true }, {}, ['--takeover'])).toBe(true)
    // The desktop's own launch (POD-2508): a fresh install enrolls its machine from here.
    expect(
      shouldInferLocalSetupDefault({}, { PODIUM_DESKTOP_SUPERVISED: '1' }, [
        'parent',
        '--takeover',
      ]),
    ).toBe(true)
    expect(
      shouldInferLocalSetupDefault({ localSetupDefault: true }, {}, ['daemon', '--takeover']),
    ).toBe(false)
    expect(
      shouldInferLocalSetupDefault({ localSetupDefault: true }, {}, ['--takeover', 'parent']),
    ).toBe(false)
  })
})

describe('takeover process ownership', () => {
  it('keeps the native desktop child in-process while deferring only to systemd', () => {
    expect(takeoverRunsHere('desktop')).toBe(true)
    expect(takeoverRunsHere('foreground')).toBe(true)
    expect(takeoverRunsHere('systemd')).toBe(false)
  })
})
describe('detached daemon restart handoff', () => {
  it('waits before role registration and yields to a coordinator successor', async () => {
    const env: NodeJS.ProcessEnv = { PODIUM_RESTART_PARENT_PID: '4242' }
    const waits: number[] = []
    let successorChecks = 0

    const yielded = await yieldToDetachedDaemonSuccessor({
      env,
      isAlive: () => false,
      successorPid: () => (++successorChecks === 2 ? 5151 : undefined),
      wait: async (milliseconds) => {
        waits.push(milliseconds)
      },
      now: () => 1,
    })

    expect(yielded).toBe(true)
    expect(waits).toEqual([25])
    expect(env.PODIUM_RESTART_PARENT_PID).toBeUndefined()
  })

  it('continues as the only successor after the coordinator grace expires', async () => {
    const env: NodeJS.ProcessEnv = { PODIUM_RESTART_PARENT_PID: '4242' }
    let time = 0

    const yielded = await yieldToDetachedDaemonSuccessor({
      env,
      isAlive: () => false,
      successorPid: () => 4242,
      wait: async () => {},
      now: () => (time += 1_000),
    })

    expect(yielded).toBe(false)
    expect(env.PODIUM_RESTART_PARENT_PID).toBeUndefined()
  })

  it('does nothing for an ordinary daemon launch', async () => {
    await expect(
      yieldToDetachedDaemonSuccessor({
        env: {},
        successorPid: () => 5151,
      }),
    ).resolves.toBe(false)
  })
})

describe('resolvePlan — launch matrix', () => {
  it('routes fresh VPS setup only through an interactive terminal', () => {
    expect(plan({}, ['setup', '--vps'], {}, true)).toEqual({
      kind: 'interactive-vps-setup',
      port: 18787,
    })
    expect(plan({}, ['setup', '--vps'])).toMatchObject({ kind: 'usage-error' })
  })

  it('systemd-recorded box, bare invocation → the parent unit', () => {
    expect(plan({ mode: 'all-in-one', persistence: 'systemd' })).toEqual({
      kind: 'systemd-managed',
      units: ['podium.service'],
      mode: 'all-in-one',
      port: 18787,
    })
  })
  it('systemd-recorded server and daemon boxes both use the parent unit', () => {
    expect(plan({ mode: 'server', persistence: 'systemd' })).toEqual({
      kind: 'systemd-managed',
      units: ['podium.service'],
      mode: 'server',
      port: 18787,
    })
    expect(plan({ mode: 'daemon', serverUrl: 'wss://relay', persistence: 'systemd' })).toEqual({
      kind: 'systemd-managed',
      units: ['podium.service'],
      mode: 'daemon',
      port: 18787,
    })
  })
  it('routes named managed instances only to their own parent unit', () => {
    expect(
      plan({ mode: 'all-in-one', persistence: 'systemd' }, [], { PODIUM_INSTANCE: 'blue' }),
    ).toEqual({
      kind: 'systemd-managed',
      units: ['podium-blue.service'],
      mode: 'all-in-one',
      // A named instance binds its OWN derived port, not the default one — the
      // plan carries the port because ensuring the split may mean installing it.
      port: defaultInstancePorts('blue').server,
    })
  })
  it('`podium janitor` says where the janitor went instead of starting one', () => {
    // PDM-27 deleted the standalone process. The word survives as an ANSWER: an
    // operator or an old script that types it learns the janitor is the
    // server's, rather than reading "unknown argument".
    expect(plan({}, ['janitor'])).toEqual({
      kind: 'usage-error',
      message: 'The background worker is owned by the server. This command has been retired.',
    })
    expect(plan({}, ['janitor', '--server', 'http://localhost:23000'])).toMatchObject({
      kind: 'usage-error',
    })
  })
  it('detached-recorded box, bare invocation → ensure the detached split is up', () => {
    expect(plan({ mode: 'all-in-one', persistence: 'detached' })).toEqual({
      kind: 'detached-managed',
      mode: 'all-in-one',
      port: 18787,
    })
  })
  it('an explicit server component runs the server and nothing beside it', () => {
    const p = plan({ mode: 'all-in-one', persistence: 'systemd' }, ['server'])
    expect(p).toMatchObject({
      kind: 'in-process',
      roles: { server: true, daemon: false },
      claimRole: 'server',
    })
  })
  it('desktop sidecar: configured mode, no persistence, non-TTY bare → in-process all-in-one', () => {
    expect(plan({ mode: 'all-in-one' })).toMatchObject({
      kind: 'in-process',
      roles: { server: true, daemon: true },
      claimRole: 'all-in-one',
      daemonAuth: 'machine',
      runRecordMode: 'foreground',
      showSetupHint: false,
    })
  })
  it('mode set with no persistence is UNMANAGED, not half-configured (POD-333)', () => {
    // Pre-v2 this shape was ambiguous — "the desktop sidecar" or "configured
    // before the persistence step existed" — and a TTY run was routed back into
    // setup on the guess that it was the latter. The config version answers it:
    // a v2 file that names no persistence is not headless-managed, so a bare
    // `podium` hosts in this PID, TTY or not.
    expect(plan({ mode: 'all-in-one' }, [], {}, true)).toMatchObject({
      kind: 'in-process',
      claimRole: 'all-in-one',
    })
    expect(plan({ mode: 'all-in-one' })).toMatchObject({ kind: 'in-process' })
  })
  it('a migrated web-setup config launches as a managed split, with no reconcile state', () => {
    // v1 wrote `pendingPersistence` and the resolver had a plan variant for it.
    // The migration folds it into `persistence` before the resolver runs, so
    // what arrives here is an ordinary managed box.
    expect(plan({ mode: 'all-in-one', persistence: 'systemd' })).toEqual({
      kind: 'systemd-managed',
      units: ['podium.service'],
      mode: 'all-in-one',
      port: 18787,
    })
    expect(plan({ mode: 'server', persistence: 'detached' }, [], {}, true)).toEqual({
      kind: 'detached-managed',
      mode: 'server',
      port: 18787,
    })
  })
  it('client mode is never managed, whatever persistence says', () => {
    expect(plan({ mode: 'client', serverUrl: 'wss://relay', persistence: 'systemd' })).toEqual({
      kind: 'client',
      serverUrl: 'wss://relay',
    })
  })
  it('an explicit component subcommand runs in-process even on a managed box', () => {
    expect(plan({ mode: 'all-in-one', persistence: 'systemd' }, ['server'])).toMatchObject({
      kind: 'in-process',
      claimRole: 'server',
    })
  })
  it('a pre-applied source/desktop default enters the ordinary local launch on a TTY', () => {
    expect(plan({ mode: 'all-in-one' }, [], {}, true)).toMatchObject({
      kind: 'in-process',
      roles: { server: true, daemon: true },
      showSetupHint: false,
    })
  })
  it('fresh packaged/headless box on a TTY retains interactive setup', () => {
    expect(plan({}, [], {}, true)).toEqual({
      kind: 'interactive-setup',
      port: 18787,
      reason: 'first-run',
    })
  })
  it('fresh packaged box without a TTY serves advanced setup', () => {
    const packaged = plan({})
    expect(packaged).toMatchObject({
      kind: 'in-process',
      roles: { server: true, daemon: true },
      claimRole: 'all-in-one',
      showSetupHint: true,
    })
  })
  it('`podium setup` on a TTY → explicit interactive setup, any mode', () => {
    expect(plan({ mode: 'all-in-one', persistence: 'systemd' }, ['setup'], {}, true)).toEqual({
      kind: 'interactive-setup',
      port: 18787,
      reason: 'explicit',
    })
  })
  it('`podium setup` without a TTY → serve the web setup UI: server only, NO registry claim', () => {
    const setupPlan = plan({ mode: 'all-in-one', persistence: 'systemd' }, ['setup'])
    expect(setupPlan).toMatchObject({
      kind: 'in-process',
      roles: { server: true, daemon: false },
      claimRole: undefined,
      showSetupHint: true,
    })
  })
  it('client mode → client plan with the configured serverUrl', () => {
    expect(plan({ mode: 'client', serverUrl: 'wss://relay' })).toEqual({
      kind: 'client',
      serverUrl: 'wss://relay',
    })
  })
  it('`podium daemon --local` (split daemon on a host box) → local-split auth', () => {
    expect(
      plan({ mode: 'all-in-one', persistence: 'systemd' }, ['daemon', '--local']),
    ).toMatchObject({
      kind: 'in-process',
      roles: { server: false, daemon: true },
      claimRole: 'daemon',
      daemonAuth: 'machine',
    })
  })
  it('`podium daemon` against a remote server → remote auth (blocked-exit wiring)', () => {
    expect(plan({ mode: 'daemon', serverUrl: 'wss://relay' }, ['daemon'])).toMatchObject({
      kind: 'in-process',
      roles: { server: false, daemon: true },
      daemonAuth: 'machine',
    })
  })
  it('`podium server --roles` carries the parts of one server process (POD-7332)', () => {
    expect(plan({ mode: 'server' }, ['server', '--roles', 'api, worker'])).toMatchObject({
      kind: 'in-process',
      roles: { server: true, daemon: false },
      serverRoles: ['api', 'worker'],
    })
    // The Sync process is a process of its own (POD-7766).
    expect(plan({ mode: 'server' }, ['server', '--roles', 'sync'])).toMatchObject({
      serverRoles: ['sync'],
    })
    // Naming nothing is every role: the plan carries no list for the server to override.
    expect(plan({ mode: 'server' }, ['server'])).not.toHaveProperty('serverRoles')
  })
  it('refuses `--roles` it cannot run, and outside `podium server`', () => {
    for (const [argv, message] of [
      [['server', '--roles', 'api,cache'], /unknown server role 'cache'/],
      [['server', '--roles', 'api,sync'], /machine/],
      // An api process never holds session objects, on self-hosted too (POD-8168).
      [['server', '--roles', 'api,machine'], /never run in one process/],
      [['server', '--roles', 'room'], /unknown server role 'room'/],
      [['server', '--roles', ''], /names no server role/],
      [['all-in-one', '--roles', 'api'], /applies to `podium server` only/],
    ] as const) {
      const result = plan({ mode: 'server' }, [...argv])
      expect(result.kind, argv.join(' ')).toBe('usage-error')
      if (result.kind === 'usage-error') expect(result.message).toMatch(message)
    }
  })
  it('run record mode: NOTIFY_SOCKET → systemd; PODIUM_RUN_MODE=detached → detached', () => {
    expect(plan({ mode: 'server' }, ['server'], { NOTIFY_SOCKET: '/run/x' })).toMatchObject({
      runRecordMode: 'systemd',
    })
    expect(plan({ mode: 'server' }, ['server'], { PODIUM_RUN_MODE: 'detached' })).toMatchObject({
      runRecordMode: 'detached',
    })
    expect(plan({ mode: 'server' }, ['server'])).toMatchObject({ runRecordMode: 'foreground' })
  })
  it('the desktop sidecar is labeled foreground but logs to the FILE, not its dead stdout', () => {
    // The shell inherits the child's stdio and a Finder-launched .app's stdout is
    // nowhere, so the console sink wrote every record into a void: an all-in-one
    // desktop install had no all-in-one.ndjson at all.
    expect(plan({ mode: 'all-in-one' }, [], { PODIUM_DESKTOP_SUPERVISED: '1' })).toMatchObject({
      runRecordMode: 'foreground',
      logSinkMode: 'detached',
    })
    expect(plan({ mode: 'all-in-one' })).toMatchObject({
      runRecordMode: 'foreground',
      logSinkMode: 'foreground',
    })
  })
  it('port precedence: PODIUM_PORT env > config.port > 18787', () => {
    expect(plan({ mode: 'all-in-one', port: 2000 }, [], { PODIUM_PORT: '3000' })).toMatchObject({
      port: 3000,
    })
    expect(plan({ mode: 'all-in-one', port: 2000 })).toMatchObject({ port: 2000 })
    expect(plan({ mode: 'all-in-one' })).toMatchObject({ port: 18787 })
  })
})

describe('resolvePlan — utility subcommands', () => {
  it('update: channel precedence env > config > stable; feed env > config', () => {
    expect(plan({}, ['update'])).toEqual({
      kind: 'update',
      channel: 'stable',
      feedOverride: undefined,
    })
    expect(plan({ updateChannel: 'edge', updateFeed: 'http://cfg' }, ['update'])).toEqual({
      kind: 'update',
      channel: 'edge',
      feedOverride: 'http://cfg',
    })
    expect(
      plan({ updateChannel: 'edge', updateFeed: 'http://cfg' }, ['update'], {
        PODIUM_UPDATE_CHANNEL: 'stable',
        PODIUM_UPDATE_FEED: 'http://env',
      }),
    ).toEqual({ kind: 'update', channel: 'stable', feedOverride: 'http://env' })
  })
  /**
   * POD-244, folded into POD-3836: `podium update --channel edge` used to be
   * dropped on the floor and hit the STABLE feed, whose 404 read as "no such
   * release" rather than "that flag did nothing". The flag now decides the run.
   */
  it('update --channel overrides the resolved channel for this run only', () => {
    expect(plan({}, ['update', '--channel', 'edge'])).toEqual({
      kind: 'update',
      channel: 'edge',
      feedOverride: undefined,
    })
    expect(plan({ updateChannel: 'edge' }, ['update', '--channel=stable'])).toEqual({
      kind: 'update',
      channel: 'stable',
      feedOverride: undefined,
    })
    // The flag beats the env var, which is the whole point of typing it.
    expect(
      plan({}, ['update', '--channel', 'edge'], { PODIUM_UPDATE_CHANNEL: 'stable' }),
    ).toMatchObject({ channel: 'edge' })
  })

  it('update --channel with a channel that does not exist is a usage error', () => {
    expect(plan({}, ['update', '--channel', 'nightly'])).toMatchObject({
      kind: 'usage-error',
    })
    expect(plan({}, ['update', '--channel'])).toMatchObject({ kind: 'usage-error' })
  })

  it('update refuses a flag it does not declare instead of ignoring it', () => {
    const refused = plan({}, ['update', '--chanel', 'edge'])
    expect(refused.kind).toBe('usage-error')
    expect((refused as { message: string }).message).toMatch(
      /unknown flag --chanel \(did you mean --channel\?\)/,
    )
  })

  /**
   * The subcommands `resolvePlan` parses ITSELF (as opposed to the ones whose
   * argv it hands to a sub-CLI) used to read only the tokens they cared about
   * and drop the rest — `podium channel edge --force` switched the channel and
   * said nothing about a flag that does not exist.
   */
  it('refuses an unknown flag on the subcommands the launch path parses itself', () => {
    for (const argv of [
      ['channel', 'edge', '--force'],
      ['status', '--json'],
      ['stop', '--now'],
      ['set-server', 'wss://h', '--pair'],
      ['join-config', 'TOKEN', '--quiet'],
    ]) {
      expect(plan({}, argv), argv.join(' ')).toMatchObject({ kind: 'usage-error' })
    }
  })

  it('refuses the same flag inside an agent session, before raising an approval', () => {
    // The approval broker would otherwise ask the operator to approve a command
    // the operator path itself rejects.
    const agent = { PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1' }
    expect(plan({}, ['channel', 'edge', '--force'], agent)).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['stop', '--now'], agent)).toMatchObject({ kind: 'usage-error' })
    // …and still brokers the well-formed spelling.
    expect(plan({}, ['channel', 'edge'], agent)).toMatchObject({ kind: 'approval-request' })
  })

  it('routes `podium uninstall` to its command, and refuses it inside an agent session', () => {
    expect(plan({}, ['uninstall', '--yes'])).toEqual({ kind: 'uninstall', args: ['--yes'] })
    const agent = { PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1' }
    expect(plan({}, ['uninstall'], agent)).toMatchObject({
      kind: 'usage-error',
      message: expect.stringContaining('outside a managed agent session'),
    })
  })

  it('routes `podium tunnel` to its sub-CLI, and refuses it inside an agent session (POD-4640)', () => {
    expect(plan({}, ['tunnel', 'enable'])).toEqual({ kind: 'tunnel', args: ['enable'] })
    const agent = { PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1' }
    expect(plan({}, ['tunnel', 'enable'], agent)).toMatchObject({
      kind: 'usage-error',
      message: expect.stringContaining('outside a managed agent session'),
    })
  })

  it('refuses update --channel inside an agent session instead of dropping it', () => {
    const agent = { PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1' }
    // The approval op carries no channel, so brokering this would update from
    // the CONFIGURED channel and never mention the flag.
    expect(plan({}, ['update', '--channel', 'edge'], agent)).toMatchObject({
      kind: 'usage-error',
      message: expect.stringContaining('podium channel'),
    })
    expect(plan({}, ['update'], agent)).toMatchObject({ kind: 'approval-request' })
    expect(plan({}, ['update', '--chanel', 'edge'], agent)).toMatchObject({ kind: 'usage-error' })
  })

  it('leaves the subcommands that own their own argv alone', () => {
    // These hand the rest of argv to a sub-CLI, which does the refusing; the
    // launch path must not pre-judge flags it has no table for.
    expect(plan({}, ['issue', 'list', '--stage', 'in_progress']).kind).toBe('issue')
    expect(plan({}, ['machine', 'show', 'box', '--json']).kind).toBe('machine')
    expect(plan({}, ['machines', 'adopt', 'box', '--for', 'member'])).toMatchObject({
      kind: 'machine',
      args: ['adopt', 'box', '--for', 'member'],
    })
    expect(plan({}, ['logs', 'server', '-f']).kind).toBe('logs')
  })

  it('routes payload repair through the local or paired coordinator', () => {
    expect(plan({ mode: 'all-in-one', port: 19001 }, ['update', '--repair'])).toEqual({
      kind: 'repair-payload',
      serverUrl: 'http://localhost:19001',
      pairedDaemon: false,
    })
    expect(
      plan({ mode: 'daemon', serverUrl: 'wss://hub.example' }, ['update', '--repair']),
    ).toEqual({
      kind: 'repair-payload',
      serverUrl: 'wss://hub.example',
      pairedDaemon: true,
    })
    expect(plan({ mode: 'client' }, ['update', '--repair'])).toMatchObject({
      kind: 'usage-error',
    })
  })

  it('help: help/--help/-h anywhere, except the sub-CLIs that render their own', () => {
    expect(plan({}, ['help'])).toEqual({ kind: 'help' })
    expect(plan({}, ['--help'])).toEqual({ kind: 'help' })
    expect(plan({}, ['-h'])).toEqual({ kind: 'help' })
    expect(plan({}, ['daemon', '--help'])).toEqual({ kind: 'help' })
    expect(plan({}, ['issue', '--help'])).toEqual({ kind: 'issue', args: ['--help'] })
    expect(plan({}, ['quota', '--help'])).toEqual({ kind: 'quota', args: ['--help'] })
    expect(plan({}, ['session', '--help'])).toEqual({ kind: 'session', args: ['--help'] })
    expect(plan({}, ['worktree', '--help'])).toEqual({ kind: 'worktree', args: ['--help'] })
    expect(plan({}, ['workflow', '--help'])).toEqual({ kind: 'workflow', args: ['--help'] })
  })
  it('approval broker: agent sessions turn management ops into requests (#410)', () => {
    const agent = { PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1' }
    expect(plan({}, ['update'], agent)).toEqual({
      kind: 'approval-request',
      op: { kind: 'update' },
    })
    expect(plan({}, ['stop'], agent)).toEqual({ kind: 'approval-request', op: { kind: 'stop' } })
    expect(plan({}, ['channel', 'edge'], agent)).toEqual({
      kind: 'approval-request',
      op: { kind: 'channel', target: 'edge' },
    })
    // POD-2199: an agent may pin its machine to `dev` — the only channel a source
    // checkout's own target is published on. The operator path learned this in
    // POD-2198 and the brokered one did not, so an agent session on a source
    // machine sat on `stable`, where its target never appears.
    expect(plan({}, ['channel', 'dev'], agent)).toEqual({
      kind: 'approval-request',
      op: { kind: 'channel', target: 'dev' },
    })
    // Still closed: `target` becomes argv on the approving machine.
    expect(plan({}, ['channel', 'nope'], agent)).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['channel', 'nope'], agent)).toMatchObject({
      message: expect.stringContaining('dev'),
    })
    expect(plan({}, ['set-server', 'wss://x'], agent)).toEqual({
      kind: 'approval-request',
      op: { kind: 'set-server', target: 'wss://x' },
    })
    // status polling; outside agent sessions the command explains itself
    expect(plan({}, ['approval', 'status', 'apr_1'], agent)).toEqual({
      kind: 'approval-status',
      id: 'apr_1',
    })
    expect(plan({}, ['approval', 'status', 'apr_1'])).toMatchObject({ kind: 'usage-error' })
    // outside an agent session management ops run directly, as ever
    expect(plan({}, ['update'])).toMatchObject({ kind: 'update' })
    expect(plan({}, ['stop'])).toEqual({ kind: 'stop' })
    // work tools stay direct inside agent sessions
    expect(plan({}, ['issue', 'ready'], agent)).toEqual({ kind: 'issue', args: ['ready'] })
    expect(plan({}, ['quota', '--json'], agent)).toEqual({ kind: 'quota', args: ['--json'] })
    expect(plan({}, ['workflow', 'checkpoint', 'complete'], agent)).toEqual({
      kind: 'workflow',
      args: ['checkpoint', 'complete'],
    })
    expect(plan({}, ['status'], agent)).toEqual({ kind: 'status' })
  })

  it('approval broker: agents can request one-off current, selected, or fresh sessions', () => {
    const agent = { PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1' }
    const at = '2026-07-17T02:00:00.000Z'
    expect(
      plan({}, ['automation', 'schedule', '--at', at, '--message', 'Continue overnight.'], agent),
    ).toEqual({
      kind: 'approval-request',
      op: {
        kind: 'automation-schedule',
        name: 'Scheduled session wakeup',
        runAt: at,
        prompt: 'Continue overnight.',
        target: { kind: 'current' },
      },
    })
    expect(
      plan(
        {},
        [
          'automation',
          'schedule',
          '--at',
          at,
          '--message',
          'Check the result.',
          '--session',
          'sess_other',
          '--name',
          'Night result check',
        ],
        agent,
      ),
    ).toMatchObject({
      kind: 'approval-request',
      op: {
        name: 'Night result check',
        target: { kind: 'session', sessionId: 'sess_other' },
      },
    })
    expect(
      plan(
        {},
        [
          'automation',
          'schedule',
          '--at',
          at,
          '--message',
          'Start a clean run.',
          '--fresh',
          '--repo',
          '/repos/podium',
          '--agent',
          'codex',
          '--model',
          'gpt-5.7',
        ],
        agent,
      ),
    ).toMatchObject({
      kind: 'approval-request',
      op: {
        target: {
          kind: 'fresh',
          repoPath: '/repos/podium',
          agentKind: 'codex',
          model: 'gpt-5.7',
        },
      },
    })
    // [POD-1107] --agent is optional: absent means the server's configured
    // default harness, so the CLI must not invent one either.
    expect(
      plan(
        {},
        [
          'automation',
          'schedule',
          '--at',
          at,
          '--message',
          'Start a clean run.',
          '--fresh',
          '--repo',
          '/repos/podium',
        ],
        agent,
      ),
    ).toMatchObject({
      kind: 'approval-request',
      op: { target: { kind: 'fresh', repoPath: '/repos/podium' } },
    })
    expect(
      plan(
        {},
        [
          'automation',
          'schedule',
          '--at',
          at,
          '--message',
          'x',
          '--fresh',
          '--repo',
          '/repos/podium',
          '--agent',
          'not-a-harness',
        ],
        agent,
      ),
    ).toMatchObject({ kind: 'usage-error' })
    expect(
      plan({}, ['automation', 'schedule', '--at', 'nope', '--message', 'x'], agent),
    ).toMatchObject({
      kind: 'usage-error',
    })
    expect(
      plan(
        {},
        ['automation', 'schedule', '--at', at, '--message', 'x', '--fresh', '--session', 's2'],
        agent,
      ),
    ).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['automation', 'schedule', '--at', at, '--message', 'x'])).toMatchObject({
      kind: 'usage-error',
    })
  })

  it('agent-session detection: new name, legacy alias, and PODIUM_NO_RELAY escape hatch', () => {
    // Detection via the new PODIUM_AGENT_RELAY name.
    expect(plan({}, ['update'], { PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1' })).toEqual({
      kind: 'approval-request',
      op: { kind: 'update' },
    })
    // Legacy PODIUM_ISSUE_RELAY alone still detects an agent session (one-release alias).
    expect(plan({}, ['update'], { PODIUM_ISSUE_RELAY: 'http://127.0.0.1:1/issue/s1' })).toEqual({
      kind: 'approval-request',
      op: { kind: 'update' },
    })
    // PODIUM_NO_RELAY sheds the inherited relay → NOT an agent session → runs directly.
    expect(
      plan({}, ['update'], {
        PODIUM_NO_RELAY: '1',
        PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1',
      }),
    ).toMatchObject({ kind: 'update' })
  })

  it('rejects cross-instance inherited relay routing unless explicitly disabled', () => {
    const inherited = {
      PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1',
      PODIUM_SESSION_INSTANCE: 'blue',
      PODIUM_INSTANCE: 'green',
    }
    expect(plan({}, ['issue', 'ready'], inherited)).toMatchObject({
      kind: 'usage-error',
      message: expect.stringContaining('PODIUM_NO_RELAY=1'),
    })
    expect(plan({}, ['issue', 'ready'], { ...inherited, PODIUM_NO_RELAY: '1' })).toEqual({
      kind: 'issue',
      args: ['ready'],
    })
  })

  it('version: version/--version/-v', () => {
    expect(plan({}, ['version'])).toEqual({ kind: 'version' })
    expect(plan({}, ['--version'])).toEqual({ kind: 'version' })
    expect(plan({}, ['-v'])).toEqual({ kind: 'version' })
  })
  it('channel: with and without a target', () => {
    expect(plan({}, ['channel'])).toEqual({ kind: 'channel', target: undefined })
    expect(plan({}, ['channel', 'edge'])).toEqual({ kind: 'channel', target: 'edge' })
  })
  it('join-config: token required', () => {
    expect(plan({}, ['join-config', 'TOK'])).toEqual({ kind: 'join-config', token: 'TOK' })
    expect(plan({}, ['join-config', '-'])).toEqual({ kind: 'join-config', token: '-' })
    expect(plan({}, ['machine-key'])).toEqual({ kind: 'machine-key' })
    expect(plan({}, ['machine-key', 'extra'])).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['join-config'])).toEqual({
      kind: 'usage-error',
      message: 'usage: podium join-config <TOKEN>',
    })
  })
  it('limits move-recover to an operator checking the local journal', () => {
    expect(plan({}, ['move-recover'])).toEqual({ kind: 'move-recover' })
    expect(plan({}, ['move-recover', '--stay-here'])).toEqual({
      kind: 'move-recover',
      stayHere: true,
    })
    expect(plan({}, ['move-recover', '--stay-here', 'id'])).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['move-recover', 'id'])).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['move-recover', '--force'])).toMatchObject({ kind: 'usage-error' })
    const agent = { PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1' }
    expect(plan({}, ['move-recover'], agent)).toMatchObject({ kind: 'usage-error' })
  })

  it('set-server: target required', () => {
    expect(plan({}, ['set-server', 'wss://x'])).toEqual({ kind: 'set-server', target: 'wss://x' })
    expect(plan({}, ['set-server'])).toMatchObject({ kind: 'usage-error' })
  })
  it('routes explicit update-key recovery without entering launch mode', () => {
    expect(plan({}, ['update-key', 'trust', 'new-key'])).toEqual({
      kind: 'update-key',
      args: ['trust', 'new-key'],
    })
  })
  it('routes internal server-transfer lifecycle workers without entering launch mode', () => {
    expect(plan({}, ['server-transfer-promote', '11111111-1111-4111-8111-111111111111'])).toEqual({
      kind: 'server-transfer-promote',
      transferId: '11111111-1111-4111-8111-111111111111',
    })
    expect(plan({}, ['server-transfer-promote'])).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['server-transfer-retire-daemon'])).toEqual({
      kind: 'server-transfer-retire-daemon',
    })
  })
  it('fences stale host roles after source demotion unless recovery is explicit', () => {
    const config = { mode: 'daemon' as const, serverUrl: 'wss://target.example' }
    expect(plan(config, ['server'])).toMatchObject({
      kind: 'usage-error',
      message: expect.stringContaining('fenced'),
    })
    expect(plan(config, ['all'])).toMatchObject({
      kind: 'usage-error',
      message: expect.stringContaining('fenced'),
    })
    expect(plan(config, ['all-in-one'])).toMatchObject({ kind: 'usage-error' })
    expect(plan(config, ['server', '--takeover'])).toMatchObject({
      kind: 'in-process',
      claimRole: 'server',
      takeover: true,
    })
    expect(plan(config, ['all', '--takeover'])).toMatchObject({
      kind: 'usage-error',
    })
  })

  it('setup --repair wins over the interactive flow', () => {
    expect(plan({}, ['setup', '--repair'], {}, true)).toEqual({ kind: 'repair-config' })
  })
  it('setup --join: token + persist validation + port resolution', () => {
    expect(plan({ port: 2000 }, ['setup', '--join', 'TOK'])).toEqual({
      kind: 'join-setup',
      token: 'TOK',
      persistence: 'systemd',
      port: 2000,
    })
    expect(plan({}, ['setup', '--join', 'TOK', '--persist', 'detached'])).toMatchObject({
      kind: 'join-setup',
      persistence: 'detached',
    })
    expect(plan({}, ['setup', '--join'])).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['setup', '--join', 'TOK', '--persist', 'nohup'])).toEqual({
      kind: 'usage-error',
      message: "podium setup --persist must be systemd or detached (got 'nohup')",
    })
  })
  it('the removed spec command is an unknown argument', () => {
    expect(plan({}, ['spec'])).toEqual({
      kind: 'usage-error',
      message: "podium: unknown argument 'spec' (run `podium help` for usage)",
    })
  })

  it('issue/quota/worktree/logs carry their remaining args', () => {
    expect(plan({}, ['issue', 'list', '--all'])).toEqual({ kind: 'issue', args: ['list', '--all'] })
    expect(plan({}, ['quota', '--json'])).toEqual({ kind: 'quota', args: ['--json'] })
    expect(plan({}, ['worktree', '/x'])).toEqual({ kind: 'worktree', args: ['/x'] })
    expect(plan({}, ['logs', '-f'])).toEqual({ kind: 'logs', args: ['-f'] })
    // The crash export is a `logs` SUBCOMMAND, so the planner must hand the word
    // through rather than resolving it — `logsCommand` is what routes it.
    expect(plan({}, ['logs', 'export-crash', '--limit', '5'])).toEqual({
      kind: 'logs',
      args: ['export-crash', '--limit', '5'],
    })
  })
  it('status/stop', () => {
    expect(plan({}, ['status'])).toEqual({ kind: 'status' })
    expect(plan({}, ['stop'])).toEqual({ kind: 'stop' })
  })
})

// ---------------------------------------------------------------------------
// Issue #18: `podium all --help` used to boot the full stack and SIGTERM the
// running production instance. Help, unknown-token rejection, and the
// opt-in-only takeover are pinned here.
// ---------------------------------------------------------------------------

describe('resolvePlan — help (#18)', () => {
  it('`--help` / `-h` / `help` alone → help plan, never a launch', () => {
    expect(plan({}, ['--help'])).toEqual({ kind: 'help' })
    expect(plan({}, ['-h'])).toEqual({ kind: 'help' })
    expect(plan({}, ['help'])).toEqual({ kind: 'help' })
  })
  it('`all --help` (the incident invocation) → help, even with a configured box', () => {
    expect(plan({ mode: 'all-in-one', persistence: 'systemd' }, ['all', '--help'])).toEqual({
      kind: 'help',
    })
    expect(plan({}, ['server', '--help'])).toEqual({ kind: 'help' })
    expect(plan({}, ['setup', '--join', '--help'])).toEqual({ kind: 'help' })
  })
  it('help wins over TTY setup gates and utility dispatch', () => {
    expect(plan({}, ['--help'], {}, true)).toEqual({ kind: 'help' })
    expect(plan({}, ['update', '--help'])).toEqual({ kind: 'help' })
  })
  it('sub-CLIs with their own richer help keep their --help — logs included since POD-1947', () => {
    expect(plan({}, ['issue', '--help'])).toEqual({ kind: 'issue', args: ['--help'] })
    expect(plan({}, ['quota', '--help'])).toEqual({ kind: 'quota', args: ['--help'] })
    // `logs` used to fall through to the top-level help, which was right while it
    // was one file reader. It now has verbs that reach the server, and their
    // selectors do not fit in the top-level list.
    expect(plan({}, ['logs', '--help'])).toEqual({ kind: 'logs', args: ['--help'] })
  })
  it('helpText names the commands and the takeover flag', () => {
    const text = helpText()
    for (const word of ['all-in-one', 'server', 'daemon', 'setup', '--takeover', 'status', 'stop'])
      expect(text).toContain(word)
    expect(text).toContain('quota [--json]')
  })

  it('hides experimental commands until their flags are enabled', () => {
    const hidden = helpText()
    expect(hidden).not.toContain('spec <command>')
    expect(hidden).not.toContain('workflow <command>')

    const visible = helpText(new Set(['workflows']))
    expect(visible).not.toContain('spec <command>')
    expect(visible).toContain('workflow <command>')
  })

  it('uses server-resolved feature state for CLI discovery', async () => {
    const enabled = await resolveCliFeatures(
      {},
      {},
      {
        features: {
          state: {
            query: async () => ({
              flags: [
                { id: 'automations', enabled: true },
                { id: 'workflows', enabled: false },
                { id: 'unknown', enabled: true },
              ],
            }),
          },
        },
      },
    )
    expect([...enabled]).toEqual(['automations'])
  })

  it('falls back to config overrides when feature-state transport fails', async () => {
    const enabled = await resolveCliFeatures(
      { features: { automations: true, workflows: false } },
      { PODIUM_APP_VERSION: '1.0.0' },
      { features: { state: { query: async () => Promise.reject(new Error('offline')) } } },
    )
    expect(enabled.has('automations')).toBe(true)
    expect(enabled.has('workflows')).toBe(false)
  })
})

describe('resolvePlan — unknown launch tokens (#18)', () => {
  it('an unknown flag on the launch path is a usage error, not a boot', () => {
    expect(plan({}, ['all', '--halp'])).toEqual({
      kind: 'usage-error',
      message: "podium: unknown argument '--halp' (run `podium help` for usage)",
    })
  })
  it('a typo’d subcommand is a usage error, not a silent default-mode boot', () => {
    expect(plan({}, ['al'])).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['serve'])).toMatchObject({ kind: 'usage-error' })
  })
  it('known launch tokens (and value-flag arguments) pass validation', () => {
    expect(unknownLaunchToken(['all', '--takeover'])).toBeUndefined()
    expect(unknownLaunchToken(['daemon', '--local', '--server', 'ws://h:1'])).toBeUndefined()
    expect(unknownLaunchToken(['daemon', '--pair', 'ABC', '--name', 'box'])).toBeUndefined()
    expect(unknownLaunchToken(['setup', '--reconfigure'])).toBeUndefined()
    expect(unknownLaunchToken(['--bogus'])).toBe('--bogus')
  })
})

describe('resolvePlan — takeover is opt-in (#18)', () => {
  it('a plain launch carries takeover: false', () => {
    expect(plan({}, ['all'])).toMatchObject({
      kind: 'in-process',
      claimRole: 'all-in-one',
      takeover: false,
    })
    expect(plan({ mode: 'server' }, ['server'])).toMatchObject({ takeover: false })
  })
  it('--takeover flips the flag (all modes)', () => {
    expect(plan({}, ['all', '--takeover'])).toMatchObject({
      kind: 'in-process',
      claimRole: 'all-in-one',
      takeover: true,
    })
    expect(plan({}, ['server', '--takeover'])).toMatchObject({ takeover: true })
    expect(
      plan({ mode: 'daemon', serverUrl: 'wss://relay' }, ['daemon', '--takeover']),
    ).toMatchObject({ claimRole: 'daemon', takeover: true })
  })
  it('alreadyRunningMessage names the role, pid/port, and the escape hatches', () => {
    const msg = alreadyRunningMessage('all-in-one', { pid: 4242, port: 18787 })
    expect(msg).toContain('all-in-one')
    expect(msg).toContain('pid 4242')
    expect(msg).toContain('port 18787')
    expect(msg).toContain('podium stop')
    expect(msg).toContain('--takeover')
    expect(alreadyRunningMessage('daemon', { pid: 7 })).not.toContain('port')
  })
})

describe('daemonOptionsForPlan', () => {
  it('authenticates the all-in-one daemon as THIS HOST, by its minted id', () => {
    // The id comes from `<stateDir>/machine.id` (POD-318) — the same file the
    // split-mode daemon and the server read — so it is passed in here rather than
    // asserted as a constant. What this pins is that the option carries the HOST's
    // identity with the normal machine credential path.
    expect(
      daemonOptionsForPlan(
        { mode: 'all-in-one', showSetupHint: false },
        18787,
        asMachineId('host-machine-id'),
      ),
    ).toEqual({
      serverUrl: 'ws://localhost:18787',
      machineId: 'host-machine-id',
      exitStopsServer: true,
      inServerProcess: true,
      installCodexHooks: true,
      installGrokHooks: true,
    })
  })

  it('tells the all-in-one daemon that its exit would stop the server too', () => {
    // POD-2210. The launcher is the ONLY place that knows this daemon shares a
    // PID with the server, and the daemon needs it to refuse an update whose
    // last step is an exit nothing would undo. Pinned here rather than only in
    // the daemon because the fact travels across an app boundary: a daemon that
    // is never told simply converges and takes the server down with it.
    expect(
      daemonOptionsForPlan(
        { mode: 'all-in-one', showSetupHint: false },
        18787,
        asMachineId('host-machine-id'),
      ).exitStopsServer,
    ).toBe(true)
  })

  it('lazily mints the host id for an all-in-one daemon', () => {
    const readHostMachineId = vi.fn(() => asMachineId('minted-host-machine-id'))

    expect(
      daemonOptionsForPlan(
        { mode: 'all-in-one', showSetupHint: false },
        18787,
        undefined,
        readHostMachineId,
      ).machineId,
    ).toBe('minted-host-machine-id')
    expect(readHostMachineId).toHaveBeenCalledOnce()
  })

  it('never claims a split-mode daemon would stop a server by exiting', () => {
    // The daemon unit, the detached daemon and `podium daemon --server …` each
    // own their process. Setting the flag there would refuse updates on exactly
    // the machines the fleet exists to update.
    expect(
      daemonOptionsForPlan(
        { mode: 'daemon', serverUrl: 'wss://relay.example', showSetupHint: false },
        18787,
      ).exitStopsServer,
    ).toBeUndefined()
  })

  it('keeps remote daemon auth based on serverUrl and pair code', () => {
    const readHostMachineId = vi.fn(() => asMachineId('unused-host-machine-id'))

    expect(
      daemonOptionsForPlan(
        {
          mode: 'daemon',
          serverUrl: 'wss://relay.example',
          pairCode: 'PAIR1',
          showSetupHint: false,
        },
        18787,
        undefined,
        readHostMachineId,
      ),
    ).toEqual({
      serverUrl: 'wss://relay.example',
      pairCode: 'PAIR1',
      installCodexHooks: true,
      installGrokHooks: true,
    })
    expect(readHostMachineId).not.toHaveBeenCalled()
  })
})

describe('portInUseMessage', () => {
  it('names the port and points at the already-running server instead of a stack trace', () => {
    const msg = portInUseMessage(18787)
    expect(msg).toContain('18787')
    expect(msg.toLowerCase()).toContain('already')
    expect(msg).toContain('http://localhost:18787')
  })
})

describe('doctor and restart commands', () => {
  it('routes the new local commands and their options', () => {
    expect(plan({}, ['doctor', '--fix', '--report'])).toEqual({
      kind: 'doctor',
      args: ['--fix', '--report'],
    })
    expect(plan({}, ['restart'])).toEqual({ kind: 'restart' })
    expect(plan({}, ['doctor', '--fiz'])).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['restart', '--now'])).toMatchObject({ kind: 'usage-error' })
  })
  it('keeps read-only diagnostics available in agent sessions and guards service mutations', () => {
    const agent = { PODIUM_AGENT_RELAY: 'http://127.0.0.1:1/agent/s1' }
    expect(plan({}, ['doctor', '--report'], agent)).toEqual({ kind: 'doctor', args: ['--report'] })
    expect(plan({}, ['doctor', '--fix'], agent)).toMatchObject({ kind: 'usage-error' })
    expect(plan({}, ['restart'], agent)).toMatchObject({ kind: 'usage-error' })
  })
})
