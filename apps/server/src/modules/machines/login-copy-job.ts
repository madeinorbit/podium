/**
 * COPYING A LOGIN TO ANOTHER OF ITS OWNER'S MACHINES, AS A BACKGROUND JOB (POD-8027).
 *
 * The trigger (`LoginPropagationService` in `login-propagation.ts`) decides WHICH copies are
 * wanted and schedules one row per (login, target machine). This handler makes one copy:
 *
 *  1. Read again what the trigger read: the owner's choice is still ticked, both machines are
 *     still in the owner's custody, the target still takes Podium's logins, and the target does
 *     not already hold this account (unless the payload asks for a refresh) or another one (which
 *     stays and is recorded as `preserved`). Anything changed: done, nothing copied.
 *  2. Ask the donor `login.export` for that one account, by its fingerprint.
 *  3. Read the choice and the target's custody again, then ask the target `login.install`.
 *  4. Record the outcome (`installed` or `preserved`, and what Podium placed) with the row's
 *     finish, in one transaction.
 *
 * THE LOGIN FILE lives only in this run's memory, between the export's answer and the install's
 * request. It is never in the payload, the row's last error, a log line or any table. Both queries
 * are secret kinds: they cross only a daemon link judged safe for a login file and only a private
 * pipe between server processes, and the link must have accepted the identity guard
 * (`login-queries.ts`). This process never holds a daemon link: each question goes to the
 * process that holds the machine's link, through the machine query relay.
 *
 * AGAIN LATER. A refusal that may pass (`machine-offline`, `unsafe-link`, `timeout`, `link-lost`,
 * `busy`, a `failed` on the machine) or a copy the target refused throws, so the row backs off
 * (1 s, then 2 s) and ends after three attempts: it is parked with the reason as text. A new
 * trigger for the same login and machine brings a parked row back with fresh attempts. A refusal
 * that cannot pass by waiting (`machine-too-old`, `unknown-kind` and the like: the daemon must be
 * upgraded) ends the row at once and is logged; the next trigger after the upgrade schedules it.
 *
 * WHAT A CRASH DOES. The row's hold is the claim, so one copy of a login to one machine runs at a
 * time across every server process. A holder that dies leaves the row held until its hold lapses;
 * the next claim starts again from step 1. An orderly stop keeps the hold too
 * (`keepHoldAtStop`): an install may still be on its way to the machine. A repeat is harmless: the
 * daemon installs only that account, keeps a different one, and refuses a stale copy.
 */

import { harnessAccepts, harnessPortableCredential } from '@podium/harness/metadata'
import { createLogger } from '@podium/logger'
import { asMachineId, asUserId, type MachineId, type UserId } from '@podium/model'
import {
  MACHINE_QUERY_KINDS as K,
  type MachineQueryReason,
  type PortableCredentialBundle,
  type QueryAnswer,
} from '@podium/protocol'
import type { SessionStore } from '../../store'
import type { NativeLoginOptIn } from '../../store/native-logins'
import { type JobKinds, type JobRunContext, jobKinds } from '../jobs/kinds'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { LOGIN_COPY, type LoginCopyPayload, recordTransfer } from './login-copy-refs'
import './login-queries'

export { LOGIN_COPY, type LoginCopyPayload, loginCopyKey } from './login-copy-refs'

const log = createLogger('server:machines')

/** Attempts before the row ends, parked with its reason (today's numbers). */
export const LOGIN_PROPAGATION_MAX_ATTEMPTS = 3
/** The first backoff; it doubles after each failed attempt. */
export const LOGIN_PROPAGATION_INITIAL_BACKOFF_MS = 1_000
/**
 * How long exported login bytes may wait before they are installed. An older transfer is stale
 * and refused: the owner's choice, custody or the logins on either machine may have changed.
 */
export const LOGIN_TRANSFER_MAX_AGE_MS = 30_000
/**
 * The hold: both questions within their limits (15 s each, plus the relay's 2 s), with room.
 * A run that is still going when it lapses is stopped.
 */
export const LOGIN_COPY_HOLD_MS = 45_000

/** Refusals that may pass by waiting: the run ends with "again later". */
const AGAIN_LATER: ReadonlySet<MachineQueryReason> = new Set<MachineQueryReason>([
  'machine-offline',
  'unsafe-link',
  'timeout',
  'link-lost',
  'busy',
  'workspace-rate-limited',
  'cancelled',
  'failed',
])

