import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultInstancePorts } from '@podium/runtime/instance'
import { afterEach, describe, expect, it } from 'vitest'
import {
  enableSystemdUnits,
  installSystemd,
  maskSystemdUnitsRuntime,
  removeUserUnits,
  renderDaemonUnit,
  renderParentUnit,
  renderServerUnit,
  renderSystemdFiles,
  renderTunnelUnit,
  runsInSystemdUnit,
  startSystemdUnits,
  systemdUnitEnabled,
  systemdUnitManaged,
  systemdUnitRuntimeMasked,
  unmaskSystemdUnits,
  userUnitDir,
} from './cli-systemd'
import { fakeSystemctl } from './test-support/systemctl'

describe.skipIf(process.platform === 'win32')('persistent systemd enablement', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  })

  it.each([
    'enabled',
    'enabled-runtime',
    'static',
    'indirect',
    'alias',
    'linked',
    'disabled',
    'masked',
  ])('requires enabled on disk rather than the successful %s exit status', (state) => {
    cleanups.push(fakeSystemctl(state))
    expect(systemdUnitEnabled('podium-blue.service')).toBe(state === 'enabled')
  })

  it('keeps active-but-disabled units managed for role demotion, without calling them enabled', () => {
    cleanups.push(fakeSystemctl())
    expect(systemdUnitManaged('podium.service')).toBe(true)
    expect(systemdUnitEnabled('podium.service')).toBe(false)
  })
})

describe('renderServerUnit', () => {
  it('is a Type=notify, watchdog, Restart=always user unit calling podium server', () => {
    const u = renderServerUnit()
    expect(u).toContain('ExecStart=%h/.local/bin/podium server')
    expect(u).toContain('Type=notify')
    expect(u).toContain('WatchdogSec=30')
    expect(u).toContain('Restart=always')
    expect(u).toContain('WantedBy=default.target')
  })
  it('runs in the interactive scheduling tier (POD-598)', () => {
    const u = renderServerUnit()
    expect(u).toContain('CPUWeight=900')
    expect(u).toContain('IOWeight=500')
    expect(u).toContain('MemoryLow=512M')
  })
  it('prefers supported per-user runtimes for updater build children', () => {
    const dirs = pathDirs(renderServerUnit())
    expect(dirs, 'server unit has no Environment=PATH').not.toEqual([])
    expect(dirs).toContain('%h/.local/bin')
    expect(dirs).toContain('%h/.bun/bin')
    expect(dirs.findLastIndex((dir) => dir.startsWith('%h/'))).toBeLessThan(
      dirs.findIndex((dir) => dir.startsWith('/')),
    )
  })
  it('renders a named server with an explicit identity and command', () => {
    const u = renderServerUnit('blue')
    expect(u).toContain('Environment=PODIUM_INSTANCE=blue')
    expect(u).toContain('ExecStart=%h/.local/bin/podium-blue server')
  })
})

/** The `Environment=PATH=` dirs of a rendered unit, in order. */
function pathDirs(unit: string): string[] {
  return unit.match(/^Environment=PATH=(.*)$/m)?.[1]?.split(':') ?? []
}

