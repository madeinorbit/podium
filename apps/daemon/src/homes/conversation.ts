/**
 * PLACING A CONVERSATION FOR ANOTHER CREDENTIAL (credential management §9
 * "Switching a session to another credential", §10 "Homes"; epic plan Task 11).
 *
 * A harness keeps a conversation as a file under its configuration directory,
 * and every Podium home is such a directory. Before a session resumes on a
 * credential, this daemon makes sure the conversation is in the home it
 * resumes in, as step b of the session's `session.run` command (the plan the
 * server adds at the hand-over, `SessionRunConversationPlan`):
 *
 * - The newest copy in any home of the harness is the conversation. The default
 *   directory counts as a home (`default`).
 * - In another home: it is copied to the same path relative to the target
 *   home's state root, with its side files. The source stays as it was.
 * - When the account changes and the harness declares records that only their
 *   own account may send (Codex's encrypted reasoning, POD-6893 §3), the copy is
 *   written without them. In the same home the original is kept beside it as
 *   `<file>.before-switch-<ms>`, a name no harness reads as a conversation.
 * - Then the harness's own bookkeeping (`afterPlace`: Codex forgets the target's
 *   index row, which would otherwise win over the file).
 *
 * ON PODIUM'S SIDE (managed installs §4.3, §4.6 item 4) a credential Podium
 * passes in runs in the Podium home, not the person's folder. The server does
 * not know the machine's installs, so it names `default` with `toDelivery:
 * env`; with a managed install of the harness this daemon places the
 * conversation in the Podium home instead. A session that ran in the person's
 * folder before the managed install appeared continues from there the same
 * way, and a switch between two passed-in credentials stays in one home and
 * copies nothing.
 *
 * `default` WITHOUT A PASSED-IN CREDENTIAL is the machine's own login, and
 * where that login is the Podium home's (`ownLoginInPodiumHome`, POD-7494,
 * POD-7496) the conversation goes there too: the session on it runs there. A
 * move away from it finds the conversation there, as every home of the harness
 * is searched.
 *
 * Nothing secret is read or written: a conversation file holds no credential,
 * and the request names credentials by id only.
 */

