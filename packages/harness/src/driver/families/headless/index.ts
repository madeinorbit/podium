// packages/harness/src/driver/families/headless/index.ts
//

// podium-host process started through the session layer's process owner, and
// the `RuntimeDriver 'headless'` that runs them behind the contract.
//
// `HeadlessTurnOutcome` stays family-internal: the contract already exports a
// type of that name (./headless-turn.ts, the procedure's terminal outcome).

export { createHeadlessProgressReader, foldHeadlessOutcome } from './fold.js'
export {
  assertHeadlessToolPolicy,
  buildHeadlessExec,
  composeHeadlessInvocation,
  type HeadlessInvocation,
  type HeadlessStdin,
  headlessFor,
} from './invocation.js'
export * from './runtime.js'
export {
  acknowledgeHostedTurn,
  HEADLESS_TURN_RETENTION,
  type HostedTurnDeps,
  type HostedTurnInput,
  runHostedHeadlessTurn,
} from './turn.js'
export {
  type HeadlessEmit,
  HeadlessTurnError,
  type HeadlessTurnEvent,
  type HeadlessTurnHandle,
  type HeadlessTurnHooks,
  type HeadlessTurnSpec,
  type HostedTurnIdentity,
} from './types.js'
export {
  createTurnLineSplitter,
  encodeTurnMarker,
  parseTurnMarker,
  TURN_MARKER_PREFIX,
  TURN_STDERR_PREFIX,
  TURN_WRAPPER_SCRIPT,
  type TurnMarker,
  turnIdentityHash,
  wrapTurnInvocation,
} from './wrapper.js'