describe('renderDaemonUnit', () => {
  it('local split daemon auths as the local machine at the given server URL', () => {
    const u = renderDaemonUnit({ serverUrl: 'ws://localhost:18787', local: true })
    expect(u).toContain(
      'ExecStart=%h/.local/bin/podium daemon --local --server ws://localhost:18787',
    )
    expect(u).toContain('After=network-online.target podium-server.service')
    expect(u).toContain('Type=notify')
    expect(u).toContain(
      'Environment=PATH=%h/.local/share/mise/shims:%h/.local/bin:%h/.bun/bin:%h/.opencode/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin',
    )
    expect(u).toContain('Restart=always')
  })
  it('renders a named local daemon against only its named server unit', () => {
    const u = renderDaemonUnit({
      instanceId: 'blue',
      serverUrl: 'ws://localhost:23000',
      local: true,
    })
    expect(u).toContain('Environment=PODIUM_INSTANCE=blue')
    expect(u).toContain('ExecStart=%h/.local/bin/podium-blue daemon --local')
    expect(u).toContain('After=network-online.target podium-blue-server.service')
    expect(u).not.toContain('After=network-online.target podium-server.service')
  })
  // #220: the daemon spawns the agent CLIs, which inherit its PATH (agent-bridge session.ts
  // spreads process.env). A dir missing here means `claude`/`codex`/`opencode` are simply not
  // found once the daemon runs under systemd, even though they work in an interactive shell.
  it('PATH covers every per-user dir an agent CLI installs into (#220)', () => {
    const dirs = pathDirs(renderDaemonUnit())
    expect(dirs, 'daemon unit has no Environment=PATH').not.toEqual([])
    // claude (native installer), grok, cursor-agent, and abduco all land in ~/.local/bin.
    expect(dirs).toContain('%h/.local/bin')
    // codex installs as a bun/npm global → ~/.bun/bin when bun is the package manager.
    expect(dirs).toContain('%h/.bun/bin')
    // opencode's install script hardcodes its own prefix.
    expect(dirs).toContain('%h/.opencode/bin')
  })
  it('prefers per-user CLI dirs over system dirs (#220)', () => {
    const dirs = pathDirs(renderDaemonUnit())
    const lastUser = dirs.findLastIndex((d) => d.startsWith('%h/'))
    const firstSystem = dirs.findIndex((d) => d.startsWith('/'))
    // A user-installed `claude` must win over a stale system-wide one.
    expect(lastUser).toBeLessThan(firstSystem)
  })
  it('join case (no serverUrl) uses config-driven bare `podium daemon`', () => {
    const u = renderDaemonUnit()
    expect(u).toContain('ExecStart=%h/.local/bin/podium daemon\n')
    expect(u).not.toContain('--server')
  })
  it('does not crash-loop on a terminally-blocked daemon (#19): exit 78 prevents restart', () => {
    // DAEMON_BLOCKED_EXIT_CODE — the exit the daemon uses when the server rejected its
    // handshake for good (pairRejected / helloRejected). Restart=always must not apply.
    const u = renderDaemonUnit()
    expect(u).toContain('Restart=always')
    expect(u).toContain('RestartPreventExitStatus=78')
    // The server unit has no pairing handshake — no blocked exit to except.
    expect(renderServerUnit()).not.toContain('RestartPreventExitStatus')
  })
  it('runs in the interactive scheduling tier (POD-598)', () => {
    // POD-594: the daemon main thread runqueue-waited 60% of wall time when it competed
    // with per-agent scopes at uniform default CPUWeight=100.
    const u = renderDaemonUnit()
    expect(u).toContain('CPUWeight=900')
    expect(u).toContain('IOWeight=500')
    expect(u).toContain('MemoryLow=2G')
  })
})

describe('renderParentUnit', () => {
  it('is Type=notify with watchdog, Restart=always, takeover, interactive tier', () => {
    const u = renderParentUnit()
    expect(u).toContain('Type=notify')
    expect(u).toContain('WatchdogSec=90')
    expect(u).toContain('Restart=always')
    expect(u).toContain('ExecStart=%h/.local/bin/podium parent --takeover')
    expect(u).toContain('CPUWeight=900')
    expect(u).toContain('IOWeight=500')
    expect(u).toContain('MemoryLow=2G')
    expect(u).toContain('WantedBy=default.target')
  })
})

