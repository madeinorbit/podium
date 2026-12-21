import { createServer } from 'node:http'
import { asMachineId, type MachineWire, machineByRef } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import {
  lastSeenDescription,
  MachineCliError,
  type MachineClient,
  machineCliMain,
  machineHelpText,
  renderMachines,
  runMachineCli,
  selectMachine,
} from './machine-cli'

const NOW = Date.parse('2026-08-02T12:00:00.000Z')

const studio: MachineWire = {
  id: asMachineId('m-studio'),
  name: 'studio',
  hostname: 'studio',
  online: true,
  lastSeenAt: '2026-08-02T11:59:00.000Z',
  use: 'granted',
  inventory: {
    os: 'linux',
    arch: 'x64',
    podiumVersion: '0.1.2-edge.1',
    agents: [
      {
        kind: 'claude-code',
        installed: true,
        version: '2.0.1',
        login: { state: 'in', account: 'a@example.com' },
      },
      { kind: 'codex', installed: true, version: '1.4.0', login: { state: 'out' } },
      { kind: 'grok', installed: false, login: { state: 'unknown' } },
      {
        kind: 'opencode',
        installed: null,
        probeError: { reason: 'timed-out', timeoutMs: 60_000 },
        login: { state: 'in' },
      },
    ],
    tools: [],
  },
}

const quiet: MachineWire = {
  id: asMachineId('m-quiet'),
  name: 'quiet-box',
  hostname: 'quiet-box.example.net',
  online: false,
  lastSeenAt: '2026-07-22T12:00:00.000Z',
  use: 'granted',
}

const repos = [
  { machineId: asMachineId('m-studio'), path: '/home/user/src/podium' },
  { machineId: asMachineId('m-studio'), path: '/home/user/src/other' },
]

function fakeClient(machines: MachineWire[], repoRows = repos): MachineClient {
  return {
    machines: {
      listWithRepos: { query: async () => ({ machines, repos: repoRows }) },
      reprobe: { mutate: async () => ({ changed: false }) },
    },
  }
}

/** A machine this principal can SEE but not USE: the server drops both its
 *  inventory and its repo rows, so the view must not turn either absence into a
 *  claim about the machine. */
const seeOnly: MachineWire = {
  id: asMachineId('m-theirs'),
  name: 'someone-elses-box',
  hostname: 'someone-elses-box',
  online: true,
  lastSeenAt: '2026-08-02T11:59:00.000Z',
  use: 'denied',
}

describe('renderMachines', () => {
  it('reports liveness, use decision, harness readiness and registered repos', () => {
    const out = renderMachines([studio], repos, NOW)
    expect(out).toContain('studio — online · use granted')
    expect(out).toContain('linux/x64 · podium 0.1.2-edge.1')
    expect(out).toContain('claude-code 2.0.1: ready (a@example.com)')
    expect(out).toContain('codex 1.4.0: installed, NOT logged in')
    expect(out).toContain('grok: not installed')
    expect(out).toContain(
      'opencode: could not determine installation (probe timed out after 60s); retry',
    )
    expect(out).toContain('repos: /home/user/src/podium, /home/user/src/other')
  })

  it('names the age of an offline machine and the absence of a repo', () => {
    const out = renderMachines([quiet], repos, NOW)
    expect(out).toContain('quiet-box (quiet-box.example.net) — offline · use granted')
    expect(out).toContain('last seen 2026-07-22T12:00:00.000Z (11d ago)')
    expect(out).toContain('repos: none registered')
  })

  it('does not report a see-only machine as having no repos', () => {
    // The absence of repo rows for a `use: denied` machine says nothing about the
    // machine — only about this caller. Both strings are legal output; only one
    // is true here, and the wire cannot tell them apart.
    const out = renderMachines([seeOnly], repos, NOW)
    expect(out).toContain('repos: not available to this session')
    expect(out).not.toContain('none registered')
  })

  it('says inventory is unavailable rather than inventing an empty one', () => {
    // A `see`-only principal gets identity and liveness with the inventory field
    // dropped by the server projection. Rendering that as "no harnesses" would
    // read as a fact about the machine instead of a fact about the caller.
    const out = renderMachines([quiet], repos, NOW)
    expect(out).toContain('inventory: not available to this session')
    expect(out).not.toContain('harnesses:')
  })

  it('has something to say when nothing is visible', () => {
    expect(renderMachines([], [], NOW)).toBe('No machines are visible to this session.')
  })
})