/** What one run decided. */
export type LoginCopyOutcome =
  | { readonly status: 'installed'; readonly donorMachineId: MachineId }
  | { readonly status: 'preserved'; readonly reason: string }
  | { readonly status: 'skipped'; readonly reason: string }

export interface LoginCopyDeps {
  readonly now?: () => number
}

/** Is the owner's choice for this login still ticked? The choice read, or `undefined`. */
async function tickedChoice(
  store: SessionStore,
  payload: LoginCopyPayload,
): Promise<NativeLoginOptIn | undefined> {
  const choice = await store.nativeLogins.optInFor(
    asUserId(payload.ownerUserId),
    payload.harness,
    payload.fingerprint,
  )
  return choice?.enabled === true ? choice : undefined
}

/** Why the target may not receive this copy now, if it may not. */
async function targetRefusal(store: SessionStore, payload: LoginCopyPayload, prefix = '') {
  const target = await store.machines.getMachine(payload.targetMachineId)
  if (!target || target.revokedAt) return `${prefix}the target is gone`
  if ((await store.machines.custodian(payload.targetMachineId)) !== payload.ownerUserId) {
    return `${prefix}the target owner changed`
  }
  if (target.podiumManaged === false) return `${prefix}target keeps its own logins`
  if (await store.cloudMachines.get(payload.targetMachineId as MachineId)) {
    return `${prefix}a sandbox never gets a whole login`
  }
  return undefined
}

/** A refusal of one of the two questions: thrown for "again later", or the row ends. */
function refused(step: 'export' | 'install', machineId: string, error: MachineQueryRefused) {
  const reason = `login ${step} on ${machineId} refused: ${error.reason}${
    error.message && error.message !== error.reason ? ` (${error.message})` : ''
  }`
  if (AGAIN_LATER.has(error.reason)) return new Error(reason)
  log.warn('a login copy ended: the machine cannot take part', {
    step,
    machineId,
    reason: error.reason,
  })
  return { status: 'skipped', reason } as const
}

/**
 * One copy, without the row's finish: the outcome, or a throw for "again later". The writes it
 * needs (the outcome's record) are returned as `record`, for the caller's last transaction.
 */
