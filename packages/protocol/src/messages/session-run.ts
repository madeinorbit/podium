/**
 * MAKING A PARKED SESSION RUN AGAIN IS ONE MACHINE COMMAND (POD-7680 part A; ADR 15 D2, D4, D5).
 *
 * The server creates a `session.run` command that says what the session should be; the daemon
 * runs every step itself and reports one result:
 *
 *   a. the work folder: the issue's worktree, made again from its branch, or the local fallback
 *      branch `resume/<branch>` when the branch is missing on this machine;
 *   b. the conversation: put where a resume in the credential's home finds it;
 *   c. the start material: one server call for the credential's secret and the agent
 *      instructions (`sessionStartMaterialRequest`), which are never in the command;
 *   d. the process start, unless this daemon already holds the session with a running process;
 *   e. bound: the run ends when the process is bound or its start failed.
 *
 * THE BODY has two parts. The WISH is fixed when the command is created: the session, the
 * desired-state revision it serves, an adopted binding from a handoff, a model chosen for this
 * wake. The SETUP is added once, when the server hands the command to the daemon, from the data
 * of that moment: everything today's `spawn` frame carries except the secret and the
 * instructions, the NAME of the credential, the work-folder plan and the conversation plan. A
 * command that waited days for an offline machine so starts with today's data.
 *
 * A FIRST START IS THE SAME COMMAND (POD-7758 part B): the server writes the new row and its run
 * in one transaction, and the wish says it is a first start (`wish.firstStart`): the binding
 * authored at birth, the launch selection, a sign-in pane's harness and home, the resume
 * reference of a session made for a conversation no row held, and a first prompt the agent takes
 * as a program argument. Its setup has no work-folder plan (the place was decided before the
 * row existed) and no former status (the row was `starting` from its creation).
 *
 * A RESTART IS THE SAME COMMAND (POD-7759 part C): the wish says `replace` (a process may run for
 * this session: stop it first). The daemon refuses a restart while a turn runs (`in-turn`,
 * nothing touched), stops the old process as for a park, and goes on with the steps above. The
 * result says whether the old process was stopped (`oldStopped`).
 *
 * A CREDENTIAL SWITCH saved on the session (POD-8118) is read at the hand-over: the conversation
 * plan then names the account the conversation leaves (`fromAccount`) and the model provider to
 * record. A restart whose plan names `fromAccount` must place it: a placement that fails ends
 * the command, where a plain resume goes on.
 *
 * The partition is the session (`session:<id>`), as `session.interrupt` spells it.
 */
import {
  CredentialIdField,
  HarnessAgent,
  IssueIdField,
  ResumeRef,
  SessionIdField,
} from '@podium/model'
import { z } from 'zod'
import { ConversationPlacement, ConversationPlan } from './conversation'
import { AccessField } from './session-access'
import {
  AgentInstruction,
  SessionBindingAdoptLaunchInstruction,
  SessionBindingSpawnInstruction,
  SpawnMessage,
  ToolMount,
} from './terminal'

/** Why a run was asked for: the session's end handler acts on it. */
export const SESSION_RUN_ORIGINS = [
  /** The lifecycle controller, for a desired state `running` (`wish.revision`). */
  'desired-state',
  /** A message queued for the parked session. */
  'queued-message',
  /** A direct request: a resume by conversation reference, a send that chose a model, a
   *  handoff, the credential switch. */
  'request',
  /** The first start of a new session (POD-7758): `wish.firstStart` says what it starts. */
  'first-start',
] as const
export type SessionRunOrigin = (typeof SESSION_RUN_ORIGINS)[number]

const Text = z.string().min(1).max(4096)
const PathText = z.string().min(1).max(4096)

/**
 * THE LONGEST FIRST PROMPT A WISH CARRIES, in bytes of its JSON text (POD-7758, measured against
 * the largest setup of part A: wish plus setup stays below 48 KB of the 64 KB a command may
 * carry). A longer first prompt is recorded and queued as a message, as a prompt with files is.
 */