describe('selectMachine', () => {
  it('matches on id, name and hostname', () => {
    expect(selectMachine([studio, quiet], 'm-quiet')).toBe(quiet)
    expect(selectMachine([studio, quiet], 'quiet-box')).toBe(quiet)
    expect(selectMachine([studio, quiet], 'quiet-box.example.net')).toBe(quiet)
  })

  it('refuses a near-miss instead of guessing which host was meant', () => {
    expect(() => selectMachine([studio, quiet], 'quiet')).toThrow(MachineCliError)
    expect(() => selectMachine([studio, quiet], 'quiet')).toThrow(/visible: studio, quiet-box/u)
  })

  it('id wins over a name that collides with a different machine id', () => {
    const decoy: MachineWire = { ...studio, id: asMachineId('quiet-box'), name: 'decoy' }
    expect(machineByRef([decoy, quiet], 'quiet-box')?.name).toBe('decoy')
  })
})

describe('lastSeenDescription', () => {
  it('is coarse on purpose and never invents a negative age', () => {
    expect(lastSeenDescription('2026-08-02T11:59:30.000Z', NOW)).toContain('just now')
    // Coarse: an hour-old machine reads "1h ago", not "1h 30m ago". Whether an offline
    // host is worth waiting for does not turn on the minutes.
    expect(lastSeenDescription('2026-08-02T10:30:00.000Z', NOW)).toContain('(1h ago)')
    expect(lastSeenDescription('2026-07-22T12:00:00.000Z', NOW)).toContain('11d ago')
    // A target clock ahead of ours must not render as "in the future" nonsense.
    expect(lastSeenDescription('2026-08-03T12:00:00.000Z', NOW)).toBe(
      'last seen 2026-08-03T12:00:00.000Z',
    )
    expect(lastSeenDescription('not-a-date', NOW)).toBe('last seen not-a-date')
  })
})

