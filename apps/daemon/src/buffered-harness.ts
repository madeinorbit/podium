import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  agentLaunchTerms,
  type BoundCommand,
  buildResolvedInventory,
  harnessAdapterFor,
  harnessChildEnv,
  harnessCommand,
  harnessContext,
  harnessMcpConfigTransport,
  type ResolvedHarnessInventory,
} from '@podium/harness'
import { type BuiltinHarnessKind, DEFAULT_SESSION_POSTURE } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { stateDir } from '@podium/runtime/config'
import { buildHarnessExec } from './harness-exec.js'
import type { DaemonHarnessRuntime } from './harness-runtime.js'
import {
  nodePrepareLaunchPorts,
  type PrepareLaunchPorts,
  podiumGrantsFor,
  prepareLaunch,
  repoRootOf,
} from './session-posture.js'

const execFileAsync = promisify(execFile)

/**
 * BUFFERED HARNESS COMPATIBILITY (POD-4304, F09).
 *
 * The `harnessExecRequest` wire frame is REGISTERED (daemon `execHandlers`,
 * protocol `HarnessExecRequestMessage`, server `DaemonRpcService.harnessExec`
 * at S/modules/machines/rpc.ts:1239) but has no in-tree initiator: production
 * source search finds only the definition, no current caller. That absence is
 * NOT evidence for deletion — an older peer can still send the frame, and
 * dynamic callers were not measured. This module is the compatibility owner:
 * do not remove the handler without a contract replacement or an explicit
 * versioned retirement with no silent execution loss.
 *
 * CONTRACT BACKING. The implementation is bound to:
 * - `AgentManifest.exec` (harness package): argv/stdin/env construction per
 *   harness, including the malformed-codex refusal (no silent tool-less run)
 *   and the declared-unsupported throw (no harness substitution).
 * - `bindHarnessExec` + `DaemonHarnessRuntime.current()`: the executable path
 *   and command environment come from the generation-bound snapshot, never a
 *   re-resolved binary. A stale snapshot is refetched once (POD-4294: reject
 *   stale generation, never invent a turn).
 * - `RuntimeDriver.procedures.oneShot` (AR/driver.ts:184) is declared but has
 *   exactly one site and zero implementations — it is NOT claimed as the
 *   replacement. Name similarity is not proof, and its `TranscriptItem[]`
 *   shape is not the buffered `{ok, output}` old-peer shape preserved here.
 *
 * NARROW CONTEXT (POD-4301). The context is `Pick`-narrow (`homeDir` plus the
 * harness runtime snapshot service) so this path cannot reach runtime handles,
 * bridges, observers or archive state. The wire adapter in `control/exec.ts`
 * passes only those two fields.
 *
 * OLD-PEER RESPONSE SEMANTICS (preserved exactly):
 * - success: `{ok:true, output: stdout.trim()}` with a 240s default kill
 *   budget (`timeoutMs` override), 4MiB stdout cap, prompt on stdin (then EOF),
 *   MCP config via temp file (`path` transport) or inline `-c` overrides,
 *   child env = `harnessChildEnv` over the account context (command env,
 *   manifest env as wiring, HOME + instance env, inherited credentials and
 *   harness controls removed), temp file removed in `finally`.
 * - failure: `{ok:false, output: err.message}` for malformed MCP, unsupported
 *   or unknown harness, temp-write failure, timeout, output cap, missing
 *   executable and child non-zero exit. A temp-write failure refuses rather
 *   than running tool-less, mirroring the malformed-codex refusal.
 */

export const BUFFERED_HARNESS_DEFAULT_TIMEOUT_MS = 240_000
export const BUFFERED_HARNESS_MAX_BUFFER_BYTES = 4 * 1024 * 1024

/** Narrow compatibility context: snapshot service plus agent home. No runtime handles. */
export interface BufferedHarnessContext {
  homeDir: string | undefined
  harnessRuntime?: Pick<DaemonHarnessRuntime, 'current' | 'isCurrent'>
}

export type BufferedHarnessRequest = Extract<ControlMessage, { type: 'harnessExecRequest' }>

export interface BufferedHarnessResult {
  ok: boolean
  output: string
}

export interface BufferedHarnessChildOpts {
  timeout: number
  maxBuffer: number
  cwd?: string
  env: NodeJS.ProcessEnv
}

/** Process-boundary seam: execFile + stdin-close + stdout capture. Only a
 *  bound command: argv[0] is the turn's harness installation (POD-6536). */
