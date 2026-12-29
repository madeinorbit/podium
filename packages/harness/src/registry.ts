import { join, normalize } from 'node:path'
import type { AcceptedCredential, AgentKind, ContextCapability, HarnessAgent } from '@podium/model'
import {
  type BuiltinHarnessKind,
  isBuiltinHarnessKind,
  type ObservationProvider,
} from '@podium/protocol'
import { antigravityManifest } from './adapters/antigravity/index.js'
import { claudeCodeManifest } from './adapters/claude-code/index.js'
import { codexManifest } from './adapters/codex/index.js'
import { cursorManifest } from './adapters/cursor/index.js'
import { grokManifest } from './adapters/grok/index.js'
import { opencodeManifest } from './adapters/opencode/index.js'
import { piManifest } from './adapters/pi/index.js'

export {
  antigravityHomeSharing,
  createAntigravityStreamReducer,
  prepareAntigravityHomeLaunch,
} from './adapters/antigravity/index.js'

import type { AgentStateProvider } from './agent-state/types.js'
import type { HarnessContextStrategy } from './context-types.js'
import {
  type AcceptedDriverId,
  type AgentManifest,
  type AgentRuntimeAxis,
  type ClientTerminalSpec,
  canonicalDriverId,
  type Declared,
  type DeclaredKeys,
  DRIVER_IDS,
  type DriverFamily,
  type DriverId,
  declaredValue,
  declinedReasonIsValid,
  type HarnessCapabilities,
  type HarnessCredentials,
  type HarnessEnvironment,
  type HarnessHeadless,
  type HarnessInventory,
  type HarnessLogin,
  type HarnessTranscript,
  type HarnessUsage,
  type HideFromCommands,
  type HostPrerequisite,
  type PortableCredential,
  type SandboxCopyDeclaration,
  type SandboxLoginRule,
  type ServerRuntimeSpec,
} from './manifest.js'
import type {
  TranscriptColorReader,
  TranscriptRecordMapper,
  TranscriptRuntimeReader,
} from './store/index.js'

/**
 * THE harness registry (#158/POD-303): one manifest per driveable harness kind.
 *
 * The exhaustive `Record<BuiltinHarnessKind, AgentManifest>` makes "new harness =
 * one manifest file + one entry here" a TYPE-CHECKED contract — a missing kind
 * fails compilation, and registry.test.ts asserts every manifest declares every
 * capability field (implemented, or explicitly `unsupported`).
 *
 * The Record is keyed by the CLOSED `BuiltinHarnessKind` on purpose. Lookups from
 * the OPEN wire `HarnessId` go through {@link manifestFor}, which returns
 * `undefined` for a harness this build has never heard of — the caller then
 * degrades. There is deliberately NO fallback entry: a default manifest would make
 * an unknown harness silently behave like whichever CLI happened to be the
 * default, which is the exact failure the open/closed split exists to prevent.
 */
export const AGENT_MANIFESTS: Record<BuiltinHarnessKind, AgentManifest> = {
  'claude-code': claudeCodeManifest,
  codex: codexManifest,
  grok: grokManifest,
  opencode: opencodeManifest,
  cursor: cursorManifest,
  pi: piManifest,
  antigravity: antigravityManifest,
}

/**
 * The closed set of harness names, DERIVED from the manifests (POD-4414 §5,
 * issue 4.2) — `Object.keys` over the total record, so adding a harness to the
 * table grows this with no second list to update. The definition itself lives
 * at L0 (`BuiltinHarnessKind` in `@podium/model`, which this package must not
 * invert into a cycle); this is the registry's own reader over it, for
 * consumers that already hold the registry and need the set as values rather
 * than as a type.
 */
export const HARNESS_KINDS: readonly BuiltinHarnessKind[] = Object.keys(
  AGENT_MANIFESTS,
) as BuiltinHarnessKind[]

/**
 * Manifest lookup over an OPEN harness id (a wire `HarnessId`, an `AgentKind`, or
 * any string from an older or newer peer). Returns `undefined` for 'shell' (not a
 * harness) and for unknown harness names — callers MUST branch on that and
 * degrade, never substitute another harness's manifest.
 *
 * Tests may register a fixture manifest (POD-4474, spec §7) — checked AFTER the
 * closed set, so a test double can never shadow a shipped harness.
 */
export function manifestFor(kind: AgentKind | string): AgentManifest | undefined {
  if (isBuiltinHarnessKind(kind)) return AGENT_MANIFESTS[kind]
  return TEST_MANIFESTS.get(kind)
}

/** Context support is a harness × driver declaration, separate from machine
 * admission and from a session's current pending/available/stale reading. */
export function contextStrategyFor(
  harness: string,
  driver: AcceptedDriverId,
): Declared<HarnessContextStrategy> {
  const manifest = manifestFor(harness)
  return manifest
    ? manifest.runtime.context.forDriver(canonicalDriverId(driver))
    : { supported: false, reason: 'No context adapter is registered for this harness' }
}
export function contextCapabilityFor(
  harness: string,
  driver: AcceptedDriverId,
): Declared<ContextCapability> {
  const strategy = contextStrategyFor(harness, driver)
  return strategy.supported ? { supported: true, value: strategy.value.capability } : strategy
}

/**
 * Test-only harness registration (POD-4474, spec §7: "a test adds a fixture
 * harness this way" — `adapters/<name>/` plus one registry line).
 *
 * The closed `AGENT_MANIFESTS` record is untouched: totality, `HARNESS_KINDS`
 * and the support matrix never see the fixture, and production never calls
 * this (the map is empty outside tests). Returns an unregister function —
 * tests that register MUST release, so a leaking fixture cannot make an
 * unrelated suite believe a seventh harness ships.
 */
const TEST_MANIFESTS = new Map<string, AgentManifest>()

