/**
 * SETTINGS — THE PREFERENCE HALVES (POD-418, 3.7a).
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS FILE IS, AND WHAT IT IS NOT
 * ---------------------------------------------------------------------------
 *
 * `PodiumSettings` (`packages/runtime/src/settings.ts`) is ONE instance-wide JSON
 * blob holding three things that ADR 1's matrix puts on three different rows:
 *
 *   | matrix row              | class                  | this file           |
 *   |-------------------------|------------------------|---------------------|
 *   | `preferences-personal`  | `per-user-state`       | {@link PersonalPreferences}  |
 *   | `preferences-instance`  | `deployment-substrate` | {@link InstancePreferences}  |
 *   | `server-secrets`        | `secret`               | `./secrets.ts`      |
 *
 * The blob's leaf schemas are DECLARED HERE and the blob COMPOSES them: runtime
 * re-exports these bindings rather than redeclaring them, the way `HarnessAgent`
 * already moved at POD-300. That direction matters more than the file layout —
 * a parallel set of "split" shapes beside a composite that still owns its own
 * leaves is two definitions of one vocabulary, and the drift between them would
 * be invisible until a scrub migration read the wrong one.
 *
 * So the split is STRUCTURAL, and `classification.ts` derives its totality from
 * these shapes rather than from a hand list of path strings.
 *
 * **This file does not move any storage.** POD-419 owns the client scrub
 * migration and POD-420 the command contracts. What lands here is the model they
 * both read: which leaves are whose, and which are never allowed to leave the
 * server.
 *
 * ---------------------------------------------------------------------------
 * THE LINE BETWEEN THE TWO PREFERENCE HALVES
 * ---------------------------------------------------------------------------
 *
 * A **preference is personal when it DIFFERS PER READER**, and it is keyed
 * `(userId)` — POD-365's fragment with no entity half ({@link
 * PerUserSingletonKey}). POD-351 and POD-731 both paid for the inverse mistake:
 * a `readAt`/snooze/pins-shaped field given a `personal` contract, which keys a
 * per-user fact as a shared one and then needs a table migration plus a wire
 * change plus a replica migration to undo. {@link AutoContinuePreferences} is
 * exactly that shape — `promptDismissed` is "have *I* answered this popup" — and
 * it is keyed per user here for that reason.
 *
 * A **preference is instance-level when every reader must resolve it
 * IDENTICALLY**. `gitWorkflow.defaultParentBranch` coordinates where tasks land
 * for the workspace. The same holds for `steward.enabled` and
 * `issues.assistantEnabled` — a server-side job either
 * runs or does not; there is no per-reader answer for it to have.
 *
 * `hibernation` is the case worth naming because it looks personal and is not:
 * it is a MACHINE resource policy (a memory ceiling and an idle-session
 * convergence target). ADR 9 D3 rule 3 says a fact about a machine inherits the
 * machine's scoping, and the machine is not the reader's. Recorded as
 * deployment-substrate with that reason, per the brief's instruction to name the
 * third case rather than let it fall to a default.
 */

import { z } from 'zod'
import { HarnessAgent } from '../entities/agent'
import { SANDBOX_CHOICES } from '../entities/cloud-machine'
import { PerUserSingletonKey } from '../fields/per-user-key'
import { AccountIdField, CredentialIdField } from '../ids'
import { asAccountId } from '../ids/brands'
import { CidrRange } from '../net/cidr'

// ---------------------------------------------------------------------------
// PERSONAL — the `(userId)`-keyed halves
// ---------------------------------------------------------------------------

/** One role's backend over a single shape (the unified model — SP-6454 B3).
 *  `accountId` names the auth source (a synthetic derived id today, e.g.
 *  'native:claude-code' or 'managed:anthropic'; '' = the role's default). The
 *  account determines execution (harness vs api) + provider/harness; `model` +
 *  `effort` layer on top. `harness` makes that choice explicit for persisted UI
 *  selections and can later select a harness for a managed credential; native
 *  accounts imply their harness even on older settings blobs.
 *
 *  THE ACCOUNT REFERENCE IS NOT THE CREDENTIAL. `accountId` names a row on the
 *  `managed-credentials` matrix row, whose VALUES never replicate — but the id
 *  itself is a reference, and a reference is exactly what a client needs in order
 *  to render "which account is this role using" without ever holding the
 *  material. That is the same presence-not-value shape `./secrets.ts` gives the
 *  in-blob secrets. */