describe('systemd profile rendering', () => {
  it('places mise shims before standalone Bun for packaged and dev children', () => {
    for (const profile of ['packaged', 'dev'] as const) {
      const unit = renderParentUnit({ profile, home: '/home/test' })
      const dirs = pathDirs(unit)
      const home = profile === 'packaged' ? '%h' : '/home/test'
      expect(dirs[0]).toBe(`${home}/.local/share/mise/shims`)
      expect(dirs.indexOf(`${home}/.bun/bin`)).toBeGreaterThan(0)
    }
  })

  it('packaged profile emits exactly podium.service', () => {
    const files = renderSystemdFiles({ profile: 'packaged', instanceId: 'default' }).units
    expect(Object.keys(files)).toEqual(['podium.service'])
    expect(files['podium.service']).toBe(renderParentUnit({ profile: 'packaged' }))
    expect(files['podium-server.service']).toBeUndefined()
    expect(files['podium-daemon.service']).toBeUndefined()
    expect(files['podium-janitor.service']).toBeUndefined()
  })

  it('keeps the packaged parent instance-scoped', () => {
    const files = renderSystemdFiles({ profile: 'packaged', instanceId: 'blue', port: 23000 }).units
    expect(Object.keys(files)).toEqual(['podium-blue.service'])
    expect(files['podium-blue.service']).toContain('Environment=PODIUM_INSTANCE=blue')
    expect(files['podium-blue.service']).toContain(
      'ExecStart=%h/.local/bin/podium-blue parent --takeover',
    )
    expect(files['podium-blue.service']).toContain('Environment=PODIUM_PORT=23000')
  })

  it('dev profile emits exactly the parent unit — extras are dropped', () => {
    const files = renderSystemdFiles({ profile: 'dev', instanceId: 'blue', port: 23000 }).units
    expect(Object.keys(files)).toEqual(['podium-blue.service'])
    expect(files['podium-blue.service']).toContain('Environment=PODIUM_INSTANCE=blue')
    expect(files['podium-blue.service']).toContain('Environment=PODIUM_PORT=23000')
    expect(files['podium-blue.service']).toContain('Environment=PODIUM_DEV_SOURCE_ROOT=')
    expect(files['podium-blue.service']).toContain('podium-blue parent --takeover')
    expect(files['podium-blue.service']).not.toContain('--conditions=@podium/source')
    expect(files['podium-blue-redeploy.service']).toBeUndefined()
    expect(files['podium-blue-health.service']).toBeUndefined()
    expect(files['podium-blue-health.timer']).toBeUndefined()
    expect(files['podium-blue-backend.service']).toBeUndefined()
    expect(files['podium-blue-server.service']).toBeUndefined()
  })
})

describe('userUnitDir', () => {
  it('respects XDG_CONFIG_HOME', () => {
    const prev = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = '/tmp/xdg'
    try {
      expect(userUnitDir()).toBe('/tmp/xdg/systemd/user')
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prev
    }
  })
})