export function registerTestManifest(manifest: AgentManifest): () => void {
  TEST_MANIFESTS.set(manifest.kind as string, manifest)
  return () => {
    TEST_MANIFESTS.delete(manifest.kind as string)
  }
}

/** Empty the test-manifest overlay (backstop for suites that register many). */
export function clearTestManifests(): void {
  TEST_MANIFESTS.clear()
}

/** Static feature declarations for a known harness. Unknown ids and `shell`
 * degrade to no special capabilities rather than borrowing another CLI's row. */
export function harnessCapabilitiesFor(kind: AgentKind | string): HarnessCapabilities | undefined {
  return manifestFor(kind)?.capabilities
}

/**
 * THE ONE LOOKUP THE ATTACH PATH USES (POD-2823).
 *
 * The daemon produces a Native view for a server-family session by running the
 * harness's own TUI beside the engine. It used to decide WHAT to run by asking
 * which harness this is; it now asks the harness, through here. Unknown ids, a
 * harness with no server mode, and a server harness that ships no attachable
 * client all answer `undefined` — three different reasons, one caller-visible
 * outcome ("this session has no Native view"), which is the only distinction the
 * attach path can act on.
 */
export function clientTerminalFor(
  kind: AgentKind | string,
  driverId?: AcceptedDriverId,
): ClientTerminalSpec | undefined {
  const runtime = manifestFor(kind)?.runtime
  const primary = runtime?.server && declaredValue(runtime.server)
  const server =
    driverId === undefined || primary?.driverId === driverId
      ? primary
      : runtime?.serverAlternatives?.find((candidate) => candidate.driverId === driverId)
  const clientTerminal = server?.clientTerminal
  return clientTerminal ? declaredValue(clientTerminal) : undefined
}

/**
 * Every harness that declares a client terminal, DERIVED from the registry.
 *
 * The teardown path needs this: with no attachment record in hand, "is a parked
 * master still holding a label for this session?" has to be asked of every
 * label that could exist. A hand-written list of three names there was the same
 * defect as a branch — a fourth driver would have been silently skipped, and its
 * parked master left resident until the machine rebooted. Reading it off the
 * manifests makes the declaration the only thing that has to be right.
 */
export const CLIENT_TERMINAL_HARNESSES: readonly BuiltinHarnessKind[] = (
  Object.keys(AGENT_MANIFESTS) as BuiltinHarnessKind[]
).filter((kind) => clientTerminalFor(kind) !== undefined)

/** Portable native-login declaration without exposing process-driving APIs. */
export function harnessPortableCredential(
  kind: AgentKind | string,
): PortableCredential | undefined {
  const declaration = manifestFor(kind)?.inventory.portableCredential
  return declaration ? declaredValue(declaration) : undefined
}

/** How `kind` gets signed in in a cloud sandbox (POD-9336); a sign-in for an unknown harness. */
export function harnessSandboxLogin(kind: AgentKind | string): SandboxLoginRule {
  return manifestFor(kind)?.inventory.sandboxLogin ?? { way: 'sign-in', why: 'an unknown harness' }
}

/** The login of `kind` as a sandbox may hold it, when its rule copies one (POD-9336). */
export function harnessSandboxCopy(kind: AgentKind | string): SandboxCopyDeclaration | undefined {
  const declared = manifestFor(kind)?.credentials
  return declared ? declaredValue(declared)?.sandboxCopy : undefined
}

/**
 * Sibling transcript paths the server resolves alongside a harvested usage
 * path, read off the harness's usage section (POD-4414 §4.4, issue 3.3).
 *
 * One authoritative definition with a narrow reader: the layout (Grok's
 * session snapshot reads `signals.json` while the registry indexes its
 * sibling `summary.json`) is declared once in `adapters/<harness>/usage.ts`,
 * and this is the only other place that knows it. A harness with no declared
 * siblings resolves alone.
 */
export function harnessTranscriptSiblingPaths(kind: AgentKind | string, path: string): string[] {
  const usage = manifestFor(kind)?.usage
  const transcripts = usage ? declaredValue(usage) : undefined
  const section = transcripts ? declaredValue(transcripts.transcripts) : undefined
  return section?.siblingPaths?.(path) ?? [path]
}

const PROPAGATABLE_HARNESSES: Partial<Record<AgentKind, true>> = {
  'claude-code': true,
  codex: true,
}

/** Native logins whose guarded credential files may be propagated between machines. */
/**
 * The credential types this harness accepts and how each is delivered
 * (credential management spec §5). Empty for a harness this build has never
 * heard of: an unknown harness accepts nothing rather than borrowing a row.
 */
export function harnessAccepts(kind: AgentKind | string): readonly AcceptedCredential[] {
  return manifestFor(kind)?.inventory.accepts ?? []
}

/** What a launch adds to keep credentials out of the agent's commands, if the harness has a switch. */
export function harnessHideFromCommands(kind: AgentKind | string): HideFromCommands | undefined {
  return manifestFor(kind)?.inventory.hideFromCommands
}

/**
 * The pipe an accepted line hands its secret over on, on `platform`
 * (POD-7378): undefined when the line has none or not there, and for a
 * `home` line.
 */
export function acceptedLinePipe(
  line: AcceptedCredential,
  platform: NodeJS.Platform,
): AcceptedCredential['pipe'] {
  return line.deliver.kind === 'env' && line.pipe?.platforms.includes(platform)
    ? line.pipe
    : undefined
}

/**
 * Whether a start of this harness on `platform` can ever set its
 * hide-from-commands switch: it has one, and some line still delivers its
 * secret in a variable there rather than on a pipe (POD-7378).
 */
export function hideFromCommandsApplies(
  kind: AgentKind | string,
  platform: NodeJS.Platform,
): boolean {
  const manifest = manifestFor(kind)
  if (!manifest?.inventory.hideFromCommands) return false
  return manifest.inventory.accepts.some(
    (line) => line.deliver.kind === 'env' && !acceptedLinePipe(line, platform),
  )
}

