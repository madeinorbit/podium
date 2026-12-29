/**
 * BRINGING A MEMBER'S LOGIN TO THEIR CLOUD SANDBOX, AND KEEPING IT GOOD (POD-9336; design record
 * docs/design/cloud-sandboxes.md 3.7).
 *
 * One run asks a machine of the member for the copy (`login.sandbox-export`: never a refresh
 * token), hands it to the sandbox (`login.sandbox-install`), and in its last transaction creates
 * the run of every start that waited (`login-start.ts`) and sets its own next due time: half an
 * hour before the token ends. That due time is the only clock, and it is a row.
 *
 * - THE SANDBOX IS NOT CONNECTED (it is being made, or it sleeps): the row parks. The connect
 *   brings it back (`sandboxConnected`); nothing here wakes a sandbox.
 * - NOBODY USES THE HARNESS THERE any more: the row parks, and the next start looks again.
 * - THE COPY FAILED: three attempts (six for a sandbox that does not answer), then every waiting start fails with a sentence that names
 *   the harness, the machine and what to do. With no start waiting, a renewal tries again in five
 *   minutes: the person's machine may be back, or have renewed its token, by then.
 *
 * THE COPY lives only in this run's memory, under the rules of the login copy
 * (`login-copy-job.ts`): never in the payload, an error, a log line or a table. A daemon that
 * does not know the two kinds answers nothing, so an old one can never send a whole login.
 */
import {
  harnessDisplayName,
  harnessSandboxCopy,
  harnessSandboxLogin,
} from '@podium/harness/metadata'
import { createLogger } from '@podium/logger'
import { asMachineId, asUserId, type MachineId } from '@podium/model'
import {
  MACHINE_QUERY_KINDS as K,
  type SandboxLoginBundle,
  type SandboxLoginExportAnswer,
} from '@podium/protocol'
import type { SessionStore } from '../../store'
import type { SessionRow } from '../../store/types'
import { type JobKinds, type JobOutcome, type JobRunContext, jobKinds } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { failLoginWaits, releaseStartWaits, startsWaitingOn } from '../sessions/login-start'
import { copyIsGood, type LoginSource, loginSources } from './sandbox-login'
import {
  loginWaitId,
  SANDBOX_LOGIN,
  type SandboxLoginPayload,
  sandboxLoginKey,
} from './sandbox-login-refs'
import './login-queries'

const log = createLogger('server:machines')

export const SANDBOX_LOGIN_ATTEMPTS = 3
/** For a sandbox that does not answer: one that updates itself is away for up to a minute. */
const AWAY_ATTEMPTS = 6
/** The next copy is asked for this long before the token ends. */
export const RENEW_BEFORE_MS = 30 * 60_000
/** How soon a renewal that brought nothing newer is tried again. */
export const RENEW_RETRY_MS = 5 * 60_000
/** API keys do not end; a changed key on the person's machine is picked up daily. */
export const KEYS_AGAIN_MS = 24 * 60 * 60_000
const HOLD_MS = 45_000

type Queries = NonNullable<JobRunContext<SandboxLoginPayload>['machineQueries']>

/** Why the copy did not come, as the end of "Couldn't start: …". */
class CopyFailed extends Error {}
/** The sandbox was asked and did not answer. */
class SandboxAway extends CopyFailed {}

const ADVICE = (name: string) => `Sign in to ${name} in this sandbox, or choose another credential`

async function online(store: SessionStore, machineId: MachineId): Promise<boolean> {
  return (await store.machineLinks.of(machineId)) !== undefined
}

