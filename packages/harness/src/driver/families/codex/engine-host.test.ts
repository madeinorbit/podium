/**
 * THE CODEX ENGINE HOST (moved from apps/daemon/src/runtime/codex-app-server.test.ts
 * in 1.5 with the code it pins).
 *
 * The family is handed its engine through injected supervision ports and never
 * spawns, journals or kills: the fakes below stand in for the supervisor's
 * durable process, and every harness-shaped value (argv stems, scope tokens,
 * strip lists) is read off the adapter's sections through the facts.
 */

import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { manifestFor } from '../../../registry.js'
import { isDriverRefusal } from '../../errors.js'
import {
  createMemoryBindingRecords,
  flattenEngineSpawn,
  type TestEngineSpawn,
} from '../../testing/binding-records.js'
import {
  testEngineTerms,
  testHarnessContext,
  testSessionTerms,
} from '../../testing/harness-context.js'
import type {
  EngineAttachment,
  EngineProcessOwner,
  EngineSupervisor,
  SessionEngineOwner,
} from '../engine-supervision.js'
import { EngineBindUnrecoverable } from '../engine-supervision.js'
import { codexEngineFacts } from './engine-facts.js'
import {
  type CodexEngineHostDeps,
  CodexEngineLeaseRefused,
  codexAppServerConfigArgs,
  codexScopeLabel,
  createCodexEngineHost,
  ensureCodexHome,
  evaluateCodexVersionProbe,
} from './engine-host.js'
import type { CodexJournalEntry } from './runtime.js'

const FACTS = codexEngineFacts(manifestFor('codex')!)
/** The session's pinned installation (POD-6546): argv[0] comes from here. */
const CONTEXT = testHarnessContext({ kind: 'codex', executable: '/opt/rig/bin/codex' })
// Tests read the manifest directly (they are not mechanisms); production code
// reads the same array through the handed facts above.
const STRIPPED_CODEX_CREDENTIALS = manifestFor('codex')!.inventory.foreignCredentialEnv

function engineHost(extra: Partial<CodexEngineHostDeps> = {}) {
  return createCodexEngineHost({
    facts: FACTS,
    stageAttachment: async () => {
      throw new Error('attachments are not under test')
    },
    resources: () => undefined,
    buildEnv: () => ({}),
    gracefulExitMs: 1,
    checkVersion: async () => ({ drivable: true as const }),
    dialSocket: () => Promise.reject(new Error('no listener in this test')),
    ...testEngineTerms(),
    harnessContextFor: async () => CONTEXT,
    ...extra,
  })
}

describe('env hygiene — the subscription-auth mechanism', () => {
  it('strips every credential that could outrank the stored ChatGPT login', () => {
    /**
     * CODEX PREFERS AN INHERITED KEY over `~/.codex/auth.json`. A daemon carries
     * whatever the operator's shell had, so without this a session would bill an
     * API account while the operator believed they were demonstrating
     * subscription auth — invisibly, and with a working session as the evidence.
     */
    // One array: the manifest's foreignCredentialEnv, read through the facts.
    // The live test reads the same array from the same place.
    expect(FACTS.stripEnv).toEqual(STRIPPED_CODEX_CREDENTIALS)
    expect(STRIPPED_CODEX_CREDENTIALS).toContain('OPENAI_API_KEY')
    expect(STRIPPED_CODEX_CREDENTIALS).toContain('CODEX_API_KEY')
    expect(STRIPPED_CODEX_CREDENTIALS).toContain('CODEX_ACCESS_TOKEN')
    expect(STRIPPED_CODEX_CREDENTIALS).toContain('OPENAI_ORGANIZATION')
    // Asserted BY NAME because the review found this list restated in
    // `live.test.ts` with this key missing — the one that would have been
    // dropped silently. There is now one array and both readers import it.
    expect(STRIPPED_CODEX_CREDENTIALS).toContain('OPENAI_ORG_ID')
    // `OPENAI_BASE_URL` is on the list for the same reason though it is not a
    // credential: it redirects the session to a different provider entirely,
    // which is the same silent substitution wearing a different name.
    expect(STRIPPED_CODEX_CREDENTIALS).toContain('OPENAI_BASE_URL')
  })

  it('produces the env the child actually gets, with those keys gone', () => {
    // The strip is a plain filter over the merged env; asserting it here rather
    // than reaching into `launch()` keeps the test from needing a real spawn,
    // and the filter is the whole mechanism.
    const merged: Record<string, string | undefined> = {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-should-not-survive',
      CODEX_ACCESS_TOKEN: 'tok-should-not-survive',
      PODIUM_SESSION: 'keep-me',
    }
    for (const key of FACTS.stripEnv) delete merged[key]
    expect(merged.OPENAI_API_KEY).toBeUndefined()
    expect(merged.CODEX_ACCESS_TOKEN).toBeUndefined()
    // …and nothing else is disturbed. A strip that took the whole env would
    // break PATH resolution and every managed credential the spawn frame set.
    expect(merged.PATH).toBe('/usr/bin')
    expect(merged.PODIUM_SESSION).toBe('keep-me')
  })
})