/**
 * The programs the harness's hide-from-commands switch needs and `resolve`
 * does not find, on `platform` (POD-7375). Empty when the harness has no
 * switch, never sets it there (every passed-in line uses a pipe, POD-7378),
 * needs nothing there, or everything is found. `resolve` looks a command up
 * the way the start would: the inventory's command environment, or the PATH
 * of the exact environment a process gets.
 */
export function unmetHideFromCommandsPrerequisites(
  kind: AgentKind | string,
  host: { platform: NodeJS.Platform; resolve: (command: string) => string | undefined },
): readonly HostPrerequisite[] {
  if (!hideFromCommandsApplies(kind, host.platform)) return []
  return (manifestFor(kind)?.inventory.hideFromCommands?.requires ?? []).filter(
    (need) => need.platforms.includes(host.platform) && host.resolve(need.executable) === undefined,
  )
}

export function harnessSupportsCredentialPropagation(
  kind: AgentKind | string,
): kind is 'claude-code' | 'codex' {
  return PROPAGATABLE_HARNESSES[kind as AgentKind] === true
}

/**
 * Every harness with a propagatable native login, derived from the registry
 * (POD-4737): pairing-time credential propagation iterates this instead of
 * restating the pair, so a third propagatable harness is picked up with no
 * second edit here. Typed as the open harness set (narrowed by the guard at
 * runtime); registry.test.ts pins the exact pair, so extending the predicate
 * without updating the surface — or vice versa — fails loudly.
 */
export const CREDENTIAL_PROPAGATION_HARNESSES: readonly HarnessAgent[] = HARNESS_KINDS.filter(
  harnessSupportsCredentialPropagation,
)

export function harnessSupportsInitialPrompt(kind: AgentKind | string): boolean {
  return harnessCapabilitiesFor(kind)?.argvPrompt ?? false
}

export function harnessSupportsEffort(kind: AgentKind | string): boolean {
  return (harnessCapabilitiesFor(kind)?.effortFlag ?? 'none') !== 'none'
}

export function harnessShowsPromptModeHints(kind: AgentKind | string): boolean {
  return harnessCapabilitiesFor(kind)?.promptModeHints ?? false
}

export function harnessSupportsHandoff(kind: AgentKind | string): kind is 'claude-code' | 'codex' {
  return harnessCapabilitiesFor(kind)?.handoff ?? false
}

export function harnessSupportsMcp(kind: AgentKind | string): boolean {
  return harnessCapabilitiesFor(kind)?.mcp === 'full'
}

export function harnessObservationProvider(
  kind: AgentKind | string,
): ObservationProvider | undefined {
  const provider = harnessCapabilitiesFor(kind)?.observationProvider
  return provider === 'none' ? undefined : provider
}

export function harnessObservationProtocol(
  kind: AgentKind | string,
): HarnessCapabilities['observationProtocol'] | undefined {
  return harnessCapabilitiesFor(kind)?.observationProtocol
}

export function harnessNeedsSubmitVerification(kind: AgentKind | string): boolean {
  return harnessCapabilitiesFor(kind)?.submitVerification ?? false
}

export function harnessUsesRawFirstTurn(kind: AgentKind | string): boolean {
  return harnessCapabilitiesFor(kind)?.rawFirstTurn ?? false
}

/**
 * When this harness's composer is known to accept typed input (POD-2823).
 *
 * `on-bind` for an unknown harness: a build that has never heard of this CLI
 * cannot claim to know its start-up window, and guessing `confirmed-turn` would
 * queue every send behind a proof this build has no idea how to obtain.
 */
export type HarnessComposerReadiness = HarnessCapabilities['composerReadiness']

export function harnessComposerReadiness(kind: AgentKind | string): HarnessComposerReadiness {
  return harnessCapabilitiesFor(kind)?.composerReadiness ?? 'on-bind'
}

/** How to abort a running turn in one harness's TUI: the key, the bytes that key
 *  is on a PTY, and whether pressing it outside a turn would exit the CLI. */
export interface HarnessInterrupt {
  key: HarnessCapabilities['interruptKey']
  /** PTY encoding of {@link key} — what a caller actually writes. */
  bytes: string
  quitsWhenIdle: boolean
}

const INTERRUPT_BYTES: Record<HarnessCapabilities['interruptKey'], string> = {
  esc: '\x1b',
  // Two presses in ONE write (POD-4638). Two raw ESC bytes that arrive
  // together read as a single Alt+Esc — measured on opencode 1.18.32, 10 ms
  // apart already merges — and a write can be coalesced anywhere between the
  // daemon and the PTY. The kitty encoding of Esc (CSI 27 u) cannot merge, and
  // the TUI reads it as Esc whether or not it negotiated the protocol.
  'esc-twice': '\x1b[27u\x1b[27u',
  'ctrl-c': '\x03',
}

/**
 * The abort chord for a session of this kind (POD-1214).
 *
 * TWO kinds have no manifest to ask, and they want opposite things, so both are
 * named here rather than left to a single shared default:
 *
 *   'shell'   Ctrl-C, because a shell's abort IS SIGINT and there is no TUI to
 *             ask. Harmless at an idle prompt (a fresh prompt line), so no guard.
 *   unknown   Esc, the conservative guess for a CLI this build cannot name:
 *             wrong-and-inert beats wrong-and-fatal, and Ctrl-C into an unknown
 *             TUI risks killing an agent mid-turn.
 */
export function harnessInterrupt(kind: AgentKind | string): HarnessInterrupt {
  if (kind === 'shell')
    return { key: 'ctrl-c', bytes: INTERRUPT_BYTES['ctrl-c'], quitsWhenIdle: false }
  const capabilities = harnessCapabilitiesFor(kind)
  const key = capabilities?.interruptKey ?? 'esc'
  return {
    key,
    bytes: INTERRUPT_BYTES[key],
    quitsWhenIdle: capabilities?.interruptQuitsWhenIdle ?? false,
  }
}