import { copyFile, cp, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import {
  declaredValue,
  type HarnessConversationFile,
  type HarnessEnvironment,
  harnessAccount,
  manifestFor,
  withHomeScope,
} from '@podium/harness'
import { createLogger } from '@podium/logger'
import type { AgentKind, ResumeRef, SessionId } from '@podium/model'
import {
  type ConversationPlacement,
  type ConversationPlan,
  DEFAULT_HOME_ID,
  HomeHarness,
  parsePodiumHomeId,
  podiumHomeId,
} from '@podium/protocol'
import type { MachineHomeFacts } from '../control/access'
import type { DaemonContext } from '../control/context'
import { conversationResumable, type TranscriptAccountContext } from '../control/transcripts'
import { managementHomeFacts, resolveManagementAccount } from '../harness-management'
import { ownLoginInPodiumHome } from './own-login'
import { type HarnessHome, isPodiumHome } from './registry'

const log = createLogger('daemon:conversation')

/** The harness's own login: the account a `none` switch runs on. */
export const NO_CREDENTIAL = 'none'

/** What a placement needs: the run's plan without its session, and the work folder. */
export type ConversationRequest = Pick<
  ConversationPlan,
  'agentKind' | 'resume' | 'toHomeId' | 'toDelivery' | 'account' | 'fromAccount' | 'modelProvider'
> & { cwd: string }

export interface ConversationDeps {
  /** The account HOME and machine env the harness's roots resolve from. */
  account: { home: string; env: HarnessEnvironment }
  /** Podium's homes on this machine; absent: only the default directory. */
  homes?: {
    list(): readonly HarnessHome[]
    ensurePodiumHome?(harness: HomeHarness): { home: HarnessHome }
  }
  /** What the machine's installs and own logins are (§4.2). Absent: no managed install. */
  machine?: MachineHomeFacts
  now?: () => number
}

/**
 * The home a request's conversation goes to on this machine: `toHomeId`, or
 * the Podium home for a passed-in credential on Podium's side (§4.3), or for
 * the machine's own login where that is the Podium home's (§4.2).
 */
export function placementHomeId(deps: ConversationDeps, request: ConversationRequest): string {
  if (request.toHomeId !== DEFAULT_HOME_ID || !deps.machine) return request.toHomeId
  const harness = HomeHarness.safeParse(request.agentKind)
  if (!harness.success) return request.toHomeId
  const inPodiumHome =
    request.toDelivery === 'env'
      ? deps.machine.managedInstall(harness.data)
      : ownLoginInPodiumHome(harness.data, deps.machine) !== undefined
  if (!inPodiumHome) return request.toHomeId
  deps.homes?.ensurePodiumHome?.(harness.data)
  return podiumHomeId(harness.data)
}

export type ConversationPrepared =
  | {
      ok: true
      placed: ConversationPlacement
      droppedReasoning: boolean
      /** The placed file; absent for a harness that keeps conversations outside its homes. */
      path?: string
    }
  | { ok: false; error: string }

interface HomeRoot {
  homeId: string
  /** The credential the home belongs to; undefined for the default directory. */
  credentialId?: string
  stateDir: string
}

function rootsFor(kind: string, deps: ConversationDeps): HomeRoot[] {
  const account = harnessAccount(kind, deps.account.home, deps.account.env)
  const roots: HomeRoot[] = [{ homeId: DEFAULT_HOME_ID, stateDir: account.roots.state }]
  for (const home of deps.homes?.list() ?? []) {
    if (home.harness !== kind) continue
    roots.push({
      homeId: home.homeId,
      // The Podium home belongs to no one credential: every passed-in one runs there.
      ...(isPodiumHome(home) ? {} : { credentialId: home.credentialId }),
      stateDir: withHomeScope(kind, account, home.dir).roots.state,
    })
  }
  return roots
}

/** Put the conversation where a resume in `toHomeId` on `account` finds it. */
export async function prepareConversation(
  deps: ConversationDeps,
  request: ConversationRequest,
): Promise<ConversationPrepared> {
  const manifest = manifestFor(request.agentKind)
  const transcript: HarnessConversationFile | undefined = manifest
    ? declaredValue(manifest.conversationFile)
    : undefined
  if (!transcript) {
    return { ok: false, error: `${request.agentKind} does not say where its conversations are` }
  }
  // Kept outside every home (OpenCode's per-session store): a resume in the
  // target home finds it where it is.
  if (transcript.outsideHomes) return { ok: true, placed: 'in-place', droppedReasoning: false }
  const toHomeId = placementHomeId(deps, request)
  const roots = rootsFor(request.agentKind, deps)
  const target = roots.find((root) => root.homeId === toHomeId)
  if (!target) return { ok: false, error: `the home ${toHomeId} is not on this machine` }
  // A credential passed in to the Podium home runs on Podium's provider there;
  // the machine's own login in it is a sign-in like any other (POD-7496).
  const ownLogin = request.toHomeId === DEFAULT_HOME_ID && request.toDelivery !== 'env'
  const inPodiumHome = parsePodiumHomeId(toHomeId) !== null && !ownLogin

  let source: { root: HomeRoot; path: string; mtimeMs: number } | undefined
  for (const root of roots) {
    const path = await transcript.locateInHome({
      stateDir: root.stateDir,
      cwd: request.cwd,
      resumeValue: request.resume.value,
    })
    if (!path) continue
    const mtimeMs = (await stat(path)).mtimeMs
    // The newest copy is the conversation; on a tie the target's own wins.
    if (!source || mtimeMs > source.mtimeMs || (mtimeMs === source.mtimeMs && root === target)) {
      source = { root, path, mtimeMs }
    }
  }
  if (!source) return { ok: false, error: 'not-found' }

  const accountChanged =
    request.fromAccount !== undefined
      ? request.fromAccount !== request.account
      : source.root.credentialId !== undefined
        ? source.root.credentialId !== request.account
        : source.root !== target
  const carried = transcript.carryRecord
    ? await carryRecords(source.path, transcript.carryRecord, {
        accountChanged,
        ...(request.modelProvider !== undefined ? { modelProvider: request.modelProvider } : {}),
        ...(inPodiumHome ? { inPodiumHome } : {}),
      })
    : undefined

  const inPlace = source.root === target
  if (inPlace && !carried?.altered) {
    return { ok: true, placed: 'in-place', droppedReasoning: false, path: source.path }
  }
  const destination = inPlace
    ? source.path
    : join(target.stateDir, relative(source.root.stateDir, source.path))
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  if (inPlace) {
    await copyFile(source.path, `${source.path}.before-switch-${(deps.now ?? Date.now)()}`)
  }
  const temporary = `${destination}.placing-${process.pid}`
  if (carried?.altered) await writeFile(temporary, carried.text, { mode: 0o600 })
  else await copyFile(source.path, temporary)
  await rename(temporary, destination)
  if (!inPlace) {
    for (const companion of transcript.companions?.(source.path) ?? []) {
      const exists = await stat(companion).then(
        () => true,
        () => false,
      )
      if (!exists) continue
      await cp(companion, join(target.stateDir, relative(source.root.stateDir, companion)), {
        recursive: true,
        force: true,
      })
    }
  }
  await transcript.afterPlace?.({
    stateDir: target.stateDir,
    resumeValue: request.resume.value,
    path: destination,
  })
  return {
    ok: true,
    placed: inPlace ? 'rewritten' : 'copied',
    droppedReasoning: (carried?.dropped ?? 0) > 0,
    path: destination,
  }
}

/** The file's lines through `carry`: whether any changed, and how many went. */
async function carryRecords(
  path: string,
  carry: NonNullable<HarnessConversationFile['carryRecord']>,
  change: { accountChanged: boolean; modelProvider?: string; inPodiumHome?: boolean },
): Promise<{ text: string; altered: boolean; dropped: number }> {
  const lines = (await readFile(path, 'utf8')).split('\n')
  const kept: string[] = []
  let altered = false
  let dropped = 0
  for (const line of lines) {
    if (!line.trim()) {
      kept.push(line)
      continue
    }
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      kept.push(line) // not a record this rule judges: it stays as written
      continue
    }
    const next = carry(record, change)
    if (next === undefined) {
      altered = true
      dropped += 1
    } else if (next === record) {
      kept.push(line)
    } else {
      altered = true
      kept.push(JSON.stringify(next))
    }
  }
  return { text: kept.join('\n'), altered, dropped }
}