export async function copyLogin(
  store: SessionStore,
  queries: NonNullable<JobRunContext<LoginCopyPayload>['machineQueries']>,
  payload: LoginCopyPayload,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<{ outcome: LoginCopyOutcome; record?: () => Promise<void> }> {
  const owner = asUserId(payload.ownerUserId)
  const donor = asMachineId(payload.donorMachineId)
  const targetId = asMachineId(payload.targetMachineId)
  const harness = payload.harness
  if (!harnessPortableCredential(harness)) {
    return { outcome: { status: 'skipped', reason: 'harness has no portable credential' } }
  }

  // 1. WHAT THE TRIGGER READ, read again.
  const choice = await tickedChoice(store, payload)
  if (!choice) return { outcome: { status: 'skipped', reason: 'the login was unticked' } }
  const targetUnfit = await targetRefusal(store, payload)
  if (targetUnfit) return { outcome: { status: 'skipped', reason: targetUnfit } }
  if ((await store.machines.custodian(donor)) !== owner) {
    return { outcome: { status: 'skipped', reason: 'donor owner changed' } }
  }
  const targetLogin = (await store.machines.getMachine(targetId))?.inventory?.agents.find(
    (agent) => agent.kind === harness,
  )?.login
  if (targetLogin?.state === 'in') {
    if (targetLogin.identity?.fingerprint !== payload.fingerprint) {
      return {
        outcome: { status: 'preserved', reason: 'the target holds a different login, which stays' },
        record: () => recordTransfer(store, owner, choice, targetId, 'preserved', now),
      }
    }
    if (!payload.refresh) {
      return { outcome: { status: 'skipped', reason: 'the same account is already installed' } }
    }
  }

  // 2. EXPORT, from the donor, only as the ticked account.
  if (signal.aborted) throw new Error('the login copy stopped before its export')
  const readAt = now()
  let bundle: PortableCredentialBundle | undefined
  try {
    const exported = await queries.ask(K.loginExport, donor, {
      kinds: [harness],
      expectedFingerprint: payload.fingerprint,
    })
    bundle = exported.bundles.find((candidate) => candidate.kind === harness)
  } catch (error) {
    if (!(error instanceof MachineQueryRefused)) throw error
    const end = refused('export', donor, error)
    if (end instanceof Error) throw end
    return { outcome: end }
  }
  if (!bundle) throw new Error(`donor credential unavailable on ${donor}`)

  // 3. INSTALL, after reading the choice and the target's custody again. A transfer that
  //    outlived either, or its age limit, is stale.
  if (now() - readAt > LOGIN_TRANSFER_MAX_AGE_MS) {
    return { outcome: { status: 'skipped', reason: 'stale transfer refused: it waited too long' } }
  }
  const still = await tickedChoice(store, payload)
  if (still?.revision !== choice.revision) {
    return { outcome: { status: 'skipped', reason: 'stale transfer refused: the choice changed' } }
  }
  const stale = await targetRefusal(store, payload, 'stale transfer refused: ')
  if (stale) return { outcome: { status: 'skipped', reason: stale } }
  if (signal.aborted) throw new Error('the login copy stopped before its install')
  let installed: QueryAnswer<typeof K.loginInstall>
  try {
    installed = await queries.ask(K.loginInstall, targetId, {
      bundles: [bundle],
      expectedFingerprint: payload.fingerprint,
    })
  } catch (error) {
    if (!(error instanceof MachineQueryRefused)) throw error
    const end = refused('install', targetId, error)
    if (end instanceof Error) throw end
    return { outcome: end }
  } finally {
    bundle = undefined
  }
  if (installed.preserved?.includes(harness)) {
    return {
      outcome: {
        status: 'preserved',
        reason: 'the target holds a different login, which was kept',
      },
      record: () => recordTransfer(store, owner, choice, targetId, 'preserved', now),
    }
  }
  if (!installed.installed.includes(harness)) {
    throw new Error(`target ${targetId} refused the login copy`)
  }
  return {
    outcome: { status: 'installed', donorMachineId: donor },
    record: async () => {
      await recordTransfer(store, owner, choice, targetId, 'installed', now)
      await recordPlacement(store, owner, payload, targetId)
    },
  }
}

/**
 * What Podium placed on the target, for the owner's credential that names this login
 * (credential management §8 "cleanup"): removing that credential removes the copied file again.
 * A login no credential names places nothing.
 */
async function recordPlacement(
  store: SessionStore,
  ownerUserId: UserId,
  payload: LoginCopyPayload,
  machineId: MachineId,
): Promise<void> {
  const homeTypes = harnessAccepts(payload.harness).filter((line) => line.deliver.kind === 'home')
  for (const line of homeTypes) {
    const credential = await store.credentials.findByIdentity({
      ownerUserId,
      type: line.type,
      fingerprint: payload.fingerprint,
    })
    if (!credential) continue
    await store.credentials.recordPlacement({
      credentialId: credential.id,
      machineId,
      kind: 'propagated-file',
    })
  }
}

export function defineLoginCopyJob(registry: JobKinds = jobKinds, deps: LoginCopyDeps = {}) {
  const now = deps.now ?? Date.now
  return registry.define({
    ...LOGIN_COPY,
    maxItems: 1,
    holdMs: LOGIN_COPY_HOLD_MS,
    keepHoldAtStop: true,
    retry: {
      limit: LOGIN_PROPAGATION_MAX_ATTEMPTS,
      baseMs: LOGIN_PROPAGATION_INITIAL_BACKOFF_MS,
    },
    atLimit: 'park',
    run: async (ctx) => {
      const store = ctx.store
      const queries = ctx.machineQueries
      if (!store || !queries) throw new Error('a login copy requires a workspace')
      const { outcome, record } = await copyLogin(store, queries, ctx.payload, ctx.signal, now)
      log.info('a login copy ended', {
        targetMachineId: ctx.payload.targetMachineId,
        donorMachineId: ctx.payload.donorMachineId,
        harness: ctx.payload.harness,
        status: outcome.status,
        ...('reason' in outcome ? { reason: outcome.reason } : {}),
        attempt: ctx.attempt,
      })
      if (record === undefined) return 'done'
      await ctx.commit(record, 'done')
      return undefined
    },
  })
}

export const LOGIN_COPY_JOB = defineLoginCopyJob()