/** The first good copy one of the member's connected machines can give. */
async function fetchCopy(
  store: SessionStore,
  queries: Queries,
  payload: SandboxLoginPayload,
): Promise<{ bundle: SandboxLoginBundle }> {
  const name = harnessDisplayName(payload.harness)
  const sources = (
    await loginSources(store, {
      ownerUserId: asUserId(payload.ownerUserId),
      harness: payload.harness,
    })
  ).filter((source) => payload.fingerprint === source.fingerprint)
  if (sources.length === 0) {
    throw new CopyFailed(`none of your machines is signed in to ${name} any more. ${ADVICE(name)}`)
  }
  const connected: LoginSource[] = []
  for (const source of sources) if (await online(store, source.machineId)) connected.push(source)
  if (connected.length === 0) {
    const where = [...new Set(sources.map((source) => source.machineName))].join(', ')
    throw new CopyFailed(
      `your ${name} login is on ${where}, which is offline. Connect it and try again. ${ADVICE(name)}`,
    )
  }
  let why: string | undefined
  for (const source of connected) {
    let answer: SandboxLoginExportAnswer
    try {
      answer = await queries.ask(K.sandboxLoginExport, source.machineId, {
        kind: payload.harness,
        ...(payload.fingerprint ? { expectedFingerprint: payload.fingerprint } : {}),
        ...(source.homeId ? { homeId: source.homeId } : {}),
      })
    } catch (error) {
      if (!(error instanceof MachineQueryRefused)) throw error
      why ??=
        error.reason === 'unknown-kind' || error.reason === 'machine-too-old'
          ? `Podium on ${source.machineName} is too old to share a login with a sandbox. Update it and try again`
          : `${source.machineName} did not hand over your ${name} login (${error.reason}). Try again`
      continue
    }
    const { bundle } = answer
    // The server's own look, apart from the daemon's: nothing that can renew itself goes on.
    if (bundle && harnessSandboxCopy(payload.harness)?.isCopy(textOf(bundle))) return { bundle }
    why ??=
      answer.unavailable === 'expired'
        ? `your ${name} login on ${source.machineName} has to be renewed. Use ${name} there once and try again. ${ADVICE(name)}`
        : answer.unavailable === 'nothing-to-copy'
          ? `your ${name} login on ${source.machineName} cannot be shared without signing you out there. ${ADVICE(name)}`
          : `${source.machineName} is not signed in to that ${name} account any more. ${ADVICE(name)}`
  }
  throw new CopyFailed(why ?? `your ${name} login could not be read. Try again`)
}

const textOf = (bundle: SandboxLoginBundle) =>
  Buffer.from(bundle.contentBase64, 'base64').toString('utf8')

async function install(
  queries: Queries,
  target: MachineId,
  bundle: SandboxLoginBundle,
  name: string,
): Promise<'installed' | 'preserved'> {
  try {
    const answer = await queries.ask(K.sandboxLoginInstall, target, { bundle })
    if (answer.installed) return 'installed'
    if (answer.preserved) return 'preserved'
    throw new CopyFailed(`the sandbox did not take your ${name} login. Try again`)
  } catch (error) {
    if (!(error instanceof MachineQueryRefused)) throw error
    const away = ['link-lost', 'timeout', 'machine-offline'].includes(error.reason)
    throw new (away ? SandboxAway : CopyFailed)(
      `the sandbox did not take your ${name} login (${error.reason}). Try again`,
    )
  }
}