describe('migration systemd operations', () => {
  it('keeps the configured port authoritative while the legacy three-unit topology is armed', () => {
    const instanceId = 'update-e2e'
    const configuredPort = 18_787
    const derivedDefault = defaultInstancePorts(instanceId).server
    expect(derivedDefault).not.toBe(configuredPort)

    // This is the population the topology migration starts from, not a fresh
    // parent-only install: the packaged role units remain live until the new
    // parent proves healthy, and each must resolve the operator's configured
    // port through the same runtime source for that entire safety window. The
    // legacy janitor unit is no longer among them because nothing renders one
    // any more (PDM-27) — retiring the one an old install already has on disk
    // is the migration's job, asserted in role-reconcile.test.ts.
    const legacyUnits = {
      server: renderServerUnit({ profile: 'packaged', instanceId, port: configuredPort }),
      daemon: renderDaemonUnit({
        profile: 'packaged',
        instanceId,
        port: configuredPort,
        local: true,
      }),
    }
    const resolvedPorts = Object.fromEntries(
      Object.entries(legacyUnits).map(([role, unit]) => [
        role,
        unit.match(/^Environment=PODIUM_PORT=(\d+)$/m)?.[1],
      ]),
    )

    expect(
      resolvedPorts,
      `legacy migration roles must all read configured :${configuredPort}, not named default :${derivedDefault}`,
    ).toEqual({
      server: String(configuredPort),
      daemon: String(configuredPort),
    })
  })

  it('queues a start without waiting for it, unless a command asks to wait', () => {
    const commands: string[][] = []
    const run = (_cmd: string, args: string[]) => commands.push(args)
    startSystemdUnits(['podium.service'], { run })
    startSystemdUnits(['podium.service'], { run, wait: true })
    expect(commands).toEqual([
      ['--user', 'start', '--no-block', 'podium.service'],
      ['--user', 'start', 'podium.service'],
    ])
  })

  it('knows the unit a process runs in from its control group', () => {
    const base = '/user.slice/user-1001.slice/user@1001.service/app.slice'
    const inUnit = (cgroup: string) => runsInSystemdUnit('podium.service', () => cgroup)
    expect(inUnit(`0::${base}/podium.service\n`)).toBe(true)
    expect(inUnit(`12:pids:/x\n1:name=systemd:${base}/podium.service\n`)).toBe(true)
    expect(inUnit(`0::${base}/podium-daemon.service\n`)).toBe(false)
    expect(inUnit(`0::${base}/podium-blue.service\n`)).toBe(false)
    expect(
      runsInSystemdUnit('podium.service', () => {
        throw new Error('no /proc here')
      }),
    ).toBe(false)
  })

  it('arms the parent without starting it; start is a separate migration step', () => {
    const commands: Array<{ cmd: string; args: string[] }> = []
    enableSystemdUnits(['podium.service'], {
      run: (cmd, args) => commands.push({ cmd, args }),
    })
    expect(commands).toEqual([
      { cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
      { cmd: 'systemctl', args: ['--user', 'enable', 'podium.service'] },
    ])
    expect(commands.flatMap(({ args }) => args)).not.toContain('--now')
  })

  it.skipIf(process.platform === 'win32')(
    'fences named units above persistent definitions and preserves unrelated controls and drop-ins',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'podium-runtime-mask-'))
      const controls = join(root, 'systemd', 'user.control')
      const unit = 'podium-server.service'
      const dropin = join(controls, `${unit}.d`, '50-operator.conf')
      mkdirSync(join(dropin, '..'), { recursive: true })
      writeFileSync(dropin, '[Service]\nEnvironment=OPERATOR=kept\n')
      symlinkSync('/dev/null', join(controls, 'unrelated.service'))
      const commands: Array<{ cmd: string; args: string[] }> = []
      const deps = {
        runtimeDir: () => root,
        run: (cmd: string, args: string[]) => {
          commands.push({ cmd, args })
        },
      }
      try {
        maskSystemdUnitsRuntime([unit], deps)
        maskSystemdUnitsRuntime([unit], deps)
        expect(systemdUnitRuntimeMasked(unit, deps)).toBe(true)
        expect(readlinkSync(join(controls, unit))).toBe('/dev/null')
        unmaskSystemdUnits([unit], deps)
        expect(lstatSync(join(controls, unit), { throwIfNoEntry: false })).toBeUndefined()
        expect(systemdUnitRuntimeMasked(unit, deps)).toBe(false)
        expect(readlinkSync(join(controls, 'unrelated.service'))).toBe('/dev/null')
        expect(readFileSync(dropin, 'utf8')).toBe('[Service]\nEnvironment=OPERATOR=kept\n')
        expect(commands).toEqual([
          { cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
          { cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
          { cmd: 'systemctl', args: ['--user', '--runtime', 'unmask', unit] },
        ])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'refuses a non-mask runtime definition before fencing any other unit and never removes it',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'podium-runtime-definition-'))
      const controls = join(root, 'systemd', 'user.control')
      mkdirSync(controls, { recursive: true })
      const units = ['podium-server.service', 'podium-daemon.service']
      writeFileSync(join(controls, units[1]!), 'operator-owned definition')
      const commands: string[][] = []
      const deps = {
        runtimeDir: () => root,
        run: (_cmd: string, args: string[]) => {
          commands.push(args)
        },
      }
      try {
        expect(() => maskSystemdUnitsRuntime(units, deps)).toThrow('refusing to overwrite')
        expect(lstatSync(join(controls, units[0]!), { throwIfNoEntry: false })).toBeUndefined()
        expect(commands).toEqual([])
        unmaskSystemdUnits(units, deps)
        expect(readFileSync(join(controls, units[1]!), 'utf8')).toBe('operator-owned definition')
        expect(() => maskSystemdUnitsRuntime(['../outside.service'], deps)).toThrow(
          'not a user unit name',
        )
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'stops every legacy unit before deleting any unit file',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'podium-systemd-remove-'))
      const units = ['podium-server.service', 'podium-daemon.service']
      for (const unit of units) writeFileSync(join(dir, unit), unit)
      const commands: Array<{ cmd: string; args: string[] }> = []
      const stopped: string[] = []
      const runtimeDir = () => join(dir, 'runtime')
      const run = (cmd: string, args: string[]) => {
        commands.push({ cmd, args })
      }
      try {
        maskSystemdUnitsRuntime(units, { runtimeDir, run })
        commands.length = 0
        await removeUserUnits(units, {
          unitDir: () => dir,
          runtimeDir,
          run,
          afterStop: (unit) => {
            stopped.push(unit)
            expect(units.every((name) => existsSync(join(dir, name)))).toBe(true)
          },
          beforeRemove: () => {
            expect(stopped).toEqual(units)
            expect(units.every((name) => existsSync(join(dir, name)))).toBe(true)
            expect(units.every((name) => systemdUnitRuntimeMasked(name, { runtimeDir }))).toBe(true)
          },
        })
        expect(commands).toEqual([
          ...units.map((unit) => ({
            cmd: 'systemctl',
            args: ['--user', 'disable', '--now', unit],
          })),
          ...units.map((unit) => ({ cmd: 'systemctl', args: ['--user', 'reset-failed', unit] })),
          { cmd: 'systemctl', args: ['--user', '--runtime', 'unmask', ...units] },
          { cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
          ...units.map((unit) => ({ cmd: 'systemctl', args: ['--user', 'reset-failed', unit] })),
        ])
        expect(units.some((unit) => systemdUnitRuntimeMasked(unit, { runtimeDir }))).toBe(false)
        expect(units.some((name) => existsSync(join(dir, name)))).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
  it.skipIf(process.platform === 'win32')(
    'removes only links to retired definitions after all stops while their fence is held',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'podium-retired-links-'))
      const dir = join(root, 'units')
      const runtimeDir = () => join(root, 'runtime')
      const unit = 'podium-server.service'
      const definition = join(dir, unit)
      const dependencies = ['default.target.wants', 'other.target.requires', 'other.target.upholds']
      for (const dependency of dependencies) mkdirSync(join(dir, dependency), { recursive: true })
      writeFileSync(definition, '[Install]\nWantedBy=default.target\n')
      const ownedLinks = [
        join(dir, 'retired-alias.service'),
        ...dependencies.map((dependency) => join(dir, dependency, unit)),
      ]
      symlinkSync(definition, ownedLinks[0] as string)
      for (const path of ownedLinks.slice(1)) symlinkSync(`../${unit}`, path)
      const foreignLink = join(dir, dependencies[0] as string, 'foreign.service')
      symlinkSync(join(root, unit), foreignLink)
      const regular = join(dir, dependencies[1] as string, 'operator.service')
      writeFileSync(regular, 'operator-owned')
      const nested = join(dir, dependencies[2] as string, 'nested')
      mkdirSync(nested)
      symlinkSync(definition, join(nested, unit))
      const outside = join(root, 'operator')
      mkdirSync(outside)
      symlinkSync(definition, join(outside, unit))
      symlinkSync(outside, join(dir, 'operator.target.wants'))
      const dropin = join(dir, `${unit}.d`)
      mkdirSync(dropin)
      symlinkSync(definition, join(dropin, 'operator-link'))
      const run = () => {}
      try {
        maskSystemdUnitsRuntime([unit], { runtimeDir, run })
        const stillFenced = () => {
          expect(systemdUnitRuntimeMasked(unit, { runtimeDir })).toBe(true)
          expect(ownedLinks.every((path) => lstatSync(path).isSymbolicLink())).toBe(true)
          expect(existsSync(definition)).toBe(true)
        }
        await removeUserUnits([unit], {
          unitDir: () => dir,
          runtimeDir,
          run,
          afterStop: stillFenced,
          beforeRemove: stillFenced,
        })
        for (const path of ownedLinks)
          expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined()
        expect(readlinkSync(foreignLink)).toBe(join(root, unit))
        expect(readFileSync(regular, 'utf8')).toBe('operator-owned')
        expect(readlinkSync(join(nested, unit))).toBe(definition)
        expect(readlinkSync(join(outside, unit))).toBe(definition)
        expect(readlinkSync(join(dir, 'operator.target.wants'))).toBe(outside)
        expect(readlinkSync(join(dropin, 'operator-link'))).toBe(definition)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
  it('ignores already-unloaded retired names but surfaces a real reset failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-reset-failed-'))
    try {
      const deps = {
        unitDir: () => root,
        runtimeDir: () => join(root, 'runtime'),
        run: (_cmd: string, args: string[]) => {
          if (args.includes('reset-failed'))
            throw new Error('Unit podium-server.service not loaded.')
        },
      }
      await expect(removeUserUnits(['podium-server.service'], deps)).resolves.toBeUndefined()
      await expect(
        removeUserUnits(['podium-server.service'], {
          ...deps,
          run: (_cmd, args) => {
            if (args.includes('reset-failed')) throw new Error('access denied')
          },
        }),
      ).rejects.toThrow('access denied')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('installSystemd update-timer retirement', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function install(mode: 'all-in-one' | 'server' | 'daemon', instanceId = 'default') {
    const dir = mkdtempSync(join(tmpdir(), 'podium-systemd-install-'))
    dirs.push(dir)
    const commands: Array<{ cmd: string; args: string[] }> = []
    const result = installSystemd(mode, 18787, instanceId, {
      hasSystemctl: () => true,
      hasUserSystemd: () => true,
      unitDir: () => dir,
      run: (cmd, args) => commands.push({ cmd, args }),
      lingerEnabled: () => true,
    })
    expect(result).toEqual({ ok: true })
    return { dir, commands }
  }

  it.each([
    'all-in-one',
    'server',
    'daemon',
  ] as const)('setup/reconcile installs no update units in %s mode', (mode) => {
    const { dir, commands } = install(mode)
    expect(readdirSync(dir).filter((name) => name.includes('update'))).toEqual([])
    expect(commands.flatMap(({ args }) => args).filter((arg) => arg.includes('update'))).toEqual([])
  })

  it.each([
    'all-in-one',
    'server',
    'daemon',
  ] as const)('fresh %s installs write exactly podium.service', (mode) => {
    const { dir } = install(mode)
    expect(readdirSync(dir)).toEqual(['podium.service'])
  })

  it.each([
    {
      instanceId: 'default',
      timer: 'podium-update-user.timer',
      service: 'podium-update-user.service',
    },
    {
      instanceId: 'blue',
      timer: 'podium-blue-update.timer',
      service: 'podium-blue-update.service',
    },
  ])('disables and removes an existing $instanceId timer on setup/reconcile', (fixture) => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-systemd-install-'))
    dirs.push(dir)
    writeFileSync(join(dir, fixture.timer), 'legacy timer')
    writeFileSync(join(dir, fixture.service), 'legacy service')
    const commands: Array<{ cmd: string; args: string[] }> = []

    const result = installSystemd('server', 18787, fixture.instanceId, {
      hasSystemctl: () => true,
      hasUserSystemd: () => true,
      unitDir: () => dir,
      run: (cmd, args) => commands.push({ cmd, args }),
      lingerEnabled: () => true,
    })

    expect(result).toEqual({ ok: true })
    expect(commands).toContainEqual({
      cmd: 'systemctl',
      args: ['--user', 'disable', '--now', fixture.timer],
    })
    expect(readdirSync(dir)).not.toContain(fixture.timer)
    expect(readdirSync(dir)).not.toContain(fixture.service)
  })
})

describe('installSystemd linger (POD-5932)', () => {
  it('says how to keep the service running when linger could not be enabled', () => {
    // A non-root user over SSH on stock Ubuntu: polkit refuses enable-linger, the user
    // manager stops at logout and takes the server with it.
    const dir = mkdtempSync(join(tmpdir(), 'podium-systemd-linger-'))
    try {
      const result = installSystemd('server', 18787, 'default', {
        hasSystemctl: () => true,
        hasUserSystemd: () => true,
        unitDir: () => dir,
        run: (cmd) => {
          if (cmd === 'loginctl') throw new Error('Could not enable linger: Access denied')
        },
        lingerEnabled: () => false,
      })
      expect(result.ok).toBe(true)
      expect(result.lingerRemedy).toMatch(/^Run `sudo loginctl enable-linger \S+` once/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('installSystemd start for a joined machine (POD-7807)', () => {
  // The parent is READY only once its daemon reaches the remote server, so a blocking
  // start sat out systemd's whole start timeout when a join named a wrong address.
  it.each([
    ['daemon', true],
    ['server', false],
    ['all-in-one', false],
  ] as const)('%s mode: queues the start without waiting = %s', (mode, noBlock) => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-systemd-noblock-'))
    try {
      const calls: string[][] = []
      const result = installSystemd(mode, 18787, 'default', {
        hasSystemctl: () => true,
        hasUserSystemd: () => true,
        unitDir: () => dir,
        run: (cmd, args) => {
          calls.push([cmd, ...args])
        },
        lingerEnabled: () => true,
      })
      expect(result.ok).toBe(true)
      const start = calls.find((c) => c.includes('enable') && c.includes('--now'))
      expect(start).toBeDefined()
      expect(start?.includes('--no-block')).toBe(noBlock)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('renderTunnelUnit (POD-4640)', () => {
  const opts = {
    instanceId: 'default',
    binary: '/home/u/.local/share/podium/podium-tunnel',
    origin: 'http://127.0.0.1:18787',
    socket: '/home/u/.podium/run/control.sock',
  }

  it('runs podium-tunnel, restarts it, and never restarts a refusal', () => {
    const u = renderTunnelUnit(opts)
    expect(u).toContain(
      'ExecStart="/home/u/.local/share/podium/podium-tunnel" "--origin" "http://127.0.0.1:18787" "--socket" "/home/u/.podium/run/control.sock"',
    )
    expect(u).toContain('Restart=always')
    expect(u).toContain('RestartPreventExitStatus=78')
    // Stopping the unit takes cloudflared with it (default KillMode=control-group).
    expect(u).not.toMatch(/KillMode=(process|none)/)
  })

  it('is bound to nothing, so a Podium restart or update keeps the tunnel URL', () => {
    expect(renderTunnelUnit(opts)).not.toMatch(/^(PartOf|BindsTo|Requires)=/m)
  })

  it('quotes paths for systemd, including % and quotes', () => {
    const u = renderTunnelUnit({ ...opts, binary: '/opt/100%/"p"/podium-tunnel' })
    expect(u).toContain('ExecStart="/opt/100%%/\\"p\\"/podium-tunnel"')
  })

  it('is OFF by default: no install profile renders it; only `podium tunnel enable` writes it', () => {
    for (const profile of ['packaged', 'dev'] as const) {
      const units = Object.keys(renderSystemdFiles({ profile, instanceId: 'default' }).units)
      expect(units.some((name) => name.includes('tunnel'))).toBe(false)
    }
  })
})

describe('doctor unit refresh', () => {
  it('preserves a generated development profile while refreshing the instance and port', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-doctor-unit-'))
    try {
      expect(
        installSystemd('server', 23456, 'blue', {
          hasSystemctl: () => true,
          hasUserSystemd: () => true,
          unitDir: () => dir,
          run: () => {},
          lingerEnabled: () => true,
          renderOptions: { profile: 'dev', home: '/home/operator', repoRoot: '/src/podium' },
        }),
      ).toEqual({ ok: true })
      const unit = readFileSync(join(dir, 'podium-blue.service'), 'utf8')
      expect(unit).toContain('Environment=PODIUM_DEV_SOURCE_ROOT=/src/podium')
      expect(unit).toContain('Environment=HOME=/home/operator')
      expect(unit).toContain('Environment=PODIUM_PORT=23456')
      expect(unit).toContain('Environment=PODIUM_INSTANCE=blue')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
