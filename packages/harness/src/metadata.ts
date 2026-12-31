/**
 * `@podium/harness/metadata` — THE OPEN ENTRYPOINT (POD-335, retiring legacy
 * rule 2 `agent-host-consumers`).
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS IS FOR
 * ---------------------------------------------------------------------------
 *
 * Importing `@podium/harness` means taking a HOST CAPABILITY: the manifests it
 * exports launch processes, drive PTYs, probe binaries and observe native state.
 * The architecture manifest restricts that package's consumers to the machine
 * host (`apps/daemon`) and the build tier, and `manifest-consumers` enforces it.
 *
 * But four `apps/server` files never wanted the capability. They wanted STATIC
 * SOFTWARE METADATA — a display name, a capability descriptor, a pure transcript
 * mapper, two prompt-pointer constants, a protocol-level causal state machine,
 * and the answer to "is this CLI logged in". A whole-package ban could not tell
 * those from a call to `launch()`, so all four sat in
 * `scripts/boundary-allowlist.ts` as debt no one could pay without moving
 * modules between packages. This module is the alternative the allowlist note
 * asked for: make the boundary PRECISE rather than merely strict.
 *
 * ---------------------------------------------------------------------------
 * WHY EVERY EXPORT IS NAMED, AND WHY THAT IS THE ENFORCED PROPERTY
 * ---------------------------------------------------------------------------
 *
 * There is no `export *` here and there may never be one:
 * `manifest-open-entrypoint` (scripts/check-boundaries.ts) fails the build on a
 * star re-export from a declared open entrypoint, and on any export whose name
 * matches the process-driving vocabulary (launch/spawn/exec/probe/attach/kill/…).
 *
 * That is the load-bearing choice. A closure check — the shape rules 8b and 12b
 * use — cannot help here: these functions read `AGENT_MANIFESTS`, and the
 * manifests' own closure legitimately reaches `node:child_process`, so a
 * transitive walk would refuse the whole surface and prove nothing about it.
 * What CAN be proved is that the surface is ENUMERABLE: an explicit named list
 * cannot widen without someone editing this file, which is precisely the review
 * checkpoint the exception exists to force. Stated rather than implied, because
 * a limitation nobody wrote down is a limitation somebody will later mistake for
 * a guarantee.
 *
 * ADDING AN EXPORT HERE IS A DECISION with the same bar as the ones below: it
 * must be a FACT ABOUT SOFTWARE ("what is this CLI, what can it do, what did it
 * write"), never an ACTION ON A HOST. If a call site seems to need an action,
 * it belongs on `apps/daemon`, which is what the machine host is.
 */

// The prompt-echo text predicate (POD-5615): a pure fact about what a harness
// wrote — whether submitted text matches a recorded transcript prompt after
// the terminal's whitespace normalization. No process, no host, no action.
export { claudePromptTextMatches } from './accept-correlation.js'
// Pure vendor file-format readers: what a harness wrote, never an action on a
// host. The Codex auth shape (token pair, JWT clock, login validity) is owned
// by the harness package; the server shell keeps only its own file reads and
// error types.
export {
  codexAccessTokenExpiryMs,
  hasValidCodexCredential,
  parseCodexAuthContents,
} from './adapters/codex/auth-identity.js'
// The model provider Codex runs a ChatGPT plan under (epic Task 15): a credential
// switch records it in a moved thread (Task 11).
export {
  CODEX_API_KEY_PROVIDER_ID,
  CODEX_PLAN_PROVIDER_ID,
  codexModelProvider,
  codexModelProviderChange,
  codexProviderInPodiumHome,
} from './adapters/codex/plan-provider.js'
export type { AgentStateEvent, ObservedAgentState } from './agent-state/types.js'
// Two prompt-pointer string constants. Data the server renders into agent
// prompts; they name no process and reach no host.
export { ISSUE_SYSTEM_POINTER } from './issue-system-pointer.js'
// Types only. Erased at build, so they carry nothing at all; listed rather than
// starred for the same reason as everything above.
export type {
  DriverFamily,
  HarnessCapabilities,
  HarnessLogin,
  HideFromCommands,
  LoginIdentity,
  PortableCredential,
} from './manifest.js'
// Static driver vocabulary for consumers that fingerprint declaration-derived facts.
export { DRIVER_IDS, RETIRED_DRIVER_IDS } from './manifest.js'
// The observation-ledger causal state machine (cursor succession, binding
// version, terminal fence). Harness-AGNOSTIC — its only imports are types from
// `@podium/protocol` — and merely FILED in this package; the boundary-allowlist
// entry it replaces said exactly that.
// The AGENT-STATE FOLD, and the event shape it folds (POD-2820). Same argument
// as `compareProviderCursor` directly above, applied to the module beside it:
// `observer.ts` imports two TYPES from `@podium/model` and nothing
// else, and `agent-state/types.ts` imports three. Both are total functions over
// plain data — `(state, event, now) -> state` — that name no process, touch no
// filesystem and cannot observe a host. What made them look like a capability
// was their ADDRESS, not their content: they are filed here because the daemon's
// observers were the first thing to produce these events, not because folding
// one requires the machine.
//
// Since POD-7682 only the daemon folds: its agent state owner reduces each
// session's state once and sends the server the whole value, and its observers
// run the acceptance check where the observation is made. The server imports
// neither. One named reducer still matters: a second fold of one event type
// would not have stayed the same function, and that drift renders as a session
// whose phase depends on which side you asked.
export {
  acceptAgentObservation,
  compareProviderCursor,
  initialAgentState,
  providerCursorRegressed,
  reduceAgentState,
} from './observer.js'
export type { HarnessComposerReadiness, HarnessInterrupt } from './registry.js'
// Static per-CLI facts. Each resolves through `manifestFor`, which returns
// `undefined` for a harness this build has never heard of rather than
// substituting another CLI's row.
export {
  CREDENTIAL_PROPAGATION_HARNESSES,
  driverFamilyForId,
  driverIdIsServerFamily,
  harnessAccepts,
  harnessCapabilitiesFor,
  harnessComposerReadiness,
  harnessDetectLogin,
  harnessDisplayName,
  harnessHideFromCommands,
  harnessInterrupt,
  harnessNeedsSubmitVerification,
  harnessObservationProvider,
  harnessPortableCredential,
  harnessPremintsHeadlessResumeId,
  harnessRequiresExclusiveInteractiveResume,
  harnessResumeKind,
  harnessSandboxCopy,
  harnessSandboxLogin,
  harnessSupportsCredentialPropagation,
  harnessSupportsEffort,
  harnessSupportsHandoff,
  harnessSupportsInitialPrompt,
  harnessSupportsMcp,
  harnessSupportsNoTools,
  harnessTerminalDriverId,
  harnessTranscriptSiblingPaths,
  harnessUsesPromptTitleFallback,
  harnessUsesRawFirstTurn,
  isServerFamilyResumeKind,
  transcriptRecordMapperFor,
} from './registry.js'
export {
  isCommandWrapperText,
  isGenericClaudeTitle,
  isTransientTitle,
  stableSessionTitle,
  stripSpinnerFrame,
} from './session-title'
export { compareAcrossDaemons, leavesFileNotYetWritten } from './store/daemon-succession.js'
export { matchesRelocatedConversation } from './store/file-chain.js'
