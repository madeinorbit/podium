// packages/harness/src/driver/families/headless/invocation.ts
//
// WHAT ONE HEADLESS TURN RUNS (POD-4614).
//
// One place turns a turn spec into the harness invocation: the argv, what the
// child reads on stdin, the per-invocation env the adapter binds (codex's MCP
// bearer, POD-1021), and the conversation id the turn is pinned to when the
// harness does not mint its own. Merged from the two daemon paths it replaces
// (apps/daemon/src/headless-drivers.ts for the in-process children,
// apps/daemon/src/durable-headless.ts for the abduco runner): there is one
// path now, so there is one shape.
//
// Pure: nothing here spawns, stages a file or reads the environment.

import { randomUUID } from 'node:crypto'
import type { HarnessAgent } from '@podium/model'
import { type BoundCommand, harnessCommand } from '../../../bound-command.js'
import { harnessInstallation, installationAtPath } from '../../../harness-context.js'
import type { HarnessInstallation } from '../../../harness-context-types.js'
import type { ResolvedHarnessInventory } from '../../../inventory/build-inventory.js'
import { agentLaunchTerms, type LaunchPosture } from '../../../launch-terms.js'
import { declaredValue, type HarnessHeadless, type HeadlessExecOptions } from '../../../manifest.js'
import { noAgentTerms } from '../../../posture.js'
import { cursorCreateChatInvocation, harnessAdapterFor } from '../../../registry.js'
import { buildClaudeDurableTurn } from '../claude-sdk/exec.js'
import {
  asksBypassPermissions,
  buildClaudeStreamInvocation,
  claudeStreamEnvOverlay,
  mcpConfigInline,
} from '../claude-sdk/protocol.js'
import { buildCodexExecTurn } from '../codex/exec-turn.js'
import type { HeadlessTurnSpec } from './types.js'

/** The adapter's declared headless section, or a loud refusal. */
export function headlessFor(agent: HarnessAgent): HarnessHeadless {
  const manifest = harnessAdapterFor(agent)
  if (!manifest) throw new Error(`agent kind ${String(agent)} has no harness manifest`)
  const headless = declaredValue(manifest.headless)
  if (!headless)
    throw new Error(
      `harness ${manifest.kind} declares headless unsupported: ${
        manifest.headless.supported ? '' : manifest.headless.reason
      }`,
    )
  return headless
}

/** Pure argv builder for the resume-exec drivers (grok/opencode/cursor/pi)
 *  so the exact invocation shape is unit-testable. `sessionId` is the pinned
 *  harness session id (pre-minted for grok/cursor/pi; absent on an opencode
 *  first turn, where the id is captured from the JSON event stream). Pure
 *  dispatch into the harness adapter registry (#158): each adapter's
 *  `headless.buildExec` owns its CLI's invocation shape. The turn runs on the
 *  adapter's `turn` terms, or no-agent terms when tool-less. */
export function buildHeadlessExec(
  agent: HarnessAgent,
  opts: HeadlessExecOptions,
  installation: HarnessInstallation,
  posture: LaunchPosture,
): BoundCommand<{ args: string[]; env?: Record<string, string>; stdin?: string }> {
  const manifest = harnessAdapterFor(agent)
  const headless = manifest && declaredValue(manifest.headless)
  const buildExec = headless && declaredValue(headless.buildExec)
  if (!manifest || !buildExec) {
    throw new Error(`agent kind ${String(agent)} has no headless exec builder`)
  }
  return harnessCommand(
    { installation },
    buildExec({ ...opts, runtimeDir: posture.runtimeDir }),
    agentLaunchTerms(manifest, 'turn', posture, opts.toolPolicy),
  )
}

/**
 * The installation a headless turn runs: the one its session pinned
 * (`executablePath`, sticky across turns) or else the snapshot's. Never a
 * basename on the daemon's PATH.
 */
