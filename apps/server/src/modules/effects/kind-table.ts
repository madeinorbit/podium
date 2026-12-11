/**
 * EVERY EFFECT KIND THE SERVER SERVES, AS DATA (POD-8161).
 *
 * The request half of each kind (`kinds.ts`), in one constant table, the same in every process:
 * an api process creates, cancels, dismisses and decides records of every kind from it without
 * holding an executor, and the machine process's runner parses a record's input with it before
 * a run. `SERVED_EFFECT_KINDS` (`published-input.ts`) lists the same kinds by name for the
 * processes that publish them; `published-input.test.ts` holds the two equal.
 */

import { approvalKind } from '../approvals/service'
import { DISCOVERY_KINDS } from '../fleet/discovery-effects'
import { serverMoveKind } from '../fleet/server-move-effect'
import { machineUpdateKind } from '../fleet/update-effect'
import { sessionAnswerKind } from '../interactions/answer-effect'
import { ISSUE_ARTIFACT_KINDS } from '../issues/artifact-effects'
import { ISSUE_GIT_KINDS } from '../issues/git-effects'
import { issueStartKind } from '../issues/start-effect'
import { ISSUE_WORK_KINDS } from '../issues/work-effects'
import { sessionHandoffKind } from '../sessions/session-handoff-effect'
import { sessionLaunchKind } from '../sessions/session-launch-kind'
import { serverUpdateKind } from '../updates/update-effect'
import { declaredEffectKind } from './declared-kinds'
import type { EffectKind, EffectKinds } from './kinds'

/** The table: one row per kind. Its input types differ; a lookup answers the untyped kind. */
export const EFFECT_KINDS: readonly EffectKind[] = [
  approvalKind,
  ...DISCOVERY_KINDS,
  ...ISSUE_ARTIFACT_KINDS,
  ...ISSUE_GIT_KINDS,
  ...ISSUE_WORK_KINDS,
  issueStartKind,
  machineUpdateKind,
  serverMoveKind,
  serverUpdateKind,
  sessionAnswerKind,
  sessionHandoffKind,
  sessionLaunchKind,
] as unknown as readonly EffectKind[]

/** The table by kind name, then a test's declared kinds: what `effects.create` and the runner
 *  look a kind up in. */
export const effectKinds: EffectKinds = (() => {
  const byName = new Map<string, EffectKind>()
  for (const row of EFFECT_KINDS) byName.set(row.kind, row)
  return { get: (kind) => byName.get(kind) ?? declaredEffectKind(kind) }
})()