/**
 * Place a conversation on this machine for a resume in `request.toHomeId`: step b of a
 * `session.run` command (POD-7680), which asks no server for it.
 */
export async function placeConversationHere(
  ctx: DaemonContext,
  request: ConversationRequest & { sessionId: string },
): Promise<ConversationPrepared> {
  const account = await resolveManagementAccount(ctx)
  if (!account) return { ok: false, error: 'this machine has no account home' }
  const result = await prepareConversation(
    {
      account: { home: account.home, env: account.machineEnv },
      ...(ctx.homes ? { homes: ctx.homes } : {}),
      // The installs and own logins the launch reads (§4.2), so the
      // conversation lands in the home the session starts in.
      machine: managementHomeFacts(ctx, account),
    },
    request,
  )
  if (result.ok && result.placed !== 'in-place') {
    log.info('placed a conversation for another credential', {
      sessionId: request.sessionId,
      placed: result.placed,
      toHomeId: request.toHomeId,
      ...(request.toDelivery ? { toDelivery: request.toDelivery } : {}),
      droppedReasoning: result.droppedReasoning,
    })
  }
  return result
}

/** A session whose conversation is looked for: its harness, folder and native id. */
export interface ConversationSession {
  readonly sessionId: SessionId
  readonly agentKind: AgentKind
  readonly cwd: string
  readonly resume: ResumeRef
}