export function headlessInstallation(
  spec: Pick<HeadlessTurnSpec, 'agent' | 'executablePath' | 'harnessContext'>,
  snapshot: ResolvedHarnessInventory,
): HarnessInstallation {
  const selected =
    spec.executablePath ??
    (spec.harnessContext?.installation.kind === spec.agent
      ? spec.harnessContext.installation.executable
      : undefined)
  if (selected !== undefined) {
    const installation = installationAtPath(snapshot, spec.agent, selected)
    const managed = snapshot.managed?.get(spec.agent)
    const external = snapshot.executables.get(spec.agent)
    const matching =
      managed?.path === selected ? managed : external?.path === selected ? external : undefined
    return Object.freeze({
      ...installation,
      // Only this dispatch's exact executable observation certifies a writer.
      // Preserve managed provenance without borrowing a default-path version.
      version: matching?.version ?? '',
    })
  }
  return harnessInstallation(snapshot, spec.agent)
}

/**
 * How the turn's stdin is wired. `none`: EOF at once. `bytes`: the payload,
 * then EOF (pi and `claude -p` read the prompt there). `live`: the host's
 * write channel stays open for the whole turn (the stream-json claude turn
 * answers permission asks over it).
 */
export type HeadlessStdin = { kind: 'none' } | { kind: 'bytes'; data: string } | { kind: 'live' }

export interface HeadlessInvocation {
  /** argv[0] is the turn's installation (see {@link headlessInstallation}). */
  command: BoundCommand
  stdin: HeadlessStdin
  /** Adapter-bound env for THIS invocation (codex MCP bearer, POD-1021);
   *  merged under the instance-owned keys by the supervisor's composition. */
  execEnv?: Record<string, string>
  /** Env the child needs beyond composition (claude's IS_SANDBOX as root). */
  envOverlay?: Record<string, string>
  /** UNBRANDED BY DECISION: a provider/harness-native session id. The
   *  conversation this turn is pinned to, when known before it runs. */
  pinnedSessionId?: string
}

/** Whether the turn needs a conversation id allocated by a separate command
 *  before it can run (cursor's `create-chat`). */
export function needsAllocation(spec: HeadlessTurnSpec): boolean {
  const headless = headlessFor(spec.agent)
  return headless.resumeIdAllocation === 'create-chat' && !spec.resumeValue && !spec.sessionUuid
}

/** The allocation command (`create-chat`), run to completion before the turn.
 *  It only allocates a conversation id, so it runs on no-agent terms. */
export function allocationInvocation(
  spec: Pick<HeadlessTurnSpec, 'agent' | 'executablePath' | 'harnessContext'>,
  snapshot: ResolvedHarnessInventory,
): HeadlessInvocation {
  const installation = headlessInstallation(spec, snapshot)
  return {
    command: harnessCommand(
      { installation },
      cursorCreateChatInvocation(),
      noAgentTerms('allocates a chat id: runs no agent'),
    ),
    stdin: { kind: 'none' },
  }
}

/**
 * Fail closed on a no-tools turn a harness cannot enforce, BEFORE anything
 * runs: a turn that was promised no tools must never start with them.
 */
export function assertHeadlessToolPolicy(spec: HeadlessTurnSpec): void {
  const headless = headlessFor(spec.agent)
  if (spec.toolPolicy === 'none' && headless.noTools !== 'enforced') {
    throw new Error(`harness ${spec.agent} cannot enforce a no-tools headless turn`)
  }
}

/**
 * The invocation for one turn. `allocated` is the conversation id a prior
 * allocation step produced (cursor). A structured turn is the stream-json
 * claude surface — the only one with a permission channel; every other turn
 * is a bounded, non-interactive CLI run whose whole output is its result.
 */
