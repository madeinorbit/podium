/**
 * THE DAEMON'S HALF OF A LAUNCH'S TERMS (POD-6858, docs/design/
 * harness-session-posture.md §4.4–4.7).
 *
 * Product code says what Podium needs of a session (`SessionPosture`); each
 * adapter says how its harness makes that true. What sits between them is
 * here, on the harness's own machine:
 *
 * - {@link podiumGrantsFor}: Podium's standing facts for one session (the
 *   Podium CLI, the session's own uploads folder, Podium's MCP servers).
 * - {@link launchFoldersFor} and {@link postureRequestFor}: the rest of the
 *   request an adapter's posture section answers.
 * - {@link prepareLaunch}: the generic steps every process-creating
 *   function runs once, after `harnessCommand` applied the terms and before
 *   the process starts: write the launch's files, apply its home edits,
 *   record which installation the session now runs (managed installs §6.2),
 *   and return what could not be met. None of them names a harness.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  AppliedTerms,
  BoundCommand,
  HarnessContext,
  HarnessInstallation,
  LaunchFile,
  LaunchFolders,
  LaunchMode,
  PodiumGrants,
  PostureRequest,
  UnmetRequirement,
} from '@podium/harness'
import type { SessionSpec } from '@podium/harness/driver/host'
import { InstallLedger } from '@podium/harness/inventory'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import {
  applyHomeEdits,
  type HomeEditPorts,
  type HomeEditRecorder,
  nodeHomeEditPorts,
} from './harness-home-edits.js'
import type { SessionInstallRecords } from './session-installs.js'
import { sessionUploadsDir } from './session-uploads.js'
import { gitWorktree } from './worktree-resolve.js'

const log = createLogger('daemon:session-posture')

/** The Podium CLI's name, as a harness rule names the command. */
export const PODIUM_CLI_NAME = 'podium'

/**
 * Podium's standing facts for one session (§4.4), over the session's harness
 * context (`where.stateRoot` is the state root whose `uploads` folder holds
 * staged attachments).
 *
 * - `podiumCli`: the CLI `harnessChildEnv` puts first on the child's PATH,
 *   the context's `PODIUM_CLI_PATH`. Without one, the child resolves `podium`
 *   on its PATH, so the path is that bare name.
 * - `uploadsDir`: this session's own folder under the state root's
 *   `uploads`, where chat attachments are staged. Never the parent folder,
 *   never another session's.
 * - `mcpServers`: the server names the spec's MCP configuration declares.
 */
export function podiumGrantsFor(
  where: { readonly stateRoot: string },
  sessionId: SessionId | string,
  spec: Pick<SessionSpec, 'mcpServers'>,
  context: Pick<HarnessContext, 'env'>,
): PodiumGrants {
  const cliPath = context.env.PODIUM_CLI_PATH?.trim()
  return {
    podiumCli: { name: PODIUM_CLI_NAME, path: cliPath || PODIUM_CLI_NAME },
    uploadsDir: sessionUploadsDir(sessionId, where.stateRoot),
    mcpServers: mcpServerNames(spec.mcpServers),
  }
}

/** The server names an MCP configuration declares; none when it declares none or cannot be read. */
export function mcpServerNames(
  mcp: SessionSpec['mcpServers'],
  readConfig: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): string[] {
  if (!mcp.supported) return []
  let text: string
  try {
    text = mcp.value.transport === 'inline' ? mcp.value.config : readConfig(mcp.value.path)
  } catch (err) {
    log.warn('could not read the session MCP config for its grants', { err })
    return []
  }
  try {
    const parsed = JSON.parse(text) as { mcpServers?: unknown }
    const servers = parsed?.mcpServers
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return []
    return Object.keys(servers).sort()
  } catch {
    return []
  }
}

/**
 * A session's launch folders: its runtime folder for generated config (the
 * same per-session folder the terminal launch writes its instruction files
 * in) and, when the working folder is a linked worktree, the main checkout
 * that owns its git dir. A folder that is not a worktree has no `repoRoot`.
 */