export function harnessRequiresExclusiveInteractiveResume(kind: AgentKind | string): boolean {
  return harnessCapabilitiesFor(kind)?.exclusiveInteractiveResume ?? false
}

export function harnessUsesPromptTitleFallback(kind: AgentKind | string): boolean {
  return harnessCapabilitiesFor(kind)?.promptTitleFallback ?? false
}

export function harnessMcpConfigTransport(
  kind: AgentKind | string,
): HarnessCapabilities['mcpConfigTransport'] {
  return harnessCapabilitiesFor(kind)?.mcpConfigTransport ?? 'none'
}

export function harnessPremintsHeadlessResumeId(kind: AgentKind | string): boolean {
  const headless = manifestFor(kind)?.headless
  const value = headless ? declaredValue(headless) : undefined
  return (
    value?.resumeIdAllocation === 'sdk-session-uuid' ||
    value?.resumeIdAllocation === 'daemon-minted-uuid'
  )
}

export { cursorCreateChatInvocation, parseCursorChatId } from './adapters/cursor/index.js'

/**
 * The headless turn-output fold (pi) and chat allocation (cursor),
 * RE-EXPORTED from their adapters' own indexes (POD-4530). The daemon's
 * supervisor machinery consumes them through this registry — driver/host.ts
 * must not name specific adapters (spec §5 rule 4, 3.R D6).
 */
export {
  createPiStreamReducer,
  type PiStreamEffect,
  type PiStreamReducer,
  type PiStreamResult,
} from './adapters/pi/index.js'
/**
 * True only when the adapter has a native all-tools-off mechanism. Unknown and
 * merely sandboxed harnesses fail closed.
 *
 * RE-EXPORTED, not implemented here (POD-2206). It used to read
 * `manifestFor(kind)?.headless`, which made a one-bit static fact cost the whole
 * registry — and a browser cannot pay that: the manifests reach sqlite modules
 * whose top-level `createRequire` a bundle cannot answer, which is what crashed
 * every /settings route (POD-2176). The fact now lives in `./browser.ts`, which
 * imports nothing, so both a bundle and this registry can state it. One
 * implementation, no call site changed; `browser.test.ts` holds the table to
 * what the manifests declare.
 */
export { harnessSupportsNoTools } from './browser.js'

export function harnessDisplayName(kind: AgentKind | string): string {
  // The ONE short-label statement (POD-4538): the adapter's descriptor row,
  // read through its own manifest — never a second `displayName` table.
  return manifestFor(kind)?.descriptor.shortLabel ?? kind
}

/**
 * Is this driver id a SERVER-family one — declared by some harness as its
 * server driver? Read off the manifests, never a table (POD-2249).
 *
 * The daemon has asked this of the manifests since POD-2113
 * (`runtime/registry.ts`'s `isServerDriverId`); this static twin exists because
 * the SERVER now needs the same fact — a `killed:false` reap receipt must not
 * blind-reattach a server-family session, whose reattach path can SPAWN (codex
 * `adopt()` starts a fresh app-server) — and the row's `driverId` is all it
 * holds. Pure metadata: names no process, reaches no host.
 */
export function driverIdIsServerFamily(driverId: string): boolean {
  return driverFamilyForId(driverId) === 'server'
}

/**
 * WHICH FAMILY does this driver id belong to (POD-2290)? Read off the manifests,
 * never a table — the same rule {@link driverIdIsServerFamily} follows, and this
 * is now its implementation.
 *
 * `undefined` means NOT THAT THIS BUILD HAS NO FAMILIES but that no manifest
 * claims the id: the conformance `fake` driver, or an id from a newer daemon.
 * Every caller must therefore have an answer for "unknown", and the honest one
 * is whatever it would have done before driver families existed.
 *
 * A FAMILY IS A SHAPE, NOT A TELL FOR A TERMINAL. `server` answers "one engine
 * child under podium-host, protocol-driven"; whether that session also has a
 * client terminal is the driver's declared `attach` capability (reported on
 * bind as `attachKinds`), which is how the Claude stream engine — server
 * family, no terminal of any kind — stays distinguishable from codex.
 */
export function driverFamilyForId(driverId: string): DriverFamily | undefined {
  // Retired aliases remain accepted during rolling upgrades. Remove this entry only after no supported daemon can still emit the legacy id.
  driverId = canonicalDriverId(driverId)
  // The headless process-per-turn driver serves every harness and is never
  // returned by a manifest `select()` — heads never spawn it, executors address
  // it directly — so no manifest claims it. Its binding family is `server`
  // (protocol/event-stream driven, exact resume identity, no PTY), and every
  // unknown-family fallback must treat it as such or headless rows lose their
  // driver across reload.
  if (driverId === 'headless') return 'server'
  for (const manifest of Object.values(AGENT_MANIFESTS)) {
    if (declaredValue(manifest.runtime.server)?.driverId === driverId) return 'server'
    if (manifest.runtime.serverAlternatives?.some((server) => server.driverId === driverId))
      return 'server'
    // The hosted-engine axis is a manifest declaration, not a third shape: its
    // driver is one engine child under podium-host like the servers above.
    if (declaredValue(manifest.runtime.embedded)?.driverId === driverId) return 'server'
    if (manifest.runtime.terminal.driverId === driverId) return 'terminal'
  }
  return undefined
}

/**
 * MIGHT a session with this resume-ref kind be server-driven? True exactly when
 * the harness that owns the kind declares a server driver (POD-2249).
 *
 * "MIGHT", deliberately: `resumeKind` is a per-HARNESS fact, so `codex-thread`
 * names PTY-driven codex sessions too. This is the DURABLE approximation of
 * {@link driverIdIsServerFamily} for a row whose `driverId` did not survive —
 * that field is transient by design (re-established on bind), while the resume
 * kind is in `toRow()`. A caller holding both should prefer the driver id; this
 * exists for the post-redeploy row that has only the kind, where failing open
 * is the spawn loop and failing closed is a held park.
 */