export type BufferedHarnessRunChild = (
  command: BoundCommand,
  opts: BufferedHarnessChildOpts,
  stdin: string,
) => Promise<{ stdout: string }>

export interface BufferedHarnessIo {
  snapshot?: () => Promise<ResolvedHarnessInventory>
  runChild?: BufferedHarnessRunChild
  writeTemp?: (path: string, data: string) => void
  removeTemp?: (path: string) => void
  makeTempPath?: () => string
  /** Where the run's launch files are written and home edits applied (POD-6858). */
  prepareLaunchPorts?: PrepareLaunchPorts
  /** The state root whose `uploads` the run's grants name. */
  stateRoot?: string
  /** A fresh folder for the run's generated launch files; removed after. */
  makeRuntimeDir?: () => string
  /** The main checkout of a worktree `cwd` (POD-6858). */
  repoRootOf?: (workdir: string) => Promise<string | undefined>
}

async function defaultSnapshot(ctx: BufferedHarnessContext): Promise<ResolvedHarnessInventory> {
  const snapshot = ctx.harnessRuntime
    ? await ctx.harnessRuntime.current()
    : await buildResolvedInventory({ ...(ctx.homeDir ? { machineHome: ctx.homeDir } : {}) })
  // Stale-generation fence (POD-4294): the snapshot was current at fetch; a
  // concurrent refresh may have superseded it before the child spawns. Re-fetch
  // once rather than executing against a superseded executable set, and never
  // invent a turn when the runtime cannot name the current generation.
  if (ctx.harnessRuntime && !ctx.harnessRuntime.isCurrent(snapshot)) {
    return await ctx.harnessRuntime.current()
  }
  return snapshot
}

/** Process-boundary seam, exported for tests: proves stdin-EOF, timeout and cap
 *  against a real child without a harness binary on PATH. */
export function defaultRunChild(
  command: BoundCommand,
  opts: BufferedHarnessChildOpts,
  stdin: string,
): Promise<{ stdout: string }> {
  const pending = execFileAsync(command.cmd, command.args, {
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    env: opts.env,
  })
  // ALWAYS close stdin: stdin-appending CLIs (codex) block on EOF, and
  // claude's variadic --allowedTools would eat an argv prompt, so the prompt
  // rides stdin even when the manifest also places it positionally.
  pending.child.stdin?.end(stdin)
  return pending.then(({ stdout }) => ({ stdout }))
}

/**
 * Stage a run's MCP config: owner-only and created fresh (POD-7887). It holds the
 * server-wide token and the superagent's thread token, and it lives in the shared
 * temp folder, where the default mode would let any user on the machine read it.
 */
export function writeMcpConfigFile(path: string, data: string): void {
  writeFileSync(path, data, { mode: 0o600, flag: 'wx' })
}