export async function launchFoldersFor(
  input: { settingsDir: string; sessionId: SessionId | string; workdir: string },
  resolveWorktree: typeof gitWorktree = gitWorktree,
): Promise<LaunchFolders> {
  const runtimeDir = sessionRuntimeDir(input.settingsDir, input.sessionId)
  const repoRoot = await repoRootOf(input.workdir, resolveWorktree)
  return repoRoot !== undefined ? { runtimeDir, repoRoot } : { runtimeDir }
}

/** The main checkout that owns `workdir`'s git dir, when `workdir` is a
 *  linked worktree; `undefined` for any other folder. */
export async function repoRootOf(
  workdir: string,
  resolveWorktree: typeof gitWorktree = gitWorktree,
): Promise<string | undefined> {
  const info = await resolveWorktree(workdir).catch(() => null)
  return info?.kind === 'worktree' && info.repoRoot ? info.repoRoot : undefined
}

/** The session-scoped folder for a launch's generated files. */
export function sessionRuntimeDir(settingsDir: string, sessionId: SessionId | string): string {
  return join(settingsDir, 'session-instructions', sessionId)
}

/** The request an adapter's posture section answers, for one launch. */
export function postureRequestFor(input: {
  mode: LaunchMode
  spec: Pick<SessionSpec, 'posture' | 'grants' | 'workdir'>
  context: HarnessContext
  runtimeDir: string
  repoRoot?: string
}): PostureRequest {
  return {
    mode: input.mode,
    posture: input.spec.posture,
    grants: input.spec.grants,
    workdir: input.spec.workdir,
    runtimeDir: input.runtimeDir,
    ...(input.repoRoot !== undefined ? { repoRoot: input.repoRoot } : {}),
    context: input.context,
  }
}

/** The launch posture a terminal launch is handed: the request without its
 *  mode (the site's) and its context (the launch's own). */
export function launchPosturePart(
  spec: Pick<SessionSpec, 'posture' | 'grants' | 'workdir'>,
  folders: LaunchFolders,
): Omit<PostureRequest, 'mode' | 'context'> {
  return {
    posture: spec.posture,
    grants: spec.grants,
    workdir: spec.workdir,
    runtimeDir: folders.runtimeDir,
    ...(folders.repoRoot !== undefined ? { repoRoot: folders.repoRoot } : {}),
  }
}

/** What {@link prepareLaunch} touches. */
export interface PrepareLaunchPorts {
  /** Write one launch file, creating its folder; folder and file are private
   *  (0700, 0600; see {@link writePrivateLaunchFile}). */
  writeLaunchFile(file: LaunchFile): Promise<void>
  /** The home-edit mechanism's file access. */
  homeEdits: HomeEditPorts
  /** Persist a changed personal-home value; opened only when a write was applied. */
  recordHomeEdit?: HomeEditRecorder['record']
  /** Record the installation a session's process starts on (managed installs §6.2). */
  recordSessionInstall?: SessionInstallRecords['record']
  log(message: string, fields: Record<string, unknown>): void
}

/**
 * Whom a launch's process serves (managed installs §6.2): a session, whose
 * row in the install ledger then names the installation the process runs, or
 * nothing, said in words. Every launch site states it, as it states its terms.
 */
export type LaunchServes = { readonly session: SessionId } | { readonly noSession: string }

/**
 * WRITE ONE LAUNCH FILE OWNER-ONLY (POD-7896). Launch files hold what a
 * harness reads at start, Claude's MCP servers with their tokens among them,
 * so they live in a folder only this user can enter: created 0700, and an
 * existing folder tightened to 0700. A folder that is a symlink or belongs to
 * another user is refused. The file is created exclusive (0600) under a fresh
 * name and renamed into place, so a file or symlink already at the path is
 * replaced, never written through or left with a wider mode. The folder (the
 * session's runtime folder) is removed when the session ends.
 */