export function composeHeadlessInvocation(
  spec: HeadlessTurnSpec,
  snapshot: ResolvedHarnessInventory,
  opts: { allocated?: string; isRoot: boolean },
): HeadlessInvocation {
  assertHeadlessToolPolicy(spec)
  const headless = headlessFor(spec.agent)
  if (headless.driver === 'claude-sdk') {
    const installation = { installation: headlessInstallation(spec, snapshot) }
    const manifest = harnessAdapterFor(spec.agent)
    if (!manifest) throw new Error(`no harness adapter for '${spec.agent}'`)
    const terms = { manifest, posture: spec.launchPosture }
    // A native bypass pick runs as root only inside a sandbox it is told of.
    const envOverlay = claudeStreamEnvOverlay({
      ...(asksBypassPermissions(spec.launchPosture.posture)
        ? { permissionMode: 'bypassPermissions' }
        : {}),
      isRoot: opts.isRoot,
    })
    if (spec.structuredPermissions) {
      const command = buildClaudeStreamInvocation({ ...spec }, installation, {
        ...terms,
        mode: 'turn',
      })
      const pinned = spec.resumeValue ?? spec.sessionUuid
      return {
        command,
        stdin: { kind: 'live' },
        ...wiringOf(command),
        ...(Object.keys(envOverlay).length > 0 ? { envOverlay } : {}),
        ...(pinned ? { pinnedSessionId: pinned } : {}),
      }
    }
    // MCP rides argv as inline JSON, the same shape the stream-json surface
    // already uses — no staged file, so nothing outlives the turn but its host.
    // Its header values ride the env, never the argv (POD-7887).
    const turn = buildClaudeDurableTurn(
      spec,
      spec.mcpConfig && spec.toolPolicy !== 'none'
        ? mcpConfigInline(spec.mcpConfig)
        : { config: '' },
      installation,
      terms,
    )
    return {
      command: turn.command,
      stdin: { kind: 'bytes', data: turn.stdin },
      ...wiringOf(turn.command),
      ...(Object.keys(envOverlay).length > 0 ? { envOverlay } : {}),
      ...(turn.knownSessionId ? { pinnedSessionId: turn.knownSessionId } : {}),
    }
  }
  const common: HeadlessExecOptions = {
    ...(spec.credentialVariables ? { credentialVariables: spec.credentialVariables } : {}),
    prompt: spec.prompt,
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.effort ? { effort: spec.effort } : {}),
    ...(spec.systemPrompt ? { systemPrompt: spec.systemPrompt } : {}),
    ...(spec.contextPrompt ? { contextPrompt: spec.contextPrompt } : {}),
    ...(spec.mcpConfig ? { mcpConfig: spec.mcpConfig } : {}),
    ...(spec.toolPolicy ? { toolPolicy: spec.toolPolicy } : {}),
    ...(spec.resumeValue ? { resumeValue: spec.resumeValue } : {}),
  }
  if (headless.driver === 'codex-json') {
    const manifest = harnessAdapterFor(spec.agent)
    if (!manifest) throw new Error(`no harness adapter for '${spec.agent}'`)
    const command = buildCodexExecTurn(
      common,
      headlessInstallation(spec, snapshot),
      { headless: manifest.headless, posture: manifest.posture },
      spec.launchPosture,
    )
    return {
      command,
      stdin: { kind: 'none' },
      ...wiringOf(command),
      ...(spec.resumeValue ? { pinnedSessionId: spec.resumeValue } : {}),
    }
  }
  // resume-exec. `spec.sessionUuid` IS THE SERVER'S PRE-MINTED ID AND MUST WIN
  // (POD-782): the control layer binds the transcript tail to it before the
  // turn starts, so a second id minted here would write the conversation
  // where nobody is tailing.
  let sessionId = spec.resumeValue ?? spec.sessionUuid ?? opts.allocated
  if (!sessionId && headless.resumeIdAllocation === 'daemon-minted-uuid') sessionId = randomUUID()
  if (!sessionId && headless.resumeIdAllocation === 'create-chat') {
    throw new Error('headless turn needs an allocated conversation id before it can run')
  }
  const { stdin, ...command } = buildHeadlessExec(
    spec.agent,
    { ...common, ...(sessionId ? { sessionId } : {}) },
    headlessInstallation(spec, snapshot),
    spec.launchPosture,
  )
  return {
    command,
    stdin: stdin !== undefined ? { kind: 'bytes', data: stdin } : { kind: 'none' },
    ...wiringOf(command),
    ...(sessionId ? { pinnedSessionId: sessionId } : {}),
  }
}

/**
 * The bound command's env as the turn's exec env: the adapter's own
 * per-invocation env (codex's MCP bearer, POD-1021) and whatever the launch
 * terms added. Both are wiring; absent when there is none.
 */
function wiringOf(command: BoundCommand): { execEnv?: Record<string, string> } {
  return Object.keys(command.env).length > 0 ? { execEnv: { ...command.env } } : {}
}