describe('the codex home (epic Task 15)', () => {
  it('a machine that never ran Codex gets its CODEX_HOME made, owner-only', () => {
    const root = mkdtempSync(join(tmpdir(), 'codex-home-'))
    try {
      const dir = join(root, 'home', '.codex')
      expect(existsSync(dir)).toBe(false)
      ensureCodexHome({ CODEX_HOME: dir })
      expect(statSync(dir).isDirectory()).toBe(true)
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      // An existing one is left as it is.
      ensureCodexHome({ CODEX_HOME: dir })
      expect(statSync(dir).isDirectory()).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('no CODEX_HOME in the environment: nothing is made', () => {
    const made: string[] = []
    ensureCodexHome({}, (path) => made.push(path))
    expect(made).toEqual([])
  })
})

describe('the spawn config', () => {
  it('leaves approval routing to the current app-server contract', () => {
    // Codex 0.149 refuses the retired `untrusted` value before opening its
    // listener. Its current default produces the server→client approval
    // requests this driver handles, so no approval policy is generated at all.
    const { args } = codexAppServerConfigArgs({})
    expect(args.join(' ')).not.toContain('approval_policy')
  })

  it("hands a session's instructions to Codex as developer instructions (POD-5814)", () => {
    expect(codexAppServerConfigArgs({}).args.join(' ')).not.toContain('developer_instructions')
    const { args } = codexAppServerConfigArgs({
      instructions: 'Run "podium issue prime".\nThen work.',
    })
    expect(args.slice(-2)).toEqual([
      '-c',
      'developer_instructions="Run \\"podium issue prime\\".\\nThen work."',
    ])
  })

  it('leaves the sandbox to the posture section, mounted or not', () => {
    // Moved to posture (POD-6858): `sandbox_mode="workspace-write"` and the
    // loopback override are the adapter's `engine` terms now, in every mode,
    // so the config args name neither, with or without an MCP mount.
    const bare = codexAppServerConfigArgs({}).args.join(' ')
    const mounted = codexAppServerConfigArgs({
      mcpServers: {
        transport: 'inline',
        config: JSON.stringify({
          mcpServers: { podium: { url: 'http://127.0.0.1:7777/mcp' } },
        }),
      },
    }).args.join(' ')
    for (const flat of [bare, mounted]) {
      expect(flat).not.toContain('sandbox_mode')
      expect(flat).not.toContain('network_access')
    }
  })

  it('mounts MCP servers through the manifest own verified mechanism', () => {
    const { args, env } = codexAppServerConfigArgs({
      mcpServers: {
        transport: 'inline',
        config: JSON.stringify({
          mcpServers: {
            podium: {
              url: 'http://127.0.0.1:7777/mcp',
              headers: { Authorization: 'Bearer secret-token' },
            },
          },
        }),
      },
    })
    const flat = args.join(' ')
    expect(flat).toContain('mcp_servers.podium.url="http://127.0.0.1:7777/mcp"')
    /**
     * THE BEARER RIDES AN ENV VAR, NOT A HEADER, and not argv. Smuggling it as a
     * plain `http_headers` entry makes codex treat the server as unauthenticated,
     * run OAuth discovery, find none, and kill the whole turn with
     * `Auth(AuthorizationRequired)` — the exact failure POD-1021 recorded. An env
     * var also keeps the token out of `/proc/<pid>/cmdline`.
     */
    expect(flat).toContain('bearer_token_env_var')
    expect(Object.values(env)).toContain('secret-token')
    expect(flat).not.toContain('secret-token')
    // The commands the agent runs do not inherit it (POD-7893).
    expect(args).toContainEqual(
      expect.stringMatching(/^shell_environment_policy\.exclude=.*"PODIUM_MCP_BEARER_\*"/),
    )
  })

  it('reads a path-transport config through the injected reader', () => {
    const { args } = codexAppServerConfigArgs({
      mcpServers: { transport: 'path', path: '/tmp/mcp.json' },
      readConfig: (path) =>
        path === '/tmp/mcp.json'
          ? JSON.stringify({ mcpServers: { podium: { url: 'http://127.0.0.1:1/mcp' } } })
          : undefined,
    })
    expect(args.join(' ')).toContain('mcp_servers.podium.url')
  })

  it('mounts nothing when the config cannot be read, rather than half of one', () => {
    // A tool-less session is a visible outcome; a session that thinks it mounted
    // tools and did not is a turn that fails deep inside the model's reasoning.
    const { args } = codexAppServerConfigArgs({
      mcpServers: { transport: 'path', path: '/tmp/missing.json' },
      readConfig: () => undefined,
    })
    expect(args.join(' ')).not.toContain('mcp_servers')
    expect(args.join(' ')).not.toContain('network_access')
  })
})

describe('the version gate', () => {
  it('admits the version the fixtures were recorded from', async () => {
    expect(evaluateCodexVersionProbe('codex-cli 0.147.0', true)).toEqual({
      drivable: true,
    })
  })

  it('admits codex 0.151 after its generated protocol and live driver were re-proved', async () => {
    expect(evaluateCodexVersionProbe('codex-cli 0.151.0', true)).toEqual({
      drivable: true,
    })
  })

  it('REFUSES an out-of-range codex with a machine-readable diagnostic', async () => {
    /**
     * The acceptance item, and the reason the gate is worth its cost: a driver
     * whose approval method name is wrong does not error — it never receives an
     * approval, and the session hangs on its first tool call with nothing
     * anywhere saying why.
     */
    const verdict = evaluateCodexVersionProbe('codex-cli 0.130.0', true)
    expect(verdict.drivable).toBe(false)
    if (verdict.drivable) return
    expect(verdict.reason).toBe('unsupported')
    expect(verdict.diagnostic.code).toBe('codex-version-too-old')
    expect(verdict.diagnostic.observedVersion).toBe('codex-cli 0.130.0')
  })

  it.each([
    'codex-cli 0.154.0',
    'codex-cli 1.0.0',
    'some unrelated banner',
  ])('admits %s with an informational diagnostic', async (output) => {
    const verdict = evaluateCodexVersionProbe(output, true)
    expect(verdict.drivable).toBe(true)
    expect(verdict.diagnostic?.body).toContain('session runs normally with the full driver')
  })

  it('admits failed probes and retains a retryable notice', async () => {
    const verdict = evaluateCodexVersionProbe('codex: command not found', false)
    expect(verdict).toMatchObject({ drivable: true, reason: 'unprobeable' })
    expect(verdict.diagnostic?.body).toContain('probe may have timed out')
  })
})

describe('the scope label', () => {
  it('names the SESSION, so it survives the engine being replaced', () => {
    /**
     * `adopt()` for this family rebinds the surviving engine when one answers
     * and only starts a fresh child (plus `thread/resume`) when nothing did,
     * and the corpus requires `binding.process.key` to be unchanged across
     * either path. A pid-derived key would break both that property and the
     * exact-identity check the journal comparison performs.
     */
    const a = codexScopeLabel(FACTS, 'sess-1' as never)
    expect(a).toBe(codexScopeLabel(FACTS, 'sess-1' as never))
    expect(a).not.toBe(codexScopeLabel(FACTS, 'sess-2' as never))
  })
})

describe('headless engine lifecycle (POD-4433)', () => {
  const SESSION = asSessionId('33333333-3333-4333-8333-333333333333')

  /** A supervision attachment the test drives by hand. */
  function fakeEngineSession(input: { childPid?: number; lease?: boolean } = {}): {
    session: EngineAttachment
    exits: Array<(code: number, signal: number) => void>
  } {
    const exits: Array<(code: number, signal: number) => void> = []
    const session: EngineAttachment = {
      ready: Promise.resolve({
        lease: input.lease ?? true,
        childPid: input.childPid ?? 4242,
      }),
      connection: {
        onData: () => () => {},
        onExit: (cb: (code: number, signal: number) => void) => {
          exits.push(cb)
          return () => {}
        },
        signal: () => {},
      },
      dispose: () => {},
    }
    return { session, exits }
  }

  /**
   * Both ports the family consumes, built from one set of hooks: the
   * session-owned process verbs (`engines`) carry the behavior under test,
   * while the scope port (`supervision`) answers nothing on this platform.
   * Spread at the call site: `...fakePorts({ startEngine: ... })`.
   */
  function fakePorts(hooks: {
    startEngine?: (opts: {
      label: string
      cmd: string
      args: string[]
      cwd: string
      env: Record<string, string>
      stripEnv: readonly string[]
    }) => Promise<EngineAttachment>
    reattachEngine?: (opts: { label: string; fromSeq: 'tail' }) => Promise<EngineAttachment>
    engineAlive?: (label: string) => Promise<boolean>
    destroyed?: (label: string) => void
    /** The session layer's socket root the fake mints listener addresses under. */
    socketRoot?: string
    /** What the session layer recorded for the session (address included). */
    recorded?: Array<
      Parameters<SessionEngineOwner<CodexJournalEntry>['bound']>[0] & { address?: string }
    >
    /** Every fact set the family reported as bound. */
    reported?: CodexJournalEntry[]
  }): {
    supervision: Pick<EngineSupervisor, 'scopeUnitFor'>
    engines: SessionEngineOwner<CodexJournalEntry>
  } {
    const records = createMemoryBindingRecords<CodexJournalEntry>(hooks.recorded ?? [])
    const addresses = new Map<string, string>()
    return {
      supervision: { scopeUnitFor: () => undefined },
      engines: {
        ...records,
        bound: (facts) => {
          hooks.reported?.push(facts)
          records.bound(facts)
        },
        startEngine: async (req) => {
          if (!hooks.startEngine) throw new Error('unexpected startEngine')
          // Stand-in for the session layer: mint the address, tell the engine.
          const address = req.listen
            ? `unix://${join(hooks.socketRoot ?? tmpdir(), `${addresses.size}-engine.sock`)}`
            : undefined
          if (address) addresses.set(req.label, address)
          const { listen: _listen, sessionId: _sessionId, ...spawn } = flattenEngineSpawn(req)
          const attachment = await hooks.startEngine({
            ...spawn,
            args: [...spawn.args, ...(req.listen && address ? req.listen.argv(address) : [])],
          })
          return { attachment, ...(address ? { address } : {}) }
        },
        reattachEngine: async (input) => {
          if (!hooks.reattachEngine) throw new Error('no engine host answers')
          const attachment = await hooks.reattachEngine({ label: input.label, fromSeq: 'tail' })
          const address =
            input.sessionId !== undefined ? records.recorded(input.sessionId)?.address : undefined
          return { attachment, ...(address ? { address } : {}) }
        },
        engineAlive: hooks.engineAlive ?? (async () => false),
        destroyEngine: async (label: string) => {
          hooks.destroyed?.(label)
        },
      },
    }
  }

  const socketFile = (address: string): string => address.slice('unix://'.length)

  /** Raw WS acceptor: answers the upgrade and records post-handshake bytes. */
  function listen(path: string): { frames: Buffer[]; close(): void } {
    const frames: Buffer[] = []
    const server = createServer((socket) => {
      let pending = ''
      let upgraded = false
      socket.on('data', (chunk: Buffer) => {
        if (upgraded) {
          frames.push(chunk)
          return
        }
        pending += chunk.toString('latin1')
        const end = pending.indexOf('\r\n\r\n')
        if (end < 0) return
        upgraded = true
        const key =
          /sec-websocket-key:[ \t]*([^\r\n]+)/i.exec(pending.slice(0, end))?.[1]?.trim() ?? ''
        const accept = createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64')
        socket.write(
          [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${accept}`,
            '',
            '',
          ].join('\r\n'),
        )
      })
      socket.on('error', () => undefined)
    })
    server.listen(path)
    return { frames, close: () => server.close() }
  }

  /** Short socket root so engine sockets fit sun_path. */
  let runtimeRoot = ''
  beforeEach(() => {
    runtimeRoot = mkdtempSync(join(tmpdir(), 'pod-4470-cx-'))
  })
  afterEach(() => {
    rmSync(runtimeRoot, { recursive: true, force: true })
  })

  const journalledEntry = (address: string | undefined) => ({
    sessionId: SESSION,
    threadId: 'thr-journalled' as never,
    workdir: '/tmp',
    ...(address ? { address } : {}),
    process: { key: codexScopeLabel(FACTS, SESSION), pid: 4242 },
    seq: 7,
    turnEpoch: 2,
    bindingVersion: 1,
  })
  const binding = {
    sessionId: SESSION,
    driver: 'codex-app-server',
    family: 'server',
    harness: 'codex',
    workdir: '/tmp',
    resume: null,
    process: { key: codexScopeLabel(FACTS, SESSION) },
    bindingVersion: 1,
  } as never

  it('spawns the engine headless and connects the listener it was given', async () => {
    const launched: TestEngineSpawn[] = []
    let listener: { frames: Buffer[]; close(): void } | undefined
    const { session } = fakeEngineSession()
    const host = engineHost({
      checkVersion: async () => evaluateCodexVersionProbe('0.147.0', true),
      dialSocket: async (address) => {
        // The engine the launch describes listens where it was told: serve
        // that address so the connect below completes against a real upgrade.
        const path = socketFile(address)
        listener = listen(path)
        const { default: WebSocket } = await import('ws')
        return new WebSocket(`ws+unix://${path}:/rpc`, {
          maxPayload: 128 << 20,
          perMessageDeflate: false,
        }) as never
      },
      ...fakePorts({
        socketRoot: runtimeRoot,
        startEngine: async (opts) => {
          launched.push(opts)
          return session
        },
      }),
    })
    try {
      const endpoint = await host.launch({
        sessionId: SESSION,
        workdir: '/tmp',
        ...testSessionTerms(),
        harnessContext: CONTEXT,
      })
      expect(launched).toHaveLength(1)
      expect(launched[0]).toMatchObject({
        label: codexScopeLabel(FACTS, SESSION),
        cmd: CONTEXT.installation.executable,
        cwd: '/tmp',
      })
      expect(launched[0]?.args?.slice(0, 2)).toEqual(['app-server', '-c'])
      expect(launched[0]?.args).toContain('--listen')
      expect(launched[0]?.stripEnv).toEqual(expect.arrayContaining([...FACTS.stripEnv]))
      expect(endpoint.clientAddress.startsWith('unix://')).toBe(true)
      expect(endpoint.process.key).toBe(codexScopeLabel(FACTS, SESSION))
      endpoint.transport.write('{"id":1}\n')
      await vi.waitFor(() => expect(listener?.frames.length).toBeGreaterThan(0))
    } finally {
      listener?.close()
    }
  })

  /**
   * HOOK REVIEW IS THE ENGINE'S (POD-7028). Measured on 0.169.0: a `resume
   * --remote` client draws "Hooks need review" for Podium's hooks.json unless
   * the ENGINE it joins was started with the per-launch trust; the client's own
   * `-c` is ignored. The trust makes Podium's handlers live in the engine, so
   * the hook env must not reach it: JSON-RPC stays its only state channel.
   */
  it("passes per-launch trust for Podium's hooks and keeps the hook env out of the engine", async () => {
    const home = mkdtempSync(join(runtimeRoot, 'home-'))
    mkdirSync(join(home, '.codex'))
    copyFileSync(
      join(
        import.meta.dirname,
        '../../../adapters/codex/fixtures/hook-trust-0.169.0/trust.hooks.json',
      ),
      join(home, '.codex', 'hooks.json'),
    )
    const launchWith = async (version: string) => {
      const launched: TestEngineSpawn[] = []
      let listener: { frames: Buffer[]; close(): void } | undefined
      const { session } = fakeEngineSession()
      const host = engineHost({
        checkVersion: async () => evaluateCodexVersionProbe('0.147.0', true),
        buildEnv: () => ({
          PODIUM_SESSION_ID: SESSION,
          PODIUM_CODEX_HOOK_URL: 'http://127.0.0.1:1/hooks',
          PODIUM_CODEX_HOOK_SOCKET: '/run/podium/hooks.sock',
        }),
        dialSocket: async (address) => {
          listener = listen(socketFile(address))
          const { default: WebSocket } = await import('ws')
          return new WebSocket(`ws+unix://${socketFile(address)}:/rpc`, {
            perMessageDeflate: false,
          }) as never
        },
        ...fakePorts({
          socketRoot: runtimeRoot,
          startEngine: async (opts) => {
            launched.push(opts)
            return session
          },
        }),
      })
      try {
        await host.launch({
          sessionId: SESSION,
          workdir: '/tmp',
          ...testSessionTerms(),
          harnessContext: testHarnessContext({ kind: 'codex', home, version }),
        })
      } finally {
        listener?.close()
      }
      return launched[0] as TestEngineSpawn
    }

    const trusted = await launchWith('0.169.0')
    const hooksState = trusted.args.filter((arg) => arg.startsWith('hooks.state='))
    expect(hooksState).toHaveLength(1)
    expect(trusted.args[trusted.args.indexOf(hooksState[0] as string) - 1]).toBe('-c')
    expect(hooksState[0]).toContain(`"${join(home, '.codex', 'hooks.json')}:stop:0:0"`)
    expect(hooksState[0]).toContain(
      'sha256:bde712998083bff83f7e1eeb73800c4c83e5fe5a561c25ecf8727696f29dd515',
    )
    expect(trusted.args.indexOf(hooksState[0] as string)).toBeLessThan(
      trusted.args.indexOf('--listen'),
    )
    expect(trusted.env).toEqual({ PODIUM_SESSION_ID: SESSION })
    expect(trusted.stripEnv).toEqual(
      expect.arrayContaining(['PODIUM_CODEX_HOOK_URL', 'PODIUM_CODEX_HOOK_SOCKET']),
    )

    // Below the measured minimum the engine gets nothing; the client may ask.
    const old = await launchWith('0.146.9')
    expect(old.args.join(' ')).not.toContain('hooks.state')
    expect(old.env).toEqual({ PODIUM_SESSION_ID: SESSION })
  })

  it('adopt rebinds the surviving engine at its journalled address: no spawn', async () => {
    const dir = mkdtempSync(join(runtimeRoot, 'sock-'))
    const socketPath = join(dir, 'engine.sock')
    const socketListener = listen(socketPath)
    const clientAddress = `unix://${socketPath}`
    const spawned: TestEngineSpawn[] = []
    const { session, exits } = fakeEngineSession({ childPid: 7777 })
    const host = engineHost({
      dialSocket: async (address) => {
        const { default: WebSocket } = await import('ws')
        return new WebSocket(`ws+unix://${socketFile(address)}:/rpc`, {
          maxPayload: 128 << 20,
          perMessageDeflate: false,
        }) as never
      },
      ...fakePorts({
        startEngine: async (opts) => {
          spawned.push(opts)
          throw new Error('a live engine must be rebound, never re-spawned')
        },
        reattachEngine: async () => session,
        engineAlive: async () => true,
        recorded: [journalledEntry(clientAddress)],
      }),
    })
    try {
      const endpoint = await host.adopt?.(binding)
      expect(endpoint?.clientAddress).toBe(clientAddress)
      expect(endpoint?.process.key).toBe(codexScopeLabel(FACTS, SESSION))
      expect(endpoint?.process.pid).toBe(7777)
      expect(spawned).toHaveLength(0)
      endpoint?.transport.write('{"id":2}\n')
      await vi.waitFor(() => expect(socketListener.frames.length).toBeGreaterThan(0))
      // And the host EXITED frame is the status channel, not the dead pipe.
      expect(endpoint?.engineExit?.()).toBeUndefined()
      for (const fire of exits) fire(0, 0)
      expect(endpoint?.engineExit?.()).toEqual({ code: 0, signal: 0 })
    } finally {
      socketListener.close()
    }
  })

  it('adopt returns undefined when no host holds the label', async () => {
    const host = engineHost({
      ...fakePorts({
        engineAlive: async () => false,
        recorded: [journalledEntry('unix:///tmp/nowhere.sock')],
      }),
    })
    await expect(host.adopt?.(binding)).resolves.toBeUndefined()
  })

  it('adopt returns undefined when the journalled address is silent', async () => {
    // A silent address costs the whole connect deadline (20s, bounded by
    // construction) before adopt gives up and lets the driver resume fresh.
    const { session } = fakeEngineSession()
    const host = engineHost({
      dialSocket: async (address) => {
        const { default: WebSocket } = await import('ws')
        return new WebSocket(`ws+unix://${socketFile(address)}:/rpc`, {
          maxPayload: 128 << 20,
          perMessageDeflate: false,
        }) as never
      },
      ...fakePorts({
        reattachEngine: async () => session,
        engineAlive: async () => true,
        recorded: [journalledEntry('unix:///tmp/nowhere.sock')],
      }),
    })
    await expect(host.adopt?.(binding)).resolves.toBeUndefined()
  }, 30_000)

  it('adopt refuses loudly when the writer lease is held elsewhere', async () => {
    const { session } = fakeEngineSession({ lease: false })
    const host = engineHost({
      ...fakePorts({
        reattachEngine: async () => session,
        engineAlive: async () => true,
        recorded: [journalledEntry('unix:///tmp/nowhere.sock')],
      }),
    })
    await expect(host.adopt?.(binding)).rejects.toBeInstanceOf(CodexEngineLeaseRefused)
  })

  it('adopt returns undefined for entries predating the journalled address', async () => {
    const host = engineHost({
      ...fakePorts({
        engineAlive: async () => {
          throw new Error('liveness must not be consulted without an address')
        },
        recorded: [journalledEntry(undefined)],
      }),
    })
    await expect(host.adopt?.(binding)).resolves.toBeUndefined()
  })

  describe('§4.8 failure ownership — bind failure keeps the engine', () => {
    const SESSION48 = asSessionId('33333333-3333-4333-8333-333333334448')

    it('engine up but listener silent: launch rejects typed, kills nothing, journals nothing', async () => {
      // §4.8 step 4: an unbuildable driver is a spawnError with the process
      // kept for an operator decision — never silently orphaned, never quietly
      // reaped. The address rides the error so the lifecycle owner can adopt
      // from it; the journal stays untouched because nothing adoptable exists.
      const root = mkdtempSync(join(tmpdir(), 'pod-4470-cx-48-'))
      try {
        const killed: string[] = []
        const written: CodexJournalEntry[] = []
        const { session } = fakeEngineSession()
        const host = engineHost({
          checkVersion: async () => ({ drivable: true as const }),
          dialSocket: () => Promise.reject(new Error('listener silent')),
          ...fakePorts({
            socketRoot: root,
            startEngine: async () => session,
            destroyed: (label) => void killed.push(label),
            reported: written,
          }),
        })
        const error = await host
          .launch({
            sessionId: SESSION48,
            workdir: '/tmp',
            ...testSessionTerms(),
            harnessContext: CONTEXT,
          })
          .then(
            () => null,
            (err: unknown) => err,
          )
        expect(error).toBeInstanceOf(EngineBindUnrecoverable)
        expect((error as EngineBindUnrecoverable).during).toBe('launch')
        expect((error as EngineBindUnrecoverable).address).toContain('unix://')
        // Kept: no SIGTERM, no SIGKILL, no scope sweep, no journal write.
        expect(killed).toEqual([])
        expect(written).toEqual([])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }, 60_000)
  })
})

describe('readHistory — the Store read over the rollout file', () => {
  const THREAD = 'thr-history-probe'
  const SESSION = asSessionId('44444444-4444-4434-8444-444444444444')

  /** One user turn and its assistant reply, in the real rollout record format. */
  const writeRollout = (path: string): void => {
    const lines = [
      {
        timestamp: '2026-09-28T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: THREAD, cwd: '/tmp/codex-history-probe' },
      },
      {
        timestamp: '2026-09-28T10:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', id: 'u1', message: 'hello from disk' },
      },
      {
        timestamp: '2026-09-28T10:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'msg1',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'reply from disk' }],
          phase: 'final_answer',
        },
      },
    ]
    writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
  }

  const sessionFor = (home: string, rollout: string) => ({
    sessionId: SESSION,
    agentKind: 'codex' as const,
    cwd: '/tmp/codex-history-probe',
    resume: { kind: 'codex-thread' as const, value: THREAD },
    pathHint: rollout,
  })

  it('reads the rollout user turn and assistant reply through the pathHint', async () => {
    // THE PRODUCTION READER, against a real file: the driver's history
    // delegates here, so this is the half the conformance suite cannot see
    // (that suite supplies its own readHistory over the fake's map).
    const home = mkdtempSync(join(tmpdir(), 'pod-4780-cx-hist-'))
    try {
      const rollout = join(home, 'rollout-test.jsonl')
      writeRollout(rollout)
      const host = engineHost({ homeDir: home })
      const page = await host.readHistory(sessionFor(home, rollout), { limit: 50 })
      expect(page.items.map((item) => [item.role, item.text])).toEqual([
        ['user', 'hello from disk'],
        ['assistant', 'reply from disk'],
      ])
      expect(page.hasMore).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("pages older items through the returned cursor ('before' limit 1, then head)", async () => {
    const home = mkdtempSync(join(tmpdir(), 'pod-4780-cx-page-'))
    try {
      const rollout = join(home, 'rollout-test.jsonl')
      writeRollout(rollout)
      const host = engineHost({ homeDir: home })
      const newest = await host.readHistory(sessionFor(home, rollout), { limit: 1 })
      expect(newest.items.map((item) => item.text)).toEqual(['reply from disk'])
      expect(newest.hasMore).toBe(true)
      expect(newest.head).toBeDefined()
      const earlier = await host.readHistory(sessionFor(home, rollout), {
        from: newest.head,
        limit: 10,
      })
      expect(earlier.items.map((item) => item.text)).toEqual(['hello from disk'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('a thread with no rollout file yet reads as an empty page, not an error', async () => {
    // Codex creates the rollout at the first turn. History before that is
    // empty — the slice layer returns empty for a missing chain or file, so
    // no existence check is needed here beyond what the Store already does.
    const home = mkdtempSync(join(tmpdir(), 'pod-4780-cx-empty-'))
    try {
      const host = engineHost({ homeDir: home })
      const page = await host.readHistory(sessionFor(home, join(home, 'not-yet-written.jsonl')), {
        limit: 50,
      })
      expect(page).toEqual({ items: [], hasMore: false })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('refuses a foreign history cursor instead of reading another session', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pod-4780-cx-cursor-'))
    try {
      const rollout = join(home, 'rollout-test.jsonl')
      writeRollout(rollout)
      const host = engineHost({ homeDir: home })
      const session = sessionFor(home, rollout)
      await expect(
        host.readHistory(session, {
          from: { segmentId: 'history:someone-else:thr-other', pathHint: 'x', components: {} },
          limit: 10,
        }),
      ).rejects.toSatisfy(
        (err: unknown) => isDriverRefusal(err) && err.refusal.reason === 'invalid_value',
      )
      // Same segment but no anchor is equally foreign: cursors are opaque.
      const own = await host.readHistory(session, { limit: 50 })
      expect(own.head).toBeDefined()
      await expect(
        host.readHistory(session, {
          from: { segmentId: own.head!.segmentId, components: {} },
          limit: 10,
        }),
      ).rejects.toSatisfy(
        (err: unknown) => isDriverRefusal(err) && err.refusal.reason === 'invalid_value',
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