export async function writePrivateLaunchFile(path: string, contents: string): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const folder = await lstat(dir)
  if (!folder.isDirectory()) throw new Error(`launch folder ${dir} is not a folder`)
  const uid = process.getuid?.()
  if (uid !== undefined && folder.uid !== uid) {
    throw new Error(`launch folder ${dir} belongs to another user`)
  }
  if ((folder.mode & 0o077) !== 0) await chmod(dir, 0o700)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } catch (err) {
    await rm(temporary, { force: true }).catch(() => {})
    throw err
  }
}

/** The real filesystem, logging through the daemon's logger with `context`
 *  (the session, the launch) on every line. `sessionInstalls` is the daemon's
 *  session rows (`ctx.sessionInstalls`); without it nothing is recorded. */
export function nodePrepareLaunchPorts(
  context: Record<string, unknown> = {},
  sessionInstalls?: Pick<SessionInstallRecords, 'record'>,
): PrepareLaunchPorts {
  const info = (message: string, fields: Record<string, unknown>) =>
    log.info(message, { ...context, ...fields })
  return {
    writeLaunchFile: (file) => writePrivateLaunchFile(file.path, file.contents),
    homeEdits: nodeHomeEditPorts(info),
    recordHomeEdit(record) {
      const ledger = InstallLedger.open()
      try {
        ledger.recordHomeEdit(record)
      } finally {
        ledger.close()
      }
    },
    ...(sessionInstalls
      ? {
          recordSessionInstall: (sessionId: SessionId, installation: HarnessInstallation) =>
            sessionInstalls.record(sessionId, installation),
        }
      : {}),
    log: info,
  }
}

/**
 * THE GENERIC STEPS BEFORE A HARNESS PROCESS IS CREATED (§4.6).
 *
 * Writes the command's files, applies its home edits, records the
 * installation the process runs for the session it serves (managed installs
 * §6.2), and returns its applied terms with one `unmet` entry per edit that
 * could not be made, naming the requirement the edit served. A failed edit
 * never stops the launch: the session still starts, and the next launch tries
 * again. A file that cannot be written does stop it, as it always has: the
 * adapter's own launch needs that file.
 *
 * Every launch mode runs this once per process (the terminal spawn, the
 * engine start a headless turn also goes through, and the attach client), so
 * the session row is written here and nowhere else. It is written before the
 * process exists, so housekeeping can never delete a release a starting
 * process is about to run.
 */
export async function prepareLaunch(
  command: Pick<BoundCommand, 'files' | 'terms' | 'homeEditScope'> &
    Partial<Pick<BoundCommand, 'installation'>>,
  ports: PrepareLaunchPorts,
  serves: LaunchServes,
): Promise<AppliedTerms> {
  for (const file of command.files) await ports.writeLaunchFile(file)
  const scope = command.homeEditScope
  const outcomes = await applyHomeEdits(
    command.terms.homeEdits,
    ports.homeEdits,
    scope?.personal && ports.recordHomeEdit
      ? { harness: scope.harness, record: ports.recordHomeEdit }
      : undefined,
  )
  const failed: UnmetRequirement[] = []
  for (const outcome of outcomes) {
    if (outcome.status !== 'failed') continue
    failed.push({ requirement: outcome.edit.serves, reason: outcome.reason })
  }
  if ('session' in serves && command.installation)
    ports.recordSessionInstall?.(serves.session, command.installation)
  const applied: AppliedTerms = {
    homeEdits: command.terms.homeEdits,
    requestedMode: command.terms.requestedMode,
    unmet: [...command.terms.unmet, ...failed],
  }
  if (applied.requestedMode !== null || applied.unmet.length > 0) {
    ports.log('harness launch terms', {
      requestedMode: applied.requestedMode,
      unmet: applied.unmet.map((entry) => ({ ...entry })),
    })
  }
  return applied
}