export const RoleBackend = z.object({
  /** `AccountIdField` (brand-only), NOT the `.min(1)` `AccountId` schema: '' is a
   *  DOCUMENTED value here meaning "the role's default", so a validating schema
   *  would reject settings blobs that parse today (POD-362). */
  accountId: AccountIdField.default(asAccountId('')),
  /** The credential this role's direct model calls run on (credential management
   *  §9). When set it wins over `accountId`; absent: `accountId` decides. */
  credentialId: CredentialIdField.optional(),
  model: z.string().max(4096).default('auto'),
  effort: z.string().max(4096).default('auto'),
  harness: HarnessAgent.optional(),
})
export type RoleBackend = z.infer<typeof RoleBackend>

/** The coding-session role: a backend plus session-only preferences that don't
 *  apply to the one-shot/orchestrator roles. */
export const CodingRole = RoleBackend.extend({
  /** Model for the harness's own subagents ('auto' = no override). */
  subagentModel: z.string().max(4096).default('auto'),
  /** Which panel a new session opens on. */
  startScreen: z.enum(['native', 'chat', 'auto']).default('native'),
  /** Seed spawned agent CLIs with per-session OFFICIAL theme flags so their
   *  rendering follows the terminal's colors (Claude Code
   *  `--settings {"theme":"auto"}`, Codex `-c tui.theme=ansi`). Default ON;
   *  off = no flags at all, the CLI's own theme behaviour is untouched. Podium
   *  never edits a user's global CLI config either way. */
  seedCliTheme: z.boolean().default(true),
})
export type CodingRole = z.infer<typeof CodingRole>

/** Personal backends for interactive sessions and one-shot background work. */
export const Roles = z.object({
  coding: CodingRole.default({}),
  background: RoleBackend.default({ model: 'google/gemini-2.5-flash' }),
})
export type Roles = z.infer<typeof Roles>
export type RoleName = keyof Roles

/** Sidebar repo sort/order preferences (personal). Distinct from shell layout
 *  chrome in `user_layout` (POD-1350 / matrix `sidebar-tab-layout`). */
export const Sidebar = z.object({
  repoSort: z.enum(['alphabetical', 'lastUsed', 'custom']).default('lastUsed'),
  repoOrder: z.array(z.string().max(4096)).max(4096).default([]),
})
export type Sidebar = z.infer<typeof Sidebar>

/**
 * Auto-continue: re-send `continue` to a session stopped on a retryable error.
 *
 * THE PER-USER-STATE SHAPE, NAMED. `promptDismissed` suppresses a one-time
 * opt-in popup once *the reader* has answered it — the same shape as `readAt`,
 * snooze and pins, and the exact field POD-351/POD-731 warn against giving a
 * `personal`-but-shared contract. `enabled` rides with it rather than being
 * split off: it governs what happens to the reader's OWN sessions, which are a
 * `personal` class with an owner, so an instance-wide answer would make one
 * person's retry policy apply to another person's agents.
 */
export const AutoContinuePreferences = z.object({
  enabled: z.boolean().default(false),
  promptDismissed: z.boolean().default(false),
})
export type AutoContinuePreferences = z.infer<typeof AutoContinuePreferences>

/**
 * A PERSON'S TIME ZONE (POD-7719): an IANA name ("Europe/Berlin"), recorded by
 * the web client from the browser, never typed. Empty: no client has reported
 * one yet. It reaches an agent's instructions, so it admits only the
 * characters a zone name uses.
 */