export function isServerFamilyResumeKind(resumeKind: string): boolean {
  return Object.values(AGENT_MANIFESTS).some(
    (manifest) =>
      manifest.resumeKind === resumeKind &&
      (declaredValue(manifest.runtime.server) !== undefined ||
        (manifest.runtime.serverAlternatives?.length ?? 0) > 0),
  )
}

export function harnessResumeKind(kind: HarnessAgent): string
export function harnessResumeKind(kind: AgentKind | string): string | undefined
export function harnessResumeKind(kind: AgentKind | string): string | undefined {
  return manifestFor(kind)?.resumeKind
}

/**
 * This harness's terminal driver id (POD-4737). Every manifest declares its
 * terminal driver (required, never Declared — the permanent interactive tier),
 * so this answers for every shipped harness; unknown kinds and shell answer
 * `undefined` and the caller degrades. The daemon's inventory projection reads
 * this instead of restating one row per harness.
 */
export function harnessTerminalDriverId(kind: AgentKind | string): DriverId | undefined {
  return manifestFor(kind)?.runtime.terminal.driverId
}

/** The native-record mapper declared by this CLI's manifest. SQLite-backed,
 * unknown, and shell sessions have no JSONL mapper. */
export function transcriptRecordMapperFor(
  kind: AgentKind | string,
): TranscriptRecordMapper | undefined {
  const declaredTranscript = manifestFor(kind)?.transcript
  const transcript = declaredTranscript ? declaredValue(declaredTranscript) : undefined
  return transcript ? declaredValue(transcript.recordToItems) : undefined
}

/**
 * Which at-rest store this harness's transcript lives in (`file` the JSONL
 * chain, `sqlite` the opencode database, `stream` a live-only event stream).
 * Unknown kinds and shell answer `undefined` — the caller degrades rather
 * than borrowing another harness's store shape. The daemon's spawn path reads
 * this (not a harness name) to decide whether a per-session store directory
 * must exist before the PTY starts.
 */
export function harnessTranscriptStorage(
  kind: AgentKind | string,
): HarnessTranscript['storage'] | undefined {
  const declaredTranscript = manifestFor(kind)?.transcript
  const transcript = declaredTranscript ? declaredValue(declaredTranscript) : undefined
  return transcript?.storage
}

/**
 * Explicit probe binary for a server driver id (POD-4737 D1): the `executable`
 * a primary or alternative declares, or `undefined` when it declares none —
 * which means family-default resolution, exactly as before. The daemon's
 * spawn admission reads this instead of naming harnesses per driver.
 */
export function serverDriverExecutable(driverId: string): string | undefined {
  for (const manifest of Object.values(AGENT_MANIFESTS)) {
    const server = declaredValue(manifest.runtime.server)
    if (server?.driverId === driverId) return server.executable
    for (const alternative of manifest.runtime.serverAlternatives ?? []) {
      if (alternative.driverId === driverId) return alternative.executable
    }
  }
  return undefined
}

/** One declared server alternative with its owning harness and probe binary. */
export interface ServerAlternativeSource {
  harness: HarnessAgent
  driverId: string
  executable: string
}

/**
 * Every declared server alternative with an explicit probe binary (POD-4737
 * D1): second binaries with their own probes. The daemon's inventory reads
 * this to resolve and probe each alternative instead of naming one harness's
 * second binary; a second alternative anywhere flows through with no edit here.
 */
export function harnessServerAlternatives(): ServerAlternativeSource[] {
  const out: ServerAlternativeSource[] = []
  for (const manifest of Object.values(AGENT_MANIFESTS)) {
    for (const alternative of manifest.runtime.serverAlternatives ?? []) {
      if (alternative.executable !== undefined) {
        out.push({
          harness: manifest.kind,
          driverId: alternative.driverId,
          executable: alternative.executable,
        })
      }
    }
  }
  return out
}

/** The proof-only record mapper declared by this CLI's manifest (POD-4905):
 * queue records the terminal driver reads as held receipts. Only the daemon's
 * live tail uses it; undefined for a harness that declares none. */
export function transcriptReceiptMapperFor(
  kind: AgentKind | string,
): TranscriptRecordMapper | undefined {
  const declaredTranscript = manifestFor(kind)?.transcript
  const transcript = declaredTranscript ? declaredValue(declaredTranscript) : undefined
  return transcript?.recordReceipts
}

/** The runtime-fact reader declared by this CLI's manifest — what model, effort
 * and context use its records report. Harnesses that report none (and unknown
 * kinds) return undefined, so the caller observes nothing rather than inferring
 * it from another harness's record conventions. */
export function transcriptRuntimeReaderFor(
  kind: AgentKind | string,
): TranscriptRuntimeReader | undefined {
  const declaredTranscript = manifestFor(kind)?.transcript
  const transcript = declaredTranscript ? declaredValue(declaredTranscript) : undefined
  return transcript ? declaredValue(transcript.recordRuntime) : undefined
}

/** The identity-colour reader declared by this CLI's manifest. Harnesses that
 * report none (and unknown kinds) return undefined, so the transcript tailer
 * observes no colour rather than reading another harness's record conventions.
 * The tailer takes this as an explicit parameter — it carries no harness
 * default of its own (POD-4471). */
export function transcriptColorReaderFor(
  kind: AgentKind | string,
): TranscriptColorReader | undefined {
  const declaredTranscript = manifestFor(kind)?.transcript
  const transcript = declaredTranscript ? declaredValue(declaredTranscript) : undefined
  return transcript ? declaredValue(transcript.recordColor) : undefined
}

/** @deprecated Renamed to {@link manifestFor}. Kept so POD-398/399 can retire the
 *  remaining call sites without widening this leaf's diff. */
export const harnessAdapterFor = manifestFor