describe('runMachineCli', () => {
  it('lists by default and under an explicit `list`', async () => {
    const bare = await runMachineCli([], fakeClient([studio, quiet]), NOW)
    const explicit = await runMachineCli(['list'], fakeClient([studio, quiet]), NOW)
    expect(bare).toBe(explicit)
    expect(bare).toContain('studio')
    expect(bare).toContain('quiet-box')
  })

  it('reads the fleet in ONE call, not a machine list plus an unscoped repo list', async () => {
    const query = vi.fn(async () => ({ machines: [studio, quiet], repos }))
    await runMachineCli(
      [],
      {
        machines: {
          listWithRepos: { query },
          reprobe: { mutate: async () => ({ changed: false }) },
        },
      },
      NOW,
    )
    // Two calls would mean the paths came from repos.listDetailed, which returns every
    // row on every machine regardless of who is asking.
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('shows one machine, and only that machine', async () => {
    const out = await runMachineCli(['show', 'quiet-box'], fakeClient([studio, quiet]), NOW)
    expect(out).toContain('quiet-box')
    expect(out).not.toContain('studio')
  })

  it('forces a re-probe for the selected machine', async () => {
    const mutate = vi.fn(async () => ({ changed: false }))
    const client = fakeClient([studio, quiet])
    client.machines.reprobe = { mutate }
    const out = await runMachineCli(['reprobe', 'studio'], client, NOW)
    expect(mutate).toHaveBeenCalledWith({ id: studio.id })
    expect(out).toContain('Inventory checked for studio')
  })

  it('emits the server payload verbatim under --json', async () => {
    const out = await runMachineCli(['list', '--json'], fakeClient([studio]), NOW)
    expect(JSON.parse(out)).toEqual({
      command: 'machine list',
      ok: true,
      data: { machines: [studio], repos },
    })
  })

  it('rejects an unknown subcommand, an unknown option and a missing selector', async () => {
    const client = fakeClient([studio])
    await expect(runMachineCli(['reboot'], client, NOW)).rejects.toThrow(
      /unknown command 'reboot'/u,
    )
    await expect(runMachineCli(['list', '--all'], client, NOW)).rejects.toThrow(
      /unknown option '--all'/u,
    )
    await expect(runMachineCli(['show'], client, NOW)).rejects.toThrow(
      /usage: podium machine show/u,
    )
    await expect(runMachineCli(['reprobe'], client, NOW)).rejects.toThrow(
      /usage: podium machine reprobe/u,
    )
    await expect(runMachineCli(['list', 'extra'], client, NOW)).rejects.toThrow(
      /unexpected argument 'extra'/u,
    )
  })

  it('answers --help without reaching the server', async () => {
    const exploding: MachineClient = {
      machines: {
        listWithRepos: {
          query: async () => {
            throw new Error('must not be called')
          },
        },
        reprobe: { mutate: async () => ({ changed: false }) },
      },
    }
    expect(await runMachineCli(['--help'], exploding, NOW)).toBe(machineHelpText())
  })
})

it('reads harness versions and their first/last observations without treating unverified as an error', async () => {
  const harnesses = [
    {
      harness: 'codex',
      version: '0.154.0',
      firstSeen: '2026-09-16T10:00:00.000Z',
      lastSeen: '2026-09-16T11:00:00.000Z',
      verifiedThrough: '0.151.0',
      unverified: true,
    },
  ]
  const client = fakeClient([{ ...studio, harnessVersions: harnesses }])
  const text = await runMachineCli(['harnesses'], client)
  expect(text).toContain('codex 0.154.0 · unverified (verified through 0.151.0)')
  expect(text).toContain('first seen 2026-09-16T10:00:00.000Z')
  expect(text).toContain('last seen 2026-09-16T11:00:00.000Z')
  expect(JSON.parse(await runMachineCli(['harnesses', '--json'], client))).toMatchObject({
    ok: true,
    data: [{ machineId: studio.id, harnesses }],
  })
})

describe('machine adoption', () => {
  it('resolves the machine and leaves the default recipient to the authenticated server', async () => {
    const calls: unknown[] = []
    const client = fakeClient([{ id: 'stranded', name: 'stranded', unowned: true } as MachineWire])
    client.machines.adopt = {
      mutate: async (input) => {
        calls.push(input)
      },
    }
    await runMachineCli(['adopt', 'stranded'], client)
    await runMachineCli(['adopt', 'stranded', '--for', 'member'], client)
    expect(calls).toEqual([{ id: 'stranded' }, { id: 'stranded', newOwnerUserId: 'member' }])
    await expect(runMachineCli(['adopt', 'stranded', '--for'], client)).rejects.toThrow(/usage/)
  })
})

it('an operator adopts over authenticated HTTP without an agent relay', async () => {
  const requests: { url: string; cookie: string | undefined; body: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ url: req.url ?? '', cookie: req.headers.cookie, body })
    const data = req.url?.includes('listWithRepos')
      ? { machines: [{ ...quiet, unowned: true }], repos: [] }
      : req.url?.includes('sync.submit')
        ? {
            outcome: 'applied',
            result: [],
            receipt: { feedId: 'f', epoch: 'e', seq: 1 },
            replayed: false,
          }
        : []
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify([{ result: { data } }]))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const exitCode = process.exitCode
  vi.stubEnv('PODIUM_AGENT_RELAY', undefined)
  vi.stubEnv('PODIUM_NO_RELAY', '1')
  vi.stubEnv('PODIUM_HOST', '127.0.0.1')
  vi.stubEnv('PODIUM_PORT', String((server.address() as { port: number }).port))
  vi.stubEnv('PODIUM_SESSION_TOKEN', 'operator-token')
  try {
    await machineCliMain(['adopt', quiet.name, '--for', 'member'])
    expect(errors).not.toHaveBeenCalled()
    expect(requests).toHaveLength(2)
    // Every call carries the operator's credential as the shared-sign-in device cookie
    // (plain HTTP to loopback, so the unprefixed name), never the retired `podium_session`
    // cookie and never anonymously.
    expect(requests.map((request) => request.cookie)).toEqual([
      'podium.session_token=operator-token',
      'podium.session_token=operator-token',
    ])
    // On the sync write entry point (POD-6417): the envelope names the command.
    expect(requests[1]?.url).toContain('/trpc/sync.submit')
    expect(JSON.parse(requests[1]!.body)).toEqual({
      '0': expect.objectContaining({
        command: 'machines.adopt',
        version: 1,
        input: { id: quiet.id, newOwnerUserId: 'member' },
      }),
    })
    expect(output).toHaveBeenCalledWith(expect.stringContaining('Adopted'))
  } finally {
    vi.unstubAllEnvs()
    output.mockRestore()
    errors.mockRestore()
    process.exitCode = exitCode
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
})

describe('explicit machine supersession', () => {
  it('requires IDs and sends only the named identity pair', async () => {
    const old = { ...quiet, id: 'old-id', name: 'same laptop' } as MachineWire
    const fresh = { ...studio, id: 'new-id', name: 'same laptop' } as MachineWire
    const calls: unknown[] = []
    const client = fakeClient([old, fresh])
    client.machines.supersede = {
      mutate: async (input) => {
        calls.push(input)
      },
    }
    await expect(
      runMachineCli(['supersede', 'same laptop', '--by', 'new-id'], client),
    ).rejects.toThrow(/IDs/)
    await expect(runMachineCli(['supersede', 'old-id', '--by', 'old-id'], client)).rejects.toThrow(
      /different/,
    )
    await expect(runMachineCli(['supersede', 'old-id'], client)).rejects.toThrow(/usage/)
    const result = JSON.parse(
      await runMachineCli(['supersede', 'old-id', '--by', 'new-id', '--json'], client),
    )
    expect(calls).toEqual([{ id: 'old-id', replacementId: 'new-id' }])
    expect(result.data).toEqual({ machineId: 'old-id', supersededBy: 'new-id' })
  })
})

describe('machine installs verbs', () => {
  it('prints shared person-facing reasons and fixes instead of adapter notes', async () => {
    const machine: MachineWire = {
      id: asMachineId('setup-machine'),
      name: 'Build box',
      hostname: 'build-box.example.com',
      lastSeenAt: '2026-11-24T00:00:00Z',
      online: true,
      use: 'granted',
      inventory: {
        os: 'linux',
        arch: 'arm64',
        tools: [],
        agents: [
          {
            kind: 'grok',
            installed: false,
            login: { state: 'unknown' },
            management: {
              installable: false,
              reasonCode: 'platform-unsupported',
              reason: 'this harness has no folder variable; adapter implementation note',
              manualInstall: 'curl -fsSL https://x.ai/cli/install.sh | bash',
            },
          },
        ],
      },
    }
    const result = await runMachineCli(['installs', 'list', 'Build box'], fakeClient([machine], []))
    expect(result).toContain('Podium can’t install Grok on Linux arm64 yet.')
    expect(result).toContain('Run: curl -fsSL https://x.ai/cli/install.sh | bash')
    expect(result).not.toContain('folder variable')
    expect(result).not.toContain('implementation note')
  })

  it('lists an install whose updates belong to the vendor', async () => {
    const machine: MachineWire = {
      ...studio,
      inventory: {
        os: 'linux',
        arch: 'x64',
        tools: [],
        ...studio.inventory,
        agents: [
          {
            kind: 'cursor',
            installed: true,
            login: { state: 'out' },
            management: {
              installable: true,
              updateNotice:
                'Cursor updates itself. Podium installed it once and leaves updates to the vendor.',
            },
            install: {
              managed: {
                active: { path: '/state/cursor', version: '2026.11.19-f005e9d', release: 1 },
                paused: false,
                vendorUpdated: true,
              },
            },
          },
        ],
      },
    }
    const client = fakeClient([machine])
    const result = await runMachineCli(['installs', 'list', 'studio'], client)
    expect(result).toContain('installed by Podium · vendor updates')
    expect(result).toContain('Podium installed it once and leaves updates to the vendor.')
  })

  it('uses the public machine projection for operator installs commands', async () => {
    const client = fakeClient([studio])
    client.machines.list = { query: async () => [studio] }
    client.machines.listWithRepos = {
      query: async () => {
        throw new Error('relay-only proc')
      },
    }
    expect(await runMachineCli(['installs', 'list', 'studio'], client)).toContain('your install')
  })
  it('surfaces a failed machine command as a CLI failure, with the machine’s words', async () => {
    const { client } = commandClient([studio], {
      status: 'failed',
      error: { code: 'check-failed', message: 'The machine could not reach the vendor.' },
      result: { detail: 'vendor unavailable' },
    })
    await expect(
      runMachineCli(['installs', 'install', 'studio', 'codex', '--json'], client, NOW, () => {}),
    ).rejects.toThrow('vendor unavailable')
  })
  it('says it waits for an offline machine, then reports how the command ended', async () => {
    const { client } = commandClient([{ ...studio, online: false }], {
      status: 'succeeded',
      result: { outcome: 'installed', version: '1.2.3' },
      firstPending: true,
    })
    const notes: string[] = []
    expect(
      await runMachineCli(['installs', 'install', 'studio', 'codex'], client, NOW, (line) =>
        notes.push(line),
      ),
    ).toBe('codex: installed 1.2.3')
    expect(notes).toEqual(['waiting for studio'])
  })
  it('lists the reported state with and without JSON', async () => {
    const client = fakeClient([studio])
    expect(await runMachineCli(['installs', 'list', 'studio'], client)).toContain('your install')
    const result = JSON.parse(await runMachineCli(['installs', 'list', 'studio', '--json'], client))
    expect(result).toMatchObject({ ok: true, data: { machineId: studio.id } })
    expect(result.data.agents).toEqual(studio.inventory?.agents)
  })
  it.each([
    'install',
    'check',
    'back',
    'pause',
    'resume',
    'remove',
  ] as const)('%s creates one machine command per harness and waits for it', async (action) => {
    const { client, created } = commandClient([studio], {
      status: 'succeeded',
      result: { outcome: 'confirmed' },
    })
    expect(
      await runMachineCli(['installs', action, 'studio', 'codex'], client, NOW, () => {}),
    ).toContain('codex: confirmed')
    const result = JSON.parse(
      await runMachineCli(['installs', action, 'studio', 'codex', '--json'], client, NOW, () => {}),
    )
    expect(result).toMatchObject({ ok: true, data: { results: [{ harness: 'codex', ok: true }] } })
    expect(created).toHaveLength(2)
    expect(created[0]).toMatchObject({
      kind: `harness.${action}`,
      target: { kind: 'machine', id: studio.id },
      input: { harness: 'codex' },
    })
  })
})

/** A client whose `sync.submit` creates machine commands and whose `effects.wait` ends them. */
function commandClient(
  machines: MachineWire[],
  end: {
    status: string
    result?: unknown
    error?: { code: string; message: string }
    firstPending?: boolean
  },
) {
  const created: { id: string; kind: string; target: unknown; input: unknown }[] = []
  const reads = new Map<string, number>()
  const reply = (id: string) => {
    const read = (reads.get(id) ?? 0) + 1
    reads.set(id, read)
    const command = created.find((each) => each.id === id)
    const pending = end.firstPending === true && read === 1
    return {
      record: {
        id,
        kind: command?.kind ?? 'harness.install',
        target: command?.target,
        cancelRequested: false,
        createdAt: '2026-08-02T12:00:00.000Z',
        updatedAt: '2026-08-02T12:00:00.000Z',
        revision: read,
        ...(pending || end.result === undefined ? {} : { result: end.result }),
        effect: {
          status: pending ? 'pending' : end.status,
          ...(pending || !end.error ? {} : { error: end.error }),
        },
      },
      machineOnline: machines[0]?.online,
      machineName: machines[0]?.name,
    }
  }
  const client: MachineClient = {
    ...fakeClient(machines),
    sync: {
      submit: {
        mutate: async (input) => {
          created.push(input.input as (typeof created)[number])
          return {
            outcome: 'applied',
            result: null,
            receipt: { feedId: 'f', epoch: 'e', seq: 1 },
            replayed: false,
          }
        },
      },
    },
    effects: {
      wait: { query: async (input: unknown) => reply((input as { id: string }).id) },
      list: { query: async () => [] },
    },
  }
  return { client, created }
}

it.each(['changes', 'home-info'])('%s reads through askMachine', async (action) => {
  const query = vi.fn(async () => ({
    ok: true as const,
    answer: { ok: true, outcome: 'confirmed' },
  }))
  const mutate = vi.fn()
  const client = {
    ...fakeClient([studio]),
    machineQueries: { ask: { query } },
    sync: { submit: { mutate } },
  }
  expect(await runMachineCli(['installs', action, studio.id, 'codex'], client)).toContain(
    'codex: confirmed',
  )
  expect(query).toHaveBeenCalledWith(
    {
      machineId: studio.id,
      kind: action === 'changes' ? 'harness.changes' : 'harness.home-info',
      request: { harness: 'codex' },
    },
    undefined,
  )
  expect(mutate).not.toHaveBeenCalled()
})