export const FIRST_START_PROMPT_MAX_BYTES = 16 * 1024

/**
 * AN ISSUE'S WORK FOLDER AS A START PLANS IT (POD-8068): made or adopted by the daemon's one
 * work-folder function (POD-8176) as the first step of the run that starts the session, or by a
 * `worktree.ensure` for an issue that has sessions already. `create` lets the daemon make the
 * branch from `startPoint` (`HEAD` when absent): a fresh start. Without it the branch must exist
 * (an issue whose worktree was freed): a missing one is `missing-branch`, naming `commit`.
 */
export const IssueWorkFolderPlan = z.object({
  issueId: IssueIdField,
  /** The repository's path on the machine. */
  repoPath: PathText,
  path: PathText,
  branch: Text,
  create: z.object({ startPoint: Text.optional() }).optional(),
  /** The commit the branch was last known at, named in a `missing-branch` failure. */
  commit: z.string().min(1).max(128).optional(),
})
export type IssueWorkFolderPlan = z.infer<typeof IssueWorkFolderPlan>

/** The issue columns a start writes and the end of its work folder may put back (POD-8068). */
export const IssueWorktreeColumns = z.object({
  worktreePath: z.string().max(4096).nullable(),
  /** `worktree_pending_since`: set while the folder at `worktreePath` is planned, not made. */
  pendingSince: z.string().max(64).nullable(),
  branch: z.string().max(1024).nullable(),
  machineId: z.string().max(256).nullable(),
  repoPath: z.string().max(4096),
  stage: z.string().max(64),
})
export type IssueWorktreeColumns = z.infer<typeof IssueWorktreeColumns>

/**
 * WHAT A START DID TO ITS ISSUE (POD-8068): the columns as they were (`before`) and as this start
 * wrote them (`wrote`). The end handler of the command that makes the folder writes the issue
 * from these: each column only while it still holds its `wrote` value. Equal for a run that
 * wrote nothing at its start (a resume).
 */
export const IssueWorktreeWrite = z.object({
  issueId: IssueIdField,
  before: IssueWorktreeColumns,
  wrote: IssueWorktreeColumns,
  /**
   * The issue's own start wrote these (stage, branch, machine): a failure before the folder was
   * made may put them back. Absent: an added session, a resume or an ensure, which keep them.
   */
  issueStart: z.literal(true).optional(),
})
export type IssueWorktreeWrite = z.infer<typeof IssueWorktreeWrite>

/**
 * What a first start starts (POD-7758), fixed when the row and its command are written. The
 * secret and the instructions are not here: they come by the start material, from the row.
 */
export const SessionRunFirstStart = z.object({
  /** The binding authored at the session's birth (never a relaunch). */
  binding: SessionBindingSpawnInstruction,
  /** The launch selection: model and effort, and the owner's model defaults of that moment. */
  model: z.string().min(1).max(256).optional(),
  effort: z.string().min(1).max(64).optional(),
  subagentModel: z.string().min(1).max(256).optional(),
  seedCliTheme: z.boolean().optional(),
  /** The driver the start asked for, or the one its credential requires. */
  requestedDriverId: z.string().min(1).max(256).optional(),
  /** A sign-in pane: the harness whose login it runs. */
  loginHarness: HarnessAgent.optional(),
  /** A sign-in pane's home: the credential it is for and the daemon's home id. No secret. */
  loginHome: z
    .object({ credentialId: CredentialIdField, homeId: z.string().min(1).max(256) })
    .optional(),
  /** A session made for a conversation no row held (a resume by conversation reference). */
  resume: ResumeRef.optional(),
  /**
   * The first prompt, when the agent takes it as a program argument and its JSON text is at most
   * {@link FIRST_START_PROMPT_MAX_BYTES}. Checked by the server, which knows the limit's reason;
   * the schema bounds only the body as a whole.
   */
  initialPrompt: z.string().min(1).optional(),
  /** The workflow revision whose instructions the session starts with (not on the row). */
  workflowRevisionId: z.string().min(1).max(256).optional(),
  /** An issue session's work folder (POD-8068): made or adopted before the process starts. */
  workFolder: IssueWorkFolderPlan.optional(),
})
export type SessionRunFirstStart = z.infer<typeof SessionRunFirstStart>