export const PersonTimeZone = z
  .string()
  .max(64)
  .regex(/^(?:[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*)?$/, 'not an IANA time zone name')
export type PersonTimeZone = z.infer<typeof PersonTimeZone>

/**
 * A PERSON'S MEMORY (POD-7746, person memory design §7.1, §8.3, D4).
 *
 * `enabled`: the one switch that turns memory off for the person. Off, no
 * memory goes into an agent's prompt and `podium memory write` is refused.
 * `budgetTokens`: the size of the memory section in the prompt, 300 to 1,500
 * tokens (about four characters a token); the profile's budget is the same.
 * Both are changed on the Memory screen.
 */
export const MemoryPreferences = z.object({
  enabled: z.boolean().default(true),
  budgetTokens: z.number().int().min(300).max(1_500).default(800),
})
export type MemoryPreferences = z.infer<typeof MemoryPreferences>

/**
 * A Concertmaster's chat, as its person wants it (POD-7528).
 *
 * `activityLabels`: the murmur at the end of the chat may use short labels the
 * person's background model writes for what the agent is doing, in place of
 * the fixed phrases. On by default; it only takes effect when a background
 * model is chosen, and each label spends that model's credential, so it is the
 * person's own choice.
 */
export const ConcertmasterPreferences = z.object({
  activityLabels: z.boolean().default(true),
})
export type ConcertmasterPreferences = z.infer<typeof ConcertmasterPreferences>

/**
 * A person's cloud sandboxes.
 *
 * `useMachineGitLogins` (POD-9341): git in the person's own sandboxes may use the git logins of the
 * person's own machines, asked of the machine for each address and never stored. Off by default:
 * an agent in a sandbox can read the login it is given, so this is the person's own consent.
 *
 * `sandbox` (POD-9345; docs/design/cloud-sandboxes.md 3.1): who shares a sandbox when neither the
 * start nor the task nor a task above it says so.
 */
export const SandboxPreferences = z.object({
  useMachineGitLogins: z.boolean().default(false),
  /** A member must opt in before any personal setup file is read. */
  bringAgentSetup: z.boolean().default(false),
  sandbox: z.enum(SANDBOX_CHOICES).default('task'),
})
export type SandboxPreferences = z.infer<typeof SandboxPreferences>

/**
 * PUSH PER NOTICE KIND (POD-6881). A mention, a credential that needs
 * attention, a Podium-installed harness that stopped updating and a
 * Concertmaster's ask are pushed by default; a credential someone shared is not.
 */
export const NoticePushPreferences = z.object({
  mention: z.boolean().default(true),
  credentialAttention: z.boolean().default(true),
  credentialShared: z.boolean().default(false),
  /** Updates of a Podium-installed harness failing for three days, a rebuilt install ledger. */
  harnessInstalls: z.boolean().default(true),
  /** The server's own health needs an admin: a runtime projection stopped (POD-7765). */
  serverHealth: z.boolean().default(true),
  /** A Concertmaster of yours asks you something (POD-8422). */
  concertmasterAsk: z.boolean().default(true),
})
export type NoticePushPreferences = z.infer<typeof NoticePushPreferences>

export const NotificationRouting = z.object({
  web: z.boolean().default(true),
  /** Present only when chosen. A server with mail delivery defaults to on. */
  email: z.boolean().optional(),
  emailMuted: z
    .array(z.enum(['mention', 'concertmaster-ask', 'credential-attention', 'agent-attention']))
    .max(4)
    .optional(),
  /** ntfy.sh topic for mobile push (empty = off). */
  ntfyTopic: z.string().max(4096).default(''),
  /** Which notice kinds are pushed to the channels above (POD-6881, spec §13).
   *  The inbox shows every kind; this only decides the push. */
  notices: NoticePushPreferences.default({}),
})
export type NotificationRouting = z.infer<typeof NotificationRouting>

/**
 * THE PERSONAL PREFERENCE AGGREGATE — matrix row `preferences-personal`,
 * `per-user-state`, replicated server→clients and OFFLINE-EDITABLE.
 *
 * Keyed `(userId)` through {@link PerUserSingletonKey}: one row per person, not
 * one blob per instance. Offline-editable is the property POD-419's outbox needs
 * and is why this half is a separate aggregate from the secrets at all — an
 * outbox that could enqueue a generic `settings.set` would persist secrets into
 * browser and mobile replica storage (POD-352). Two aggregates make that a shape
 * mismatch rather than a rule someone has to remember.
 *
 * No `visibility` field, for the reason `perUserKey` gives: per-user state is
 * non-grantable BY CONSTRUCTION (ADR 9 D3 rule 4), so the class is a matrix
 * annotation on the family and never a per-row value a writer could set wrong.
 */
/** Per harness, the credential a launch uses when it names none. */
export const CredentialDefaults = z.record(HarnessAgent, CredentialIdField)
export type CredentialDefaults = z.infer<typeof CredentialDefaults>

export const PersonalPreferences = PerUserSingletonKey.extend({
  roles: Roles.default({}),
  sidebar: Sidebar.default({}),
  autoContinue: AutoContinuePreferences.default({}),
  notifications: NotificationRouting.default({}),
  /** The credential each harness uses when a launch names none (credential
   *  management §9 "Choosing for a session"). A harness absent here falls back
   *  to no credential: its own login on the machine. */
  credentialDefaults: CredentialDefaults.default({}),
  /** A Concertmaster's chat (POD-7528). */
  concertmaster: ConcertmasterPreferences.default({}),
  /** The person's time zone (POD-7719), as their browser last reported it. */
  timeZone: PersonTimeZone.default(''),
  /** The person's memory: the on/off switch and the section's budget (POD-7746). */
  memory: MemoryPreferences.default({}),
  /** The person's cloud sandboxes: their machines' git logins there (POD-9341), and who shares one
   *  by default (POD-9345). */
  sandboxes: SandboxPreferences.default({}),
})
export type PersonalPreferences = z.infer<typeof PersonalPreferences>

// ---------------------------------------------------------------------------
// INSTANCE — the deployment-substrate half
// ---------------------------------------------------------------------------

/**
 * Idle-session hibernation policy.
 *
 * INSTANCE, NOT PERSONAL, and this is the case the brief asks to be named rather
 * than defaulted. Every member is a MACHINE resource decision — host memory and
 * load ceilings plus a per-machine idle-live convergence target — and ADR 9 D3
 * rule 3 puts facts about a machine under the machine's scoping, which is not
 * the reader's. A per-user memory or load ceiling is not a preference that can
 * be honoured: the host has one amount of memory and one run queue.
 */
export const HibernationPolicy = z.object({
  enabled: z.boolean().default(true),
  /** Hibernate idle sessions once host memory use crosses this percentage. */
  memoryPct: z.number().int().min(50).max(95).default(80),
  /**
   * Hibernate idle sessions once load1 / cpuCount crosses this ratio.
   * Null turns load pressure off. Default 1.5: the run queue is half again
   * the core count, so every request is already waiting (POD-566 / POD-526).
   * Policy uses load1, not load5 — a day-long pin leaves load5 high long after
   * the fleet drains and would over-park during recovery.
   */
  loadPerCore: z.number().min(0.5).max(8).nullable().default(1.5),
  /** Per-machine idle-live convergence target. Null is
   * unlimited; zero is valid and parks every session that passes the safety
   * gates.
   *
   * The default was 30 (POD-568). That is not a ceiling anyone would choose
   * deliberately — it is roughly the fleet size that made an 8-core host
   * unusable in POD-526, and because count pressure runs INDEPENDENTLY of
   * memory, the policy was converging correctly toward a target nobody wanted.
   * Eight is the number a person would pick for one machine; raise it here, not
   * by leaving the ceiling high enough never to bind. */
  maxIdleSessions: z.number().int().min(0).nullable().default(8),
  /** A session counts as idle after this many minutes without activity. */
  idleMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(30),
  /**
   * Park live shell sessions after this many minutes of quiet (no input, no
   * output). Null explicitly turns shell reaping off; the default is sixty
   * minutes (POD-4429: one minute parked an open dock shell sitting at its
   * prompt one minute after the last keystroke, and the dock then replaced it
   * with an empty one — a parked shell is resumed in place, not replaced).
   *
   * Shells have no harness observer, so their phase stays unknown and the
   * agent hibernation path cannot park them (no resume ref, no terminal
   * proof). Folding them into maxIdleSessions would only inflate the
   * overage; this is the explicit opt-in that actually reaps them via
   * park-as-hibernated (inspectable, resumable by a fresh spawn). POD-565.
   */
  idleShellMinutes: z
    .number()
    .int()
    .min(1)
    .max(30 * 24 * 60)
    .nullable()
    .default(60),
  /** Last-resort quiet bound. This may bypass terminal proof, but never an
   * explicit future automation wakeup. */
  backstopMinutes: z
    .number()
    .int()
    .min(60)
    .max(30 * 24 * 60)
    .nullable()
    .default(2 * 24 * 60),
})
export type HibernationPolicy = z.infer<typeof HibernationPolicy>

/**
 * Worktree garbage-collection policy for closed issues (POD-564).
 *
 * INSTANCE, for {@link HibernationPolicy}'s reason: a checkout occupies one
 * machine's disk, and there is no per-reader answer to how long a finished
 * issue may keep it.
 *
 * `propose` IS THE DEFAULT, deliberately. Archive already gives the checkout
 * back (POD-567), but only for work someone archived; the tail this sweeps is
 * ~97 done-but-never-archived directories on the origin host, and sub-issues,
 * which the archive sweep never reaches at all. A first run that size has to be
 * inspectable before it applies, so `propose` records what it WOULD free and
 * leaves the disk alone, and `auto` is the flip a person makes once the list
 * reads right. `off` stops housekeeping from proposing at all.
 *
 * `afterDays` is measured from `closedAt` — the stable close anchor, not
 * `updatedAt`, which any touch moves.
 */
export const WorktreeGcPolicy = z.object({
  mode: z.enum(['off', 'propose', 'auto']).default('propose'),
  /** Days a closed issue keeps its checkout before the sweep considers it. */
  afterDays: z
    .number()
    .int()
    .min(1)
    .max(365 * 2)
    .default(14),
})
export type WorktreeGcPolicy = z.infer<typeof WorktreeGcPolicy>

/**
 * Branch and merge policy.
 *
 * INSTANCE. The parent branch and rebase policy coordinate the shared
 * repository workflow, so every member resolves the same answer.
 */
export const GitWorkflowPolicy = z.object({
  /** Parent branch for new issue worktrees + merge target. '' = auto-detect repo default. */
  defaultParentBranch: z.string().max(4096).default(''),
  autoRebaseBeforeMerge: z.boolean().default(true),
})
export type GitWorkflowPolicy = z.infer<typeof GitWorkflowPolicy>

/** Whether the server-side issue assistant runs. INSTANCE: a server-side job
 *  either runs or it does not, and there is no per-reader answer for it. */
export const IssueAssistantPolicy = z.object({
  assistantEnabled: z.boolean().default(true),
})
export type IssueAssistantPolicy = z.infer<typeof IssueAssistantPolicy>

/** The steward: the orchestrator's trigger queue over the durable event log
 *  (deterministic unblock nudges etc.). On by default (#470).
 *  INSTANCE, same reason as {@link IssueAssistantPolicy} — and note ADR 9 D8 S5:
 *  the steward is a SYSTEM automation with no human behind it, so it is not a
 *  personal agent whose settings could be someone's. */
export const StewardPolicy = z.object({
  enabled: z.boolean().default(true),
})
export type StewardPolicy = z.infer<typeof StewardPolicy>

/**
 * User toggles for experimental features. Keys are feature ids
 * from the protocol registry; unknown ids are kept (a flag may exist in a
 * newer/older build) and are harmless. Honored only while the flag is listed for
 * this install — see `resolveFeatureState`.
 *
 * INSTANCE, and the matrix row says so explicitly: `settings.experimental` is a
 * PREFERENCE, intentionally replicated, and carries no secret annotation. The
 * name reads "user toggles" and the class is deployment-substrate — that is not
 * a contradiction, it is the D3 rule 1 floor: a feature flag decides which CODE
 * PATH the deployment runs, and two readers cannot run two builds.
 *
 * An OPEN record rather than a closed enum, because the flag ids come from the
 * protocol registry and a build may meet a blob from another build. That
 * openness is why `classification.ts` classifies this leaf as a WHOLE and can
 * make no claim about individual flag ids — see `SETTINGS_OPEN_RECORD_LEAVES`.
 */
export const ExperimentalFlags = z.record(z.string().max(4096), z.boolean())
export type ExperimentalFlags = z.infer<typeof ExperimentalFlags>

/**
 * WHETHER THIS SERVER KEEPS A COPY OF WHAT THE AGENTS SAID.
 *
 * INSTANCE tier, and it has to be: the mirror is one directory on one disk that
 * every reader searches, so two people cannot hold two answers. `mirror`
 * ABSENT means the built-in default (on), which is what every install has always
 * done; an explicit `false` stops the mirror and the indexer, and keeps the
 * older chats, whole long tool outputs and images of every machine on that
 * machine (POD-9520). The text of the chats that run now is stored either way.
 *
 * A deployment can take the choice away entirely — `PODIUM_TRANSCRIPT_LAKE` and
 * `config.transcriptLake` both sit ABOVE this row in the usual precedence — and
 * when they do, the toggle shows the value locked with its source rather than
 * disappearing.
 */
export const TranscriptPolicy = z.object({
  mirror: z.boolean().optional(),
})
export type TranscriptPolicy = z.infer<typeof TranscriptPolicy>

/**
 * THE INSTANCE PREFERENCE AGGREGATE — matrix row `preferences-instance`,
 * `deployment-substrate`, replicated server→clients, offline-eligible,
 * field-LWW per key (the only surviving field-LWW member, Amendment 1 D10).
 *
 * No owner and no per-row key: it is a property of the DEPLOYMENT, not of a
 * person (ADR 9 D3 rule 1), which is exactly why it is NOT keyed by user the way
 * {@link PersonalPreferences} is. Writing it is admin-grade (ADR 9 D1.4's
 * `isAdminGrade`); READING it is not, and the distinction is the row's, not this
 * shape's.
 */
/** Instance choices; absence leaves the built-in default distinguishable. */
export const DeploymentPreferences = z.object({
  authOpenMode: z.boolean().optional(),
  updateChannel: z.enum(['stable', 'edge', 'dev']).optional(),
  connectEnabled: z.boolean().optional(),
  telemetryUsage: z.enum(['on', 'off']).optional(),
  telemetryCrash: z.enum(['on', 'off']).optional(),
  telemetryInstallId: z.string().max(4096).optional(),
  telemetrySince: z.number().optional(),
})

/**
 * WHICH NETWORKS A DAEMON MAY CONNECT OVER WITHOUT TLS AND STILL RECEIVE
 * CREDENTIALS (credential management §8).
 *
 * INSTANCE tier: the server judges each daemon connection, and there is one
 * judgement for everybody. Written by an admin person only, never by an agent
 * acting for one (`records.instancePreferences.edit` refuses that leaf for an
 * agent principal). Each entry is an IPv4 or IPv6 range such as a VPN's
 * (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). Empty: only `wss` and same-computer
 * connections count as safe.
 */
export const DaemonLinkPolicy = z.object({
  trustedNetworks: z.array(CidrRange).max(4096).default([]),
})
export type DaemonLinkPolicy = z.infer<typeof DaemonLinkPolicy>

export const SandboxProviderOrder = z.array(z.string().min(1).max(64)).max(64)

export const InstancePreferences = z.object({
  hibernation: HibernationPolicy.default({}),
  gitWorkflow: GitWorkflowPolicy.default({}),
  issues: IssueAssistantPolicy.default({}),
  steward: StewardPolicy.default({}),
  experimental: ExperimentalFlags.default({}),
  // Appended, not slotted next to `hibernation` where it belongs by topic: this
  // aggregate's key order is the serialized order of a persisted settings blob,
  // and inserting in the middle rewrites the JSON of every row that already has
  // one. Topic adjacency is what the doc comments are for.
  worktreeGc: WorktreeGcPolicy.default({}),
  transcripts: TranscriptPolicy.default({}),
  deployment: DeploymentPreferences.default({}),
  daemonLink: DaemonLinkPolicy.default({}),
  /** Workspace-wide automatic placement. Absent or empty follows the operator. */
  sandboxProviderOrder: SandboxProviderOrder.optional(),
})
export type InstancePreferences = z.infer<typeof InstancePreferences>