/** @deprecated Renamed to {@link AGENT_MANIFESTS}. */
export const HARNESS_ADAPTERS = AGENT_MANIFESTS

/**
 * The state-provider registry. Kinds whose manifest declares `state` unsupported —
 * and unknown kinds — return undefined, so phase stays 'unknown' instead of being
 * inferred from another harness's output conventions.
 */
export function agentStateProviderFor(kind: AgentKind): AgentStateProvider | undefined {
  const manifest = manifestFor(kind)
  return manifest ? declaredValue(manifest.state) : undefined
}

/** Resolve a resume.kind ('grok-session', 'codex-thread', …) to its harness. */
export function harnessKindForResumeKind(resumeKind: string): HarnessAgent | undefined {
  for (const manifest of Object.values(AGENT_MANIFESTS)) {
    if (manifest.resumeKind === resumeKind) return manifest.kind
  }
  return undefined
}

/**
 * LOCAL LOGIN FALLBACK for one harness, by kind (POD-335). This compatibility
 * surface is synchronous and never runs a provider CLI.
 *
 * A named function rather than a second reach for {@link AGENT_MANIFESTS}, and
 * the reason is the boundary rather than tidiness. `apps/server`'s Accounts hub
 * needs one fact — "is this CLI logged in, and as whom" — and used to get it by
 * importing the whole manifest registry, which also carries launch, exec, PTY
 * and probe APIs it must never hold (`manifest-consumers` in the architecture
 * manifest). Handing it the ANSWER instead of the registry is what lets that
 * rule be precise instead of a whole-package ban with an allowlist under it.
 *
 * `undefined` for an unknown kind — never another harness's detector, the same
 * open/closed discipline {@link manifestFor} states at length.
 */
export function harnessDetectLogin(
  kind: AgentKind | string,
  homeDir: string,
  env: HarnessEnvironment,
): HarnessLogin | undefined {
  return manifestFor(kind)?.inventory.detectLogin(homeDir, env)
}

/**
 * The harness-specific home selector this CLI must follow into `homeDir`.
 *
 * The declaration ({@link AgentManifest.environment}`.instanceHome`) already
 * existed and already governed the CHILD a spawn creates; this is that same rule
 * read from one place so a login PROBE can compose the identical environment.
 * Empty for a harness that derives its state root from `HOME` alone.
 */
export function harnessInstanceHomeEnv(
  kind: AgentKind | string | undefined,
  homeDir: string | undefined,
): Record<string, string> {
  if (!kind || !homeDir) return {}
  const selector = manifestFor(kind)?.environment.instanceHome
  return selector ? { [selector.variable]: join(homeDir, selector.relativeDir) } : {}
}

/**
 * The variable that moves `kind`'s whole configuration directory, its login
 * file included (credential management §10): `CLAUDE_CONFIG_DIR` for Claude
 * Code, `CODEX_HOME` for Codex, `GROK_HOME` for Grok. A Podium home is that
 * directory. Read from the harness's own declaration of its login file, so
 * the home and the login file can never name different variables. Whether
 * the login may be copied to other machines (`propagatable`) has no bearing
 * on it. Undefined for a harness whose login cannot be held in a directory of
 * Podium's choosing.
 */
export function harnessHomeVariable(kind: AgentKind | string): string | undefined {
  const manifest = manifestFor(kind)
  if (manifest?.environment.managedHomeVariable) return manifest.environment.managedHomeVariable
  // Several folder variables together are its home; the one of its login file alone is not.
  if (manifest?.environment.homeFolders) return undefined
  const credentials = manifest ? declaredValue(manifest.credentials) : undefined
  return credentials?.files.find((file) => file.homeEnvVar)?.homeEnvVar
}

/**
 * WHETHER `kind` HAS A PODIUM HOME (managed installs §4.3, §4.7): a home
 * Podium makes and runs the harness in, apart from the person's own folders.
 * Either one variable moves the harness's whole folder
 * ({@link harnessHomeVariable}), or the adapter declares several folder
 * variables that together do (`environment.homeFolders`, OpenCode). Only
 * such a harness may be installed by Podium beside the person's own copy.
 */
export function harnessHasPodiumHome(kind: AgentKind | string): boolean {
  return harnessHomeVariables(kind).length > 0
}

/** The variables a Podium home of `kind` sets; empty without one. */
export function harnessHomeVariables(kind: AgentKind | string): readonly string[] {
  const folders = manifestFor(kind)?.environment.homeFolders
  if (folders) return Object.keys(folders.variables)
  const variable = harnessHomeVariable(kind)
  return variable ? [variable] : []
}

/**
 * The environment that runs `kind` in the Podium-made home `dir`: its one
 * home variable set to `dir`, or each declared folder variable set to its
 * folder inside `dir`. With `person` (the account scope before the move), a
 * folder-variable home also carries the person's own value of each variable
 * under the declared prefix, for the commands the agent runs. A value already
 * carried (a scope moved twice) is kept. Undefined for a harness without a
 * Podium home.
 */
export function harnessHomeEnv(
  kind: AgentKind | string,
  dir: string,
  person?: { readonly home: string; readonly env: Readonly<Record<string, string | undefined>> },
): Record<string, string> | undefined {
  const folders = manifestFor(kind)?.environment.homeFolders
  if (!folders) {
    const variable = harnessHomeVariable(kind)
    return variable ? { [variable]: dir } : undefined
  }
  const env: Record<string, string> = {}
  for (const [variable, folder] of Object.entries(folders.variables)) {
    env[variable] = join(dir, folder.dir)
    if (!person) continue
    const carried = `${folders.personEnvPrefix}${variable}`
    env[carried] =
      person.env[carried]?.trim() ||
      person.env[variable]?.trim() ||
      join(person.home, folder.personDefault)
  }
  return env
}