/** The reason a restart ends with when the daemon finds a turn running: nothing was touched. */
export const SESSION_RUN_IN_TURN = 'in-turn'

/** The part of the body fixed when the command is created. */
export const SessionRunWish = z.object({
  origin: z.enum(SESSION_RUN_ORIGINS),
  /** The desired-state revision this run serves, when the controller created it. */
  revision: z.number().int().positive().optional(),
  /** The binding a handoff already adopted on this machine; no work folder is prepared. */
  adoptedBinding: SessionBindingAdoptLaunchInstruction.optional(),
  /** The model, effort and force flag a send chose for this wake. */
  model: z.string().min(1).max(256).optional(),
  effort: z.string().min(1).max(64).optional(),
  forceUnknownModel: z.boolean().optional(),
  /** A first start (POD-7758): the new row's start. */
  firstStart: SessionRunFirstStart.optional(),
  /** A restart (POD-7759): a process may run for this session; stop it first. */
  replace: z.literal(true).optional(),
  /** What the start wrote to its issue, for the end of its work folder (POD-8068). */
  issueWorktree: IssueWorktreeWrite.optional(),
  /**
   * This run follows a branch transfer (POD-8071): a `missing-branch` end is final, and no second
   * transfer is started for it. The loop guard: at most one transfer per start.
   */
  afterTransfer: z.literal(true).optional(),
})
export type SessionRunWish = z.infer<typeof SessionRunWish>

/**
 * The process start, as the old `spawn` frame carried it, without a login pane's harness and the
 * environment: the secret and the instructions come by the server call at process start, and a
 * first start's prompt and sign-in fields are its wish's.
 */
export const SessionRunSpawn = SpawnMessage.omit({
  type: true,
  env: true,
  loginHarness: true,
})
export type SessionRunSpawn = z.infer<typeof SessionRunSpawn>

/** The credential the session runs on, by NAME: never a secret. */
export const SessionRunCredential = z.object({
  /** `null`: the harness's own login. */
  credentialId: z.string().min(1).max(256).nullable(),
  delivery: z.enum(['env', 'home']).optional(),
  homeId: z.string().min(1).max(256).optional(),
})
export type SessionRunCredential = z.infer<typeof SessionRunCredential>

/**
 * THE WORK FOLDER, as the server's stored data names it on this machine. The daemon, under the
 * repository's lock (POD-8176): the path is a worktree of the repository on `branch`: use it.
 * A worktree on another branch, or a folder that is not a worktree, is `path-in-use` and is
 * never adopted. Else add a worktree for the existing branch. Else create the fallback branch
 * from the first start point that exists (attach it when that branch exists already). Else the
 * command fails with a named `reason` (`WORK_FOLDER_FAILURE_REASONS`).
 */
export const SessionRunWorkFolderPlan = z.object({
  issueId: IssueIdField,
  /** The repository's path on this machine. */
  repoPath: PathText,
  path: PathText,
  branch: Text,
  fallback: z.object({
    branch: Text,
    path: PathText,
    /** In order: the parent branch (`refs/heads/<parent>`), then `HEAD`. */
    startPoints: z.array(Text).min(1).max(4),
  }),
})
export type SessionRunWorkFolderPlan = z.infer<typeof SessionRunWorkFolderPlan>

/** Where the conversation goes before the resume; the folder is the work folder's. */
export const SessionRunConversationPlan = ConversationPlan
export type SessionRunConversationPlan = z.infer<typeof SessionRunConversationPlan>

