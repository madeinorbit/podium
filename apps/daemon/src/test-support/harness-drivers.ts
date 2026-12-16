/** Test-only harness driver surfaces for server integration tests. The daemon is
 * the machine host that may wire real drivers; server tests exercise the daemon's
 * state publication through this test-support surface. */
export { shellCommand } from '../../../../packages/harness/src/bound-command.js'
export {
  canonicalHeadlessContractFacts,
  type SessionSpec,
  type TurnInput,
} from '../../../../packages/harness/src/driver/contract.js'
export type { AgentSessionHandle } from '../../../../packages/harness/src/driver/driver.js'
export {
  type ClaudeSdkPermissionRequest,
  type ClaudeSdkRuntimeHost,
  type ClaudeSdkTurnHandle,
  type ClaudeSdkTurnResult,
  createClaudeSdkRuntime,
} from '../../../../packages/harness/src/driver/families/claude-sdk/runtime.js'
export {
  type CodexRuntimeHost,
  createCodexRuntime,
} from '../../../../packages/harness/src/driver/families/codex/runtime.js'
export { startFakeAppServer } from '../../../../packages/harness/src/driver/families/codex/test-support/fake-app-server.js'
export {
  createGrokAcpRuntime,
  type GrokAcpRuntimeHost,
} from '../../../../packages/harness/src/driver/families/grok-acp/runtime.js'
export { startFakeGrokAcpServer } from '../../../../packages/harness/src/driver/families/grok-acp/test-support/fake-acp-server.js'
export {
  createHeadlessRuntime,
  type HeadlessDriverHost,
  type HeadlessDriverRunners,
  type HeadlessPermissionRequest,
} from '../../../../packages/harness/src/driver/families/headless/runtime.js'
export { testHarnessSnapshot } from '../../../../packages/harness/src/driver/families/headless/test-support.js'
export type { HeadlessTurnOutcome } from '../../../../packages/harness/src/driver/families/headless/types.js'
export type { OpencodeClient } from '../../../../packages/harness/src/driver/families/opencode/client.js'
export type {
  OpencodeEvent,
  OpencodeMessageWithParts,
} from '../../../../packages/harness/src/driver/families/opencode/protocol.js'
export {
  createOpencodeRuntime,
  type OpencodeRuntimeHost,
} from '../../../../packages/harness/src/driver/families/opencode/runtime.js'
export {
  createMemoryAttachmentStager,
  createMemoryDriverSlots,
  testEngineTerms,
  testHarnessContext,
  testSessionTerms,
  testTurnPosturePort,
} from '../../../../packages/harness/src/driver/testing/index.js'