/**
 * THE ENVIRONMENT A LOGIN READ MUST RUN UNDER TO ANSWER FOR `credentialHome`
 * (POD-2692) — and it is the environment the CHILD gets, deliberately, because
 * that is the whole point.
 *
 * Three things decide how a session starts, and each of them used to pick its own
 * home: the inventory probe that publishes installed/ready/logged-in, the
 * synchronous admission gate that decides whether a headless driver may be used,
 * and the `HOME` the spawned child actually lives in. Measured on a named
 * instance whose agent-home was logged OUT while the operator's home was logged
 * IN, the inventory answered `in` — as the operator, naming the operator's email
 * — while the gate and the child answered `out`. So Podium reported a harness
 * ready and then handed the session a home with no credential in it. Pair them
 * the other way round and a signed-in instance is demoted onto the interactive
 * login path instead. Both failures have already happened on this epic
 * (POD-2631, POD-2772).
 *
 * `HOME` ALONE DOES NOT GET THERE. `CODEX_HOME` and `GROK_HOME` override it, and
 * the manifest already says so: "an ambient selector can redirect the child back
 * into the daemon operator's real harness state". That warning was applied to the
 * child spawn and to nothing else, which is exactly how a readout that ignores
 * the instance home survived — the child followed the selector, the probe did
 * not. The strip lists are here for the same reason: a `foreignCredentialEnv`
 * left in the probe's environment makes it report the account an inherited API
 * key selects, while the child, which strips that key, runs as the login on disk.
 *
 * NOT FOR VERSION PROBES. `<binary> --version` answers "what can this MACHINE
 * run" and reads no per-user auth; they run under the machine command env
 * (design §3.3 machine scope), and that line stays drawn. This composition is only for reads that name an
 * account.
 */
export function harnessLoginReadEnv<Value extends string | undefined>(
  kind: AgentKind | string,
  credentialHome: string,
  machineEnv: Readonly<Record<string, Value>>,
): Record<string, Value | string> {
  const manifest = manifestFor(kind)
  const stripped = new Set([
    ...(manifest?.inventory.foreignCredentialEnv ?? []),
    ...(manifest?.environment.removeInherited ?? []),
    // The operator's own folder selectors never follow a named account into
    // its environment (POD-6604): the folders then derive from its HOME.
    ...(isMachineHome(credentialHome, machineEnv.HOME)
      ? []
      : (manifest?.environment.operatorSelectors ?? [])),
  ])
  const env: Record<string, Value | string> = {}
  for (const [key, value] of Object.entries(machineEnv)) {
    if (!stripped.has(key)) env[key] = value
  }
  return {
    ...env,
    HOME: credentialHome,
    ...harnessInstanceHomeEnv(kind, credentialHome),
    ...(!isMachineHome(credentialHome, machineEnv.HOME)
      ? manifest?.environment.namedAccountEnv?.(credentialHome)
      : {}),
  }
}

/**
 * Whether `home` is the machine's own home: the command environment's `HOME`
 * (POD-6604), which the command environment always sets to the machine home.
 * Path text only (a trailing separator aside), never the filesystem. An env
 * without a `HOME` names no machine home, so `home` is a named account's.
 */
function isMachineHome(home: string, machineHome: string | undefined): boolean {
  const trimmed = (path: string) => normalize(path).replace(/(.)[\\/]+$/, '$1')
  return (
    machineHome !== undefined && machineHome.trim() !== '' && trimmed(home) === trimmed(machineHome)
  )
}

/**
 * Whether this inventory fact requires the interactive login path before a
 * server-family session can be admitted. Most harnesses reserve `unknown` for
 * genuinely inconclusive reads. Codex also uses it for the short replacement
 * grace after auth.json disappears, where app-server cannot answer yet.
 *
 * Keep that harness variance here so generic hosts consume the adapter-owned
 * answer without branching on a harness identity.
 */
export function harnessLoginNeedsInteractive(
  kind: AgentKind | string,
  state: HarnessLogin['state'] | undefined,
): boolean {
  return state === 'out' || (kind === 'codex' && state === 'unknown')
}

// ---------------------------------------------------------------------------
// Decline inventory (POD-4474, spec §5: "an empty reason fails the registry
// check"; §4.7: the support matrix is the FIRST capability input).
//
// ONE walker over every Declared in a manifest, shared by the registry check
// and the matrix generator so the two can never disagree about what a harness
// declares. Nested declarations (inventory probes, usage sub-sections, the
// transcript grammar readers, headless buildExec, the server version floor
// and client terminal, the credential transfer) are rows too: a placeholder
// hidden one level down is the same defect. Every per-container table above is
// a `Record<DeclaredKeys<…>, …>` (POD-4518), so a new Declared field fails
// `tsc` instead of silently skipping the section. `runtime.terminal` is NOT a
// row: it is required, never Declared, so there is no reason to gate.
// ---------------------------------------------------------------------------

/** One matrix row: a Declared section's standing for one harness. */
export interface ManifestSectionStatus {
  /** Dotted path: `usage`, `inventory.loginCommand`, `transcript.recordToItems`, … */
  section: string
  supported: boolean
  /** Present exactly when declined — the reason the matrix prints. */
  reason?: string
}

/**
 * Section-path tables (POD-4518): one `Record<DeclaredKeys<Container>, string>`
 * per container that holds Declared sections. The key sets are COMPUTED from
 * the container types — never hand-listed unions — so adding a `Declared<…>`
 * field to any container makes its table incomplete and `tsc` fails at the
 * definition site. The walk below iterates these tables, so it cannot drift
 * from them: table completeness IS walk completeness.
 *
 * Values are dotted section paths only. Readers index `container[key]` as
 * `Declared<unknown>` and never constrain WHAT a section declares — the value
 * shapes stay owned by the containers (notably the transcript section, whose
 * grammar POD-4522 owns) and only the key sets are shared.
 */
