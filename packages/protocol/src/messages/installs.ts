/** Managed harness controls. The machine owns every decision and reports the result. */
import {
  boundedArray,
  HarnessAgent,
  WIRE_ANSWER_LIST_MAX,
  WIRE_SHORT_LIST_MAX,
} from '@podium/model'
import { z } from 'zod'

export const InstallHarness = HarnessAgent
export const HarnessInstallAction = z.enum([
  'install',
  'check',
  'back',
  'pause',
  'resume',
  'take-settings',
  'remove-changes',
  'remove',
  'remove-home',
])
export type HarnessInstallAction = z.infer<typeof HarnessInstallAction>

/**
 * Every harness action a client app offers: the nine machine commands (`harness.<action>`,
 * POD-8074) and the two machine queries (`harness.home-info`, `harness.changes`, POD-8026).
 */
export const HarnessAction = z.union([HarnessInstallAction, z.enum(['home-info', 'changes'])])
export type HarnessAction = z.infer<typeof HarnessAction>

/** A posture edit in the person's folder, with its original value and ownership test. */
export const HarnessHomeChange = z.object({
  id: z.number().int(),
  harness: InstallHarness,
  file: z.string(),
  edit: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('json-key'),
      path: boundedArray(z.string(), WIRE_SHORT_LIST_MAX),
      value: z.unknown(),
    }),
    z.object({
      kind: z.literal('toml-array-entry'),
      path: boundedArray(z.string(), WIRE_SHORT_LIST_MAX),
      value: z.string(),
    }),
    z.object({ kind: z.literal('owned-file'), sha256: z.string() }),
    z.object({
      kind: z.literal('hook-handlers'),
      marker: z.string(),
      events: boundedArray(z.string(), WIRE_SHORT_LIST_MAX),
    }),
  ]),
  prior: z.union([
    z.object({ absent: z.literal(true), createdFolder: z.string().optional() }),
    z.object({ value: z.unknown() }),
    z.object({ contents: z.string() }),
  ]),
  serves: z.string(),
  appliedAt: z.string(),
  status: z.enum(['restored', 'changed', 'failed']).optional(),
  reason: z.string().optional(),
})
export type HarnessHomeChange = z.infer<typeof HarnessHomeChange>

const result = {
  ok: z.boolean(),
  error: z.string().optional(),
  outcome: z.string().optional(),
  version: z.string().optional(),
  /** Releases remain pinned until the last running process exits. Homes are kept. */
  pendingSessions: z.number().int().nonnegative().optional(),
  changes: boundedArray(HarnessHomeChange, WIRE_ANSWER_LIST_MAX).optional(),
  conversations: boundedArray(
    z.object({ id: z.string(), title: z.string() }),
    WIRE_ANSWER_LIST_MAX,
  ).optional(),
  homeExists: z.boolean().optional(),
}

/** The answer of the two harness machine queries (`harness.home-info`, `harness.changes`). */
export const HarnessActionResult = z.object(result)
export type HarnessActionResult = z.infer<typeof HarnessActionResult>

/**
 * THE HARNESS ACTIONS AS MACHINE COMMANDS (POD-8074). Each action is its own kind, so each has its
 * own restart rule on the daemon: `harness.install`, `harness.check`, `harness.back`,
 * `harness.pause`, `harness.resume`, `harness.take-settings`, `harness.remove-changes`,
 * `harness.remove`, `harness.remove-home`. The machine is the command's; the partition is
 * `harness:<machine>:<harness>`, so the actions on one agent program run one at a time, in order.
 */
export const HARNESS_COMMAND_KINDS = {
  install: 'harness.install',
  check: 'harness.check',
  back: 'harness.back',
  pause: 'harness.pause',
  resume: 'harness.resume',
  'take-settings': 'harness.take-settings',
  'remove-changes': 'harness.remove-changes',
  remove: 'harness.remove',
  'remove-home': 'harness.remove-home',
} as const satisfies Record<HarnessInstallAction, `harness.${string}`>
export type HarnessCommandKind = (typeof HARNESS_COMMAND_KINDS)[HarnessInstallAction]

/** The most conversations a `harness.remove-home` body names. */
export const HARNESS_CONFIRMED_CONVERSATIONS_MAX = 2000

/**
 * THE BODY OF EVERY `harness.*` COMMAND: the agent program, and for `harness.remove-home` the
 * conversations the person was shown (the daemon deletes nothing when the home holds others).
 * There is no version: the daemon chooses the release when it runs.
 */
export const HarnessCommandBody = z.object({
  harness: InstallHarness,
  confirmedConversations: z
    .array(z.string().min(1).max(512))
    .max(HARNESS_CONFIRMED_CONVERSATIONS_MAX)
    .optional(),
})
export type HarnessCommandBody = z.infer<typeof HarnessCommandBody>

/** The most changes a `harness.remove-changes` result lists. */
export const HARNESS_COMMAND_CHANGES_MAX = 500

/**
 * One of Podium's edits in the person's own folder, as `harness.remove-changes` reports it: the
 * file and the kind of edit, and whether it was restored. NEVER a value or a file's content: the
 * earlier content of a settings file can hold a key.
 */
export const HarnessCommandChange = z.object({
  id: z.number().int(),
  path: z.string().max(4096),
  kind: z.enum(['json-key', 'toml-array-entry', 'owned-file', 'hook-handlers']),
  status: z.enum(['restored', 'changed', 'failed']).optional(),
  reason: z.string().max(1000).optional(),
})
export type HarnessCommandChange = z.infer<typeof HarnessCommandChange>

/**
 * HOW A `harness.*` COMMAND ENDED, as the daemon reports it. A failure's reason is a name of the
 * kind's status declaration (`@podium/protocol/command-status`); `detail` is the machine's own
 * words for it. Nothing here holds a file's content.
 * - `outcome`: what the daemon did (`installed`, `no-update`, `went-back`, `paused`, …);
 * - `version`: the release installed or gone back to;
 * - `installed`: a check that installed a new release (true) or found nothing to install (false);
 * - `pendingSessions`: a removal waits for this many running sessions;
 * - `changes`: what `harness.remove-changes` restored, by path.
 */
export const HarnessCommandResult = z.object({
  outcome: z.string().max(64).optional(),
  version: z.string().max(128).optional(),
  installed: z.boolean().optional(),
  pendingSessions: z.number().int().nonnegative().optional(),
  changes: z.array(HarnessCommandChange).max(HARNESS_COMMAND_CHANGES_MAX).optional(),
  detail: z.string().max(2000).optional(),
})
export type HarnessCommandResult = z.infer<typeof HarnessCommandResult>