export function defineSandboxLoginJob(
  registry: JobKinds = jobKinds,
  deps: { readonly now?: () => number } = {},
) {
  const clock = deps.now ?? Date.now
  return registry.define({
    ...SANDBOX_LOGIN,
    maxItems: 1,
    holdMs: HOLD_MS,
    keepHoldAtStop: true,
    retry: { limit: AWAY_ATTEMPTS, baseMs: 1_000 },
    atLimit: 'park',
    run: async (ctx) => {
      const { payload, store } = ctx
      const queries = ctx.machineQueries
      if (!store || !queries) throw new Error('a sandbox login requires a workspace')
      const target = asMachineId(payload.targetMachineId)
      const { harness } = payload
      const name = harnessDisplayName(harness)
      const waitsOn = loginWaitId('copy', target, harness)
      const waiting = async () => await startsWaitingOn(store, target, waitsOn)

      const machine = await store.machines.getMachine(target)
      const sandbox = await store.cloudMachines.get(target)
      if (!machine || machine.revokedAt || !sandbox || sandbox.powerDesired === 'deleted') {
        const rows = await waiting()
        return await ctx.commit(
          async () => await failLoginWaits(store, rows, 'the sandbox is gone'),
          'done',
        )
      }
      if ((await store.machines.custodian(target)) !== payload.ownerUserId) return 'done'

      // The next look at this login, with what is known of it, in the run's last transaction.
      const next = async (known: SandboxLoginPayload, at: number): Promise<void> => {
        await scheduleJob(store.database, SANDBOX_LOGIN, {
          workspaceId: store.workspaceId,
          key: sandboxLoginKey(target, harness),
          payload: known,
          due: { at },
        })
      }
      const release = async (): Promise<void> =>
        await releaseStartWaits(store, target, await waiting())

      // A start that found the copy ended, while another run has just brought the next one.
      if (copyIsGood(payload, clock()) && (await waiting()).length > 0) {
        return await ctx.commit(async () => {
          await release()
          await next(payload, renewAt(payload.expiresAt, clock()))
        }, 'done')
      }
      if (!(await online(store, target))) return { park: 'the sandbox is not connected' }
      // A first copy was asked for by a start or a move; only a renewal asks who still needs it.
      if (payload.copiedAt !== undefined && !(await inUse(store, target, harness))) {
        return { park: 'no agent uses this login now' }
      }

      let bundle: SandboxLoginBundle | undefined
      try {
        bundle = (await fetchCopy(store, queries, payload)).bundle
        const outcome = await install(queries, target, bundle, name)
        const { expiresAt } = bundle
        log.info('a sandbox login ended', { targetMachineId: target, harness, status: outcome })
        // Somebody signed in inside the sandbox: that login is used, and it renews itself.
        if (outcome === 'preserved') return await ctx.commit(release, 'done')
        const { expiresAt: _ended, ...account } = payload
        const copiedAt = clock()
        const at = new Date(copiedAt).toISOString()
        const again = renewAt(expiresAt, copiedAt)
        const known: SandboxLoginPayload = {
          ...account,
          copiedAt,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        }
        return await ctx.commit(async () => {
          await recordCopy(store, payload, target, at)
          await release()
          await next(known, again)
        }, 'done')
      } catch (error) {
        // Any other error is tried again as every job's is; at the last attempt it is a reason
        // like the others, so no start waits for a copy nobody makes.
        if (!(error instanceof CopyFailed) && ctx.attempt < SANDBOX_LOGIN_ATTEMPTS) throw error
        if (ctx.signal.aborted) throw error
        const reason =
          error instanceof CopyFailed
            ? error.message
            : `your ${name} login could not be brought to the sandbox. Try again`
        const rows: SessionRow[] = await waiting()
        log.warn('a sandbox login was not brought', {
          targetMachineId: target,
          harness,
          reason,
          attempt: ctx.attempt,
        })
        if (rows.length === 0) {
          return { again: { delayMs: RENEW_RETRY_MS } } satisfies JobOutcome
        }
        if (ctx.attempt < (error instanceof SandboxAway ? AWAY_ATTEMPTS : SANDBOX_LOGIN_ATTEMPTS))
          throw error
        return await ctx.commit(
          async () => {
            if (harnessSandboxLogin(harness).runsWithoutLogin) await release()
            else await failLoginWaits(store, await waiting(), reason)
          },
          { park: reason },
        )
      } finally {
        bundle = undefined
      }
    },
  })
}

/** When the next copy is asked for. */
function renewAt(expiresAt: number | undefined, now: number): number {
  if (expiresAt === undefined) return now + KEYS_AGAIN_MS
  return Math.max(now + RENEW_RETRY_MS, expiresAt - RENEW_BEFORE_MS)
}

/** A session of the harness runs in the sandbox, starts there, or waits for this login. */
async function inUse(store: SessionStore, machineId: MachineId, harness: string): Promise<boolean> {
  return (await store.sessions.sessionsOnMachine(machineId)).some(
    (row) =>
      row.agentKind === harness &&
      (row.status === 'live' || row.status === 'starting' || !!row.startWaitsOn),
  )
}

/** The copy on the member's own list of where a login of theirs is (Settings → Credentials). */
async function recordCopy(
  store: SessionStore,
  payload: SandboxLoginPayload,
  machineId: MachineId,
  at: string,
): Promise<void> {
  const { harness, fingerprint } = payload
  if (!fingerprint) return
  const owner = asUserId(payload.ownerUserId)
  const choice = await store.nativeLogins.optInFor(owner, harness, fingerprint)
  await store.nativeLogins.recordTransfer(owner, {
    harness,
    fingerprint,
    machineId,
    outcome: 'installed',
    revision: choice?.revision ?? 0,
    at,
  })
}

export const SANDBOX_LOGIN_JOB = defineSandboxLoginJob()