const TOP_LEVEL_SECTIONS: Record<DeclaredKeys<AgentManifest>, string> = {
  credentials: 'credentials',
  usage: 'usage',
  install: 'install',
  managedInstall: 'managedInstall',
  exec: 'exec',
  headless: 'headless',
  state: 'state',
  instrumentation: 'instrumentation',
  observer: 'observer',
  transcript: 'transcript',
  composer: 'composer',
  handoffTranscript: 'handoffTranscript',
  conversationFile: 'conversationFile',
  classifyBrowserOpen: 'classifyBrowserOpen',
}

const INVENTORY_SECTIONS: Record<DeclaredKeys<HarnessInventory>, string> = {
  loginCommand: 'inventory.loginCommand',
  loginCommandProbe: 'inventory.loginCommandProbe',
  loginIdentity: 'inventory.loginIdentity',
  portableCredential: 'inventory.portableCredential',
}

const RUNTIME_SECTIONS: Record<DeclaredKeys<AgentRuntimeAxis>, string> = {
  server: 'runtime.server',
  embedded: 'runtime.embedded',
}

const USAGE_SECTIONS: Record<DeclaredKeys<HarnessUsage>, string> = {
  quota: 'usage.quota',
  history: 'usage.history',
  transcripts: 'usage.transcripts',
}

const HEADLESS_SECTIONS: Record<DeclaredKeys<HarnessHeadless>, string> = {
  buildExec: 'headless.buildExec',
}

const SERVER_SECTIONS: Record<DeclaredKeys<ServerRuntimeSpec>, string> = {
  versionRange: 'runtime.server.versionRange',
  clientTerminal: 'runtime.server.clientTerminal',
}

const TRANSCRIPT_SECTIONS: Record<DeclaredKeys<HarnessTranscript>, string> = {
  recordToItems: 'transcript.recordToItems',
  recordRuntime: 'transcript.recordRuntime',
  recordColor: 'transcript.recordColor',
  chainPaths: 'transcript.chainPaths',
  sqliteLocator: 'transcript.sqliteLocator',
}

const CREDENTIALS_SECTIONS: Record<DeclaredKeys<HarnessCredentials>, string> = {
  transfer: 'credentials.transfer',
}

/** Every Declared section of one manifest, top-level then nested, in matrix order. */
export function sectionStatusesOf(manifest: AgentManifest): ManifestSectionStatus[] {
  const rows: ManifestSectionStatus[] = []
  const row = (section: string, declared: Declared<unknown>): void => {
    if (declared.supported) rows.push({ section, supported: true })
    else rows.push({ section, supported: false, reason: declared.reason })
  }
  for (const key of Object.keys(TOP_LEVEL_SECTIONS) as DeclaredKeys<AgentManifest>[]) {
    row(TOP_LEVEL_SECTIONS[key], manifest[key] as Declared<unknown>)
  }
  for (const key of Object.keys(INVENTORY_SECTIONS) as DeclaredKeys<HarnessInventory>[]) {
    row(INVENTORY_SECTIONS[key], manifest.inventory[key] as Declared<unknown>)
  }
  for (const key of Object.keys(RUNTIME_SECTIONS) as DeclaredKeys<AgentRuntimeAxis>[]) {
    row(RUNTIME_SECTIONS[key], manifest.runtime[key] as Declared<unknown>)
  }
  for (const driver of DRIVER_IDS)
    row(`runtime.context.${driver}`, manifest.runtime.context.forDriver(driver))
  const usage = declaredValue(manifest.usage)
  if (usage) {
    for (const key of Object.keys(USAGE_SECTIONS) as DeclaredKeys<HarnessUsage>[]) {
      row(USAGE_SECTIONS[key], usage[key] as Declared<unknown>)
    }
  }
  const headless = declaredValue(manifest.headless)
  if (headless) {
    for (const key of Object.keys(HEADLESS_SECTIONS) as DeclaredKeys<HarnessHeadless>[]) {
      row(HEADLESS_SECTIONS[key], headless[key] as Declared<unknown>)
    }
  }
  const server = declaredValue(manifest.runtime.server)
  if (server) {
    for (const key of Object.keys(SERVER_SECTIONS) as DeclaredKeys<ServerRuntimeSpec>[]) {
      row(SERVER_SECTIONS[key], server[key] as Declared<unknown>)
    }
  }
  const transcript = declaredValue(manifest.transcript)
  if (transcript) {
    for (const key of Object.keys(TRANSCRIPT_SECTIONS) as DeclaredKeys<HarnessTranscript>[]) {
      row(TRANSCRIPT_SECTIONS[key], transcript[key] as Declared<unknown>)
    }
  }
  const credentials = declaredValue(manifest.credentials)
  if (credentials) {
    for (const key of Object.keys(CREDENTIALS_SECTIONS) as DeclaredKeys<HarnessCredentials>[]) {
      row(CREDENTIALS_SECTIONS[key], credentials[key] as Declared<unknown>)
    }
  }
  return rows
}

/**
 * THE REGISTRY'S TOTALITY CHECK ON DECLINE REASONS (spec §5).
 *
 * Refuses an empty or placeholder reason anywhere in the manifests — top-level
 * or nested — by THROWING with every offending `kind.section` and the reason
 * that failed. The registry test runs this over AGENT_MANIFESTS; the matrix
 * generator runs it before writing, so a stale-or-dishonest matrix cannot be
 * committed green.
 */
export function assertDeclinedReasonsValid(
  manifests: Record<string, AgentManifest> = AGENT_MANIFESTS,
): void {
  const violations: string[] = []
  for (const [kind, manifest] of Object.entries(manifests)) {
    for (const status of sectionStatusesOf(manifest)) {
      if (!status.supported && !declinedReasonIsValid(status.reason ?? '')) {
        violations.push(`${kind}.${status.section}: ${JSON.stringify(status.reason ?? '')}`)
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `declined without a real reason (${violations.length}):\n- ${violations.join('\n- ')}\n` +
        'Write why the harness cannot do it, for a reader deciding whether the gap is permanent.',
    )
  }
}