/**
 * Whether a resume finds the session's conversation on this machine, in ANY home of its harness
 * (POD-9290): a start places it from whichever home holds it. True for a harness that keeps no
 * such file, and where this machine cannot tell.
 *
 * IT ASKS WHETHER THERE IS A FILE, NOT WHETHER THE FILE IS WHOLE. A session that goes on after
 * Claude Code deleted its transcript might write a new one that holds only the newest messages: it
 * would pass here, and a resume would forget the rest. None of 684 files on a machine in long use
 * was like that (28 December 2026), so nothing checks for it. Such a file would show it: its first
 * message names a predecessor (`parentUuid`) that is not in the file.
 */
export async function conversationOnDisk(
  ctx: TranscriptAccountContext,
  session: ConversationSession,
): Promise<boolean> {
  const manifest = manifestFor(session.agentKind)
  const file = manifest ? declaredValue(manifest.conversationFile) : undefined
  // Grok and Cursor name no file to move between homes; their transcript lookup says it.
  if (!file) return await conversationResumable(ctx, session)
  if (file.outsideHomes) return true
  const account = await resolveManagementAccount(ctx, { wait: false })
  if (!account) return true
  const roots = rootsFor(session.agentKind, {
    account: { home: account.home, env: account.machineEnv },
    ...(ctx.homes ? { homes: ctx.homes } : {}),
  })
  for (const { stateDir } of roots) {
    const { cwd, resume } = session
    if (await file.locateInHome({ stateDir, cwd, resumeValue: resume.value })) return true
  }
  return false
}

/**
 * Why this session's harness cannot go on with its conversation, in a person's words, or
 * undefined when it can. Asked before anything ends the process that still knows it.
 */
export async function conversationGone(
  ctx: TranscriptAccountContext,
  session: ConversationSession,
): Promise<string | undefined> {
  const manifest = manifestFor(session.agentKind)
  const whenGone = manifest ? declaredValue(manifest.conversationFile)?.whenGone : undefined
  if (whenGone === undefined) return undefined
  return (await conversationOnDisk(ctx, session)) ? undefined : whenGone
}

/**
 * Where a sandbox's save finds a conversation, and puts it back (POD-9333): the newest copy in any
 * home of its harness with its side files, and the default home. A run places it from there for
 * the session's credential.
 */
export function conversationHomes(ctx: TranscriptAccountContext) {
  const rootsOf = async (agentKind: string): Promise<HomeRoot[]> => {
    const account = await resolveManagementAccount(ctx, { wait: false })
    if (!account) throw new Error('this machine has no account home')
    return rootsFor(agentKind, {
      account: { home: account.home, env: account.machineEnv },
      ...(ctx.homes ? { homes: ctx.homes } : {}),
    })
  }
  const fileOf = (agentKind: string): HarnessConversationFile | undefined => {
    const manifest = manifestFor(agentKind)
    const file = manifest ? declaredValue(manifest.conversationFile) : undefined
    return file?.outsideHomes ? undefined : file
  }
  return {
    async locate(conversation: { agentKind: string; cwd: string; resumeValue: string }) {
      const file = fileOf(conversation.agentKind)
      if (!file) return undefined
      let newest: { stateDir: string; path: string; mtimeMs: number } | undefined
      for (const { stateDir } of await rootsOf(conversation.agentKind)) {
        const { cwd, resumeValue } = conversation
        const path = await file.locateInHome({ stateDir, cwd, resumeValue })
        const mtimeMs = path ? (await stat(path).catch(() => undefined))?.mtimeMs : undefined
        if (path && mtimeMs !== undefined && (!newest || mtimeMs > newest.mtimeMs))
          newest = { stateDir, path, mtimeMs }
      }
      if (!newest) return undefined
      const beside: string[] = []
      for (const path of file.companions?.(newest.path) ?? [])
        if (await stat(path).catch(() => undefined)) beside.push(path)
      return { stateDir: newest.stateDir, paths: [newest.path, ...beside] }
    },
    async stateDir(agentKind: string): Promise<string | undefined> {
      return fileOf(agentKind) ? (await rootsOf(agentKind))[0]?.stateDir : undefined
    },
  }
}