/** The part of the body the server adds once, when it hands the command over. */
export const SessionRunSetup = z.object({
  /** Optional, best effort. Only a version travels in a command, never personal files. */
  sandboxSetupVersion: z.number().int().positive().optional(),
  spawn: SessionRunSpawn,
  credential: SessionRunCredential,
  workFolder: SessionRunWorkFolderPlan.optional(),
  /**
   * Where the process starts when its folder does not exist on the machine (POD-8837), in
   * order: the daemon takes the first that exists, else its home folder. A session always runs
   * again; the folder it ran in is reported back as the run's `cwd`.
   */
  fallbackFolders: z.array(PathText).max(4).optional(),
  /** A resume's issue columns at the hand-over, for the end of its work folder (POD-8068). */
  issueWorktree: IssueWorktreeWrite.optional(),
  conversation: SessionRunConversationPlan.optional(),
  /**
   * The status the row had before the hand-over made it `starting`. Absent for a first start:
   * the row was `starting` from its creation, and the hand-over writes no status.
   */
  priorStatus: z.enum(['hibernated', 'exited', 'live', 'starting']).optional(),
  /**
   * The row was not parked at the hand-over (another start was on its way, or the process ran):
   * the row was not written and nothing is fenced. The daemon starts nothing; it reports the
   * process it holds, or fails.
   */
  attachOnly: z.literal(true).optional(),
  /** The model this wake forced past the catalog, for the server's `agent.model_forced`. */
  forcedModel: z.string().min(1).max(256).optional(),
})
export type SessionRunSetup = z.infer<typeof SessionRunSetup>

/** The body of a `session.run` command. `setup` is absent until the hand-over. */
export const SessionRunCommandBody = z.object({
  sessionId: SessionIdField,
  wish: SessionRunWish,
  setup: SessionRunSetup.optional(),
})
export type SessionRunCommandBody = z.infer<typeof SessionRunCommandBody>

/** The steps of a run, named in a failed result. */
export const SESSION_RUN_STEPS = [
  'work-folder',
  'conversation',
  'start-material',
  'start',
  'bound',
  /** A restart's stop of the old process (POD-7759). */
  'stop',
] as const
export type SessionRunStep = (typeof SESSION_RUN_STEPS)[number]

/**
 * WHY A WORK FOLDER WAS NOT MADE (POD-8176), named in a failed run's result beside
 * `step: 'work-folder'`. The daemon's one work-folder function decides them:
 * - `missing-repository`: the plan's repository is not a git repository on this machine;
 * - `path-in-use`: the path is a worktree on another branch, or a folder that is not a worktree
 *   of the repository (never adopted, never touched);
 * - `missing-parent-branch`: none of the start points of a new branch exists;
 * - `missing-branch`: the branch is gone and the plan may not make it;
 * - `branch-in-use`: git refuses the branch because another worktree has it checked out;
 * - `git-locked`: a git lock file stayed through the retries (the detail names it; it is never
 *   deleted);
 * - `repo-busy`: another command held the repository for longer than the wait (60 s);
 * - `git-failed`: git failed otherwise (its last 32 KB of output are in the detail).
 */
export const WORK_FOLDER_FAILURE_REASONS = [
  'missing-repository',
  'path-in-use',
  'missing-parent-branch',
  'missing-branch',
  'branch-in-use',
  'git-locked',
  'repo-busy',
  'git-failed',
] as const
export type WorkFolderFailureReason = (typeof WORK_FOLDER_FAILURE_REASONS)[number]

/** What a work-folder failure is about. No file contents, only names and git's own words. */
export const WorkFolderFailureDetail = z.object({
  issueId: z.string().max(256).optional(),
  repoPath: z.string().max(4096).optional(),
  path: z.string().max(4096).optional(),
  branch: z.string().max(4096).optional(),
  /** `path-in-use`: the branch the worktree at the path is on; absent for a detached HEAD. */
  foundBranch: z.string().max(4096).optional(),
  /** `missing-parent-branch`: the start points that were tried. */
  startPoints: z.array(z.string().max(4096)).max(8).optional(),
  /** `missing-branch`: the commit the branch was last known at, when the plan names one. */
  commit: z.string().max(128).optional(),
  /** `git-locked`: the lock file git named. */
  lockFile: z.string().max(4096).optional(),
  /** Git's output, its last 32 KB. */
  output: z
    .string()
    .max(40 * 1024)
    .optional(),
  truncated: z.literal(true).optional(),
})
export type WorkFolderFailureDetail = z.infer<typeof WorkFolderFailureDetail>