export async function executeBufferedHarnessTurn(
  ctx: BufferedHarnessContext,
  msg: BufferedHarnessRequest,
  io?: BufferedHarnessIo,
): Promise<BufferedHarnessResult> {
  // THE RUN'S FOLDER IS REQUIRED (POD-6858). A run states its launch terms
  // against its working folder, and an agent's terms trust that folder (for
  // Claude, every folder below it too). Without a `cwd` the only folder at
  // hand is the daemon's own, which nobody chose: refuse before anything is
  // staged, edited or run.
  const workdir = msg.cwd
  if (!workdir) {
    return {
      ok: false,
      output: `harness run refused: the request names no working folder (cwd); a ${msg.agent} run states its terms against the folder it runs in`,
    }
  }
  const snapshotFor = io?.snapshot ?? (() => defaultSnapshot(ctx))
  const runChild = io?.runChild ?? defaultRunChild
  const writeTemp = io?.writeTemp ?? writeMcpConfigFile
  const removeTemp = io?.removeTemp ?? ((path: string) => rmSync(path, { force: true }))
  const makeTempPath = io?.makeTempPath ?? (() => join(tmpdir(), `podium-mcp-${randomUUID()}.json`))
  const makeRuntimeDir = io?.makeRuntimeDir ?? (() => join(tmpdir(), `podium-exec-${randomUUID()}`))
  // A buffered run has no session: its generated launch files live in a
  // folder of its own, removed with the MCP temp file below.
  const runtimeDir = makeRuntimeDir()

  // Claude's --mcp-config must be a file path: stage the JSON per run. Codex
  // takes inline `-c` overrides (translated in buildHarnessExec) — no file.
  let mcpConfigPath: string | undefined
  if (msg.mcpConfig && harnessMcpConfigTransport(msg.agent) === 'path') {
    mcpConfigPath = makeTempPath()
    try {
      writeTemp(mcpConfigPath, msg.mcpConfig)
    } catch (err) {
      // A temp write failure must refuse, not run tool-less: the caller asked
      // for orchestrator tools and silence would execute without them.
      return {
        ok: false,
        output: err instanceof Error ? err.message : String(err),
      }
    }
  }
  try {
    // buildHarnessExec THROWS on malformed codex MCP config (refusing a silent
    // tool-less run) and on declared-unsupported or unknown harnesses — both
    // must surface as a failed turn with the harness named, never a fallback.
    const snapshot = await snapshotFor()
    // The argv first: an unknown or exec-less harness refuses here, naming
    // itself, before any context is built for it.
    const exec = buildHarnessExec(msg.agent, {
      runtimeDir,
      prompt: msg.prompt,
      ...(msg.model ? { model: msg.model } : {}),
      ...(msg.effort ? { effort: msg.effort } : {}),
      ...(msg.systemPrompt ? { systemPrompt: msg.systemPrompt } : {}),
      ...(mcpConfigPath ? { mcpConfigPath } : {}),
      ...(msg.mcpConfig ? { mcpConfig: msg.mcpConfig } : {}),
    })
    const context = harnessContext(
      snapshot,
      msg.agent as BuiltinHarnessKind,
      ctx.homeDir ?? snapshot.commandEnvironment.machineHome,
    )
    // THE RUN'S TERMS (POD-6858): the harness's `turn` terms on the posture
    // the frame states, or the default for an older server that states none
    // (its Claude-worded `allowedTools` is not read: the posture section
    // owns the allow rules). A buffered run has no session, so its
    // grants name a request-scoped uploads folder, `uploads/exec-<requestId>`,
    // which holds nothing: never the parent folder and never a session's.
    const repoRoot = await (io?.repoRootOf ?? repoRootOf)(workdir)
    const manifest = harnessAdapterFor(msg.agent)
    if (!manifest) throw new Error(`no harness adapter for '${msg.agent}'`)
    const { stdin, ...command } = harnessCommand(
      context,
      exec,
      agentLaunchTerms(manifest, 'turn', {
        posture: msg.posture ?? DEFAULT_SESSION_POSTURE,
        grants: podiumGrantsFor(
          { stateRoot: io?.stateRoot ?? stateDir() },
          execUploadsKey(msg.requestId),
          {
            mcpServers: msg.mcpConfig
              ? { supported: true, value: { transport: 'inline', config: msg.mcpConfig } }
              : { supported: false, reason: 'the run mounts no MCP' },
          },
          context,
        ),
        workdir,
        ...(repoRoot !== undefined ? { repoRoot } : {}),
        runtimeDir,
        context,
      }),
    )
    // Logged until Task 11 puts it on the wire.
    await prepareLaunch(
      command,
      io?.prepareLaunchPorts ?? nodePrepareLaunchPorts({ launch: 'buffered-exec' }),
      { noSession: 'a buffered exec serves no session' },
    )
    // ONE RECIPE (POD-6535). The frame carries no session env, so nothing on
    // it was chosen: every credential the command env carries is inherited
    // and stripped (F10). codex's MCP bearer token rides the command's env
    // (POD-1021) as wiring, with whatever the terms added. `execFile` replaces
    // the child env outright, so this is all of it.
    const { env: childEnv } = harnessChildEnv(context, {
      ...(Object.keys(command.env).length > 0 ? { wiringEnv: command.env } : {}),
    })
    const { stdout } = await runChild(
      command,
      {
        timeout: msg.timeoutMs ?? BUFFERED_HARNESS_DEFAULT_TIMEOUT_MS,
        maxBuffer: BUFFERED_HARNESS_MAX_BUFFER_BYTES,
        cwd: workdir,
        env: childEnv,
      },
      stdin ?? '',
    )
    return { ok: true, output: stdout.trim() }
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) }
  } finally {
    if (mcpConfigPath) {
      try {
        removeTemp(mcpConfigPath)
      } catch {
        // best-effort temp cleanup
      }
    }
    try {
      rmSync(runtimeDir, { recursive: true, force: true })
    } catch {
      // best-effort temp cleanup
    }
  }
}

/**
 * The uploads key of one buffered run: `exec-<requestId>`. A request id that
 * is not a plain file name (a separator, a dot path) gets a fresh random key
 * instead, so the grant can never name the parent folder or another's.
 */
export function execUploadsKey(requestId: string): string {
  const plain = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(requestId)
  return `exec-${plain ? requestId : randomUUID()}`
}