/** The result of a `session.run` command. No secret and no instruction text. */
export const SessionRunCommandResult = z.object({
  /** The folder the process runs in. */
  cwd: z.string().max(4096).optional(),
  /** The daemon already held the session with a running process: nothing was started. */
  already: z.literal(true).optional(),
  workFolder: z
    .object({
      path: z.string().max(4096),
      branch: z.string().max(4096),
      /** A worktree was added (false: an existing one was used or adopted). */
      created: z.boolean(),
      /** The commit it is at: what a new branch was cut from (POD-9345). */
      commit: z.string().max(128).optional(),
      /** For the fallback: the branch that was asked for, and Git's reason. */
      requestedBranch: z.string().max(4096).optional(),
      fallbackReason: z.string().max(4096).optional(),
    })
    .optional(),
  conversation: z
    .object({
      placed: ConversationPlacement.optional(),
      droppedReasoning: z.boolean().optional(),
      error: z.string().max(4096).optional(),
    })
    .optional(),
  /** A failed run: the step that failed. */
  step: z.enum(SESSION_RUN_STEPS).optional(),
  /** A failed work-folder step (POD-8176): why, by name. */
  reason: z.enum(WORK_FOLDER_FAILURE_REASONS).optional(),
  /** A failed work-folder step: what the reason is about. */
  detail: WorkFolderFailureDetail.optional(),
  /** A failed run: whether this daemon holds the session (from step d on it does). */
  held: z.boolean().optional(),
  /**
   * A restart (POD-7759): whether the old process was stopped (or none ran). `false` or absent:
   * nothing was touched, and the old process still runs.
   */
  oldStopped: z.boolean().optional(),
})
export type SessionRunCommandResult = z.infer<typeof SessionRunCommandResult>

/**
 * daemon → server, a SERVER CALL (not saved): the start material of a `session.run` command,
 * asked at process start. Sent again after a reconnect until it is answered.
 */
export const SessionStartMaterialRequestMessage = z.object({
  type: z.literal('sessionStartMaterialRequest'),
  requestId: z.string().min(1).max(128),
  commandId: z.string().min(1).max(512),
  sessionId: SessionIdField,
  /** The folder the process starts in (step a's). */
  cwd: z.string().min(1).max(4096),
})
export type SessionStartMaterialRequestMessage = z.infer<typeof SessionStartMaterialRequestMessage>

/**
 * server → daemon: the answer. `ok: false` with the server's reason ends the command `failed`.
 * Carries the session's secret: listed in `ACCESS_CARRYING_CONTROL_TYPES`, never logged. For a
 * first start of a sign-in pane, `access` names the home its login goes into and no secret.
 */
export const SessionStartMaterialMessage = z.object({
  type: z.literal('sessionStartMaterial'),
  /** Only on a live sandbox link. Never part of the durable command. */
  projectResumePending: z.literal(true).optional(),
  projectEnv: z.record(z.string(), z.string()).optional(),
  setupNotice: z.string().max(4200).optional(),
  requestId: z.string().min(1).max(128),
  ok: z.boolean(),
  reason: z.string().max(2000).optional(),
  access: AccessField.optional(),
  instructions: z.array(AgentInstruction).optional(),
  /** The session's tool mounts for this process start (POD-7776); headers can hold a secret. */
  toolMounts: z.array(ToolMount).max(16).optional(),
})
export type SessionStartMaterialMessage = z.infer<typeof SessionStartMaterialMessage>
