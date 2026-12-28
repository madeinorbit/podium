/**
 * WHICH LOGIN A SESSION IN A CLOUD SANDBOX STARTS ON (POD-9336; design record
 * docs/design/cloud-sandboxes.md 3.7). Decided from stored rows only, by any server process.
 *
 * The order, first answer wins:
 *  1. the credential the start names, else the member's default for the harness (both chosen
 *     before this file is asked, `launch-config.ts`); a vault credential is handed to the session
 *     at its start and needs nothing here;
 *  2. a login that is in the sandbox already: a sign-in made there, or a copy that is still good;
 *  3. the member's one subscription in the vault ({@link sandboxSubscription});
 *  4. a copy of the member's login on one of their machines, by the harness's own rule
 *     (`sandboxLogin`): the access token without the refresh token, or the API keys;
 *  5. nothing: the start waits for a sign-in in the sandbox and says so.
 *
 * A PAID KEY IS NEVER PICKED for a member who chose none: that would start billing them. A
 * member with several accounts is asked to choose: Podium does not choose between accounts.
 *
 * PICKING "CLOUD" IS THE CONSENT (design 9, 4.9): only to a sandbox of the same member, only what
 * the rule calls safe. A login the member explicitly turned off is not taken without being named.
 */
import { harnessAccepts, harnessDisplayName, harnessSandboxLogin } from '@podium/harness/metadata'
import {
  type AgentKind,
  CREDENTIAL_TYPES,
  type CredentialId,
  type CredentialTypeId,
  type MachineId,
  type UserId,
} from '@podium/model'
import type { SessionStore } from '../../store'
import { scheduleJob } from '../jobs/schedule'
import {
  SANDBOX_LOGIN,
  SANDBOX_LOGIN_MIN_LEFT_MS,
  SandboxLoginPayload,
  sandboxLoginKey,
} from './sandbox-login-refs'

export interface SandboxLoginAsk {
  readonly machineId: MachineId
  readonly harness: AgentKind
  readonly ownerUserId: UserId
  /** The credential the session runs on; `null`: the harness's own login. */
  readonly credentialId: CredentialId | null
}

export type SandboxLoginState =
  /** Start now. Also the answer for every machine that is no sandbox. */
  | { readonly kind: 'ready' }
  /** A copy is wanted: the start waits for it. */
  | { readonly kind: 'copy'; readonly payload: SandboxLoginPayload }
  /** Nothing usable: the start waits for the person's sign-in in the sandbox. */
  | { readonly kind: 'sign-in' }
  /** It cannot start like this; the sentence says what to choose. */
  | { readonly kind: 'refused'; readonly message: string }

const READY: SandboxLoginState = { kind: 'ready' }

/** Where a login is that a sandbox may be given. */
export interface LoginSource {
  readonly machineId: MachineId
  readonly machineName: string
  readonly fingerprint?: string
  /** A home Podium made for it there; absent: the harness's own folder. */
  readonly homeId?: string
}

/**
 * The member's logins of `harness` on their own machines, by the machines' last reports. A
 * sandbox is never a source: it holds a copy.
 */
export async function loginSources(
  store: SessionStore,
  ask: { readonly ownerUserId: UserId; readonly harness: AgentKind },
): Promise<LoginSource[]> {
  const custody = await store.machines.custodyMachineIds(ask.ownerUserId)
  const sandboxes = new Set(
    (await store.cloudMachines.ofMachines(custody)).map((row) => row.machineId),
  )
  const own = custody.filter((id) => !sandboxes.has(id))
  const machines = await store.machines.getMachines(own)
  const keys = harnessSandboxLogin(ask.harness).way === 'keys'
  const sources: LoginSource[] = []
  for (const id of own) {
    const machine = machines.get(id)
    if (!machine || machine.revokedAt) continue
    const agent = machine.inventory?.agents.find((a) => a.kind === ask.harness)
    if (!agent) continue
    const at = { machineId: id, machineName: machine.name }
    if (agent.login.state === 'in') {
      const fingerprint = agent.login.identity?.fingerprint
      if (keys) sources.push(at)
      else if (fingerprint) sources.push({ ...at, fingerprint })
    }
    if (keys) continue
    for (const login of agent.logins ?? []) {
      const fingerprint = login.identity?.fingerprint
      if (login.homeId === 'default' || login.state !== 'in' || !fingerprint) continue
      sources.push({ ...at, fingerprint, homeId: login.homeId })
    }
  }
  return sources
}

/** The job row's facts of the harness's login in this sandbox, if one was ever wanted. */
export async function heldLogin(
  store: SessionStore,
  machineId: MachineId,
  harness: AgentKind,
): Promise<SandboxLoginPayload | undefined> {
  const row = await store.database.jobs.get(
    store.workspaceId,
    SANDBOX_LOGIN.kind,
    sandboxLoginKey(machineId, harness),
  )
  if (!row?.payloadJson) return undefined
  const parsed = SandboxLoginPayload.safeParse(JSON.parse(row.payloadJson))
  return parsed.success ? parsed.data : undefined
}

/** Whether a landed copy can still start a session. */
export const copyIsGood = (held: SandboxLoginPayload | undefined, now: number): boolean =>
  held?.copiedAt !== undefined &&
  (held.expiresAt === undefined || held.expiresAt > now + SANDBOX_LOGIN_MIN_LEFT_MS)

/** How long after a copy the sandbox's own report of its logins may still be the one before. */
export const COPY_REPORTED_MS = 2 * 60_000

export async function sandboxLoginState(
  store: SessionStore,
  ask: SandboxLoginAsk,
  now: number = Date.now(),
): Promise<SandboxLoginState> {
  const { harness, machineId } = ask
  if (harness === 'shell' || !(await store.cloudMachines.get(machineId))) return READY
  const credential = ask.credentialId ? await store.credentials.get(ask.credentialId) : undefined
  if (credential && CREDENTIAL_TYPES[credential.type as CredentialTypeId]?.store === 'vault') {
    return READY
  }
  const wanted = credential?.identity.fingerprint ?? undefined
  const rule = harnessSandboxLogin(harness)
  const name = harnessDisplayName(harness)
  const otherAccount: SandboxLoginState = {
    kind: 'refused',
    message: `this sandbox is signed in to another ${name} account. Start this agent in its own sandbox, or choose the account the sandbox uses`,
  }

  // What the sandbox holds now: a copy, or a sign-in somebody made in it.
  const login = (await store.machines.getMachine(machineId))?.inventory?.agents.find(
    (agent) => agent.kind === harness,
  )?.login
  const held = await heldLogin(store, machineId, harness)
  if (held?.copiedAt !== undefined) {
    if (wanted !== undefined && held.fingerprint !== wanted) return otherAccount
    // The sandbox itself says that it is not signed in: somebody signed out there, or the harness
    // cannot use that copy (POD-9360). A report from before the copy is given time to follow it.
    const { copiedAt, expiresAt: _ended, ...account } = held
    if (login?.state === 'out' && copiedAt < now - COPY_REPORTED_MS) {
      return { kind: 'copy', payload: account }
    }
    return copyIsGood(held, now) ? READY : { kind: 'copy', payload: held }
  }
  if (login?.state === 'in') {
    if (wanted === undefined || login.identity?.fingerprint === wanted) return READY
    return otherAccount
  }

  // What the member's own machines can give, by the harness's rule.
  if (rule.way === 'sign-in') return { kind: 'sign-in' }
  const sources = await loginSources(store, ask)
  const copyOf = (fingerprint?: string): SandboxLoginState => ({
    kind: 'copy',
    payload: SandboxLoginPayload.parse({
      ownerUserId: ask.ownerUserId,
      harness,
      targetMachineId: machineId,
      ...(fingerprint ? { fingerprint } : {}),
    }),
  })
  if (rule.way === 'keys') {
    if (sources.length > 0) return copyOf()
    return rule.runsWithoutLogin ? READY : { kind: 'sign-in' }
  }
  const accounts = new Set(sources.flatMap((source) => source.fingerprint ?? []))
  if (wanted !== undefined) return accounts.has(wanted) ? copyOf(wanted) : { kind: 'sign-in' }
  const choices = (await store.nativeLogins.optInsFor(ask.ownerUserId)).filter(
    (choice) => choice.harness === harness && accounts.has(choice.fingerprint),
  )
  const ticked = choices.filter((choice) => choice.enabled)
  if (ticked.length === 1) return copyOf(ticked[0]?.fingerprint)
  for (const choice of choices) if (!choice.enabled) accounts.delete(choice.fingerprint)
  const [only, ...more] = accounts
  if (only === undefined) return { kind: 'sign-in' }
  if (more.length === 0) return copyOf(only)
  return {
    kind: 'refused',
    message: `you are signed in to ${accounts.size} ${name} accounts. Choose one for this agent, or set a default in Settings → Credentials`,
  }
}

/** Schedule the login's job now, keeping what it knows of a copy already there. */
export async function wantSandboxLogin(
  store: SessionStore,
  payload: SandboxLoginPayload,
): Promise<void> {
  await scheduleJob(store.database, SANDBOX_LOGIN, {
    workspaceId: store.workspaceId,
    key: sandboxLoginKey(payload.targetMachineId as MachineId, payload.harness),
    payload,
  })
}

/**
 * THE MEMBER'S ONE SUBSCRIPTION IN THE VAULT for this harness (a Claude token, a ChatGPT plan),
 * for a start in a sandbox that names no credential and has no default. It is the login Podium
 * renews by itself and needs none of the member's machines. Several: none is picked. Nothing for
 * a machine that is no sandbox, or a sandbox that is signed in already.
 */
export async function sandboxSubscription(
  store: Pick<SessionStore, 'cloudMachines' | 'credentials' | 'machines'>,
  ask: Omit<SandboxLoginAsk, 'credentialId'> & { readonly driverId?: string },
): Promise<CredentialId | null> {
  if (!(await store.cloudMachines.get(ask.machineId))) return null
  const login = (await store.machines.getMachine(ask.machineId))?.inventory?.agents.find(
    (agent) => agent.kind === ask.harness,
  )?.login
  if (login?.state === 'in') return null
  const accepted = new Set(
    harnessAccepts(ask.harness)
      .filter(
        (line) =>
          line.drivers === undefined ||
          ask.driverId === undefined ||
          line.drivers.includes(ask.driverId),
      )
      .map((line) => line.type),
  )
  const subscriptions = (await store.credentials.listVisibleTo(ask.ownerUserId)).filter((c) => {
    const spec = CREDENTIAL_TYPES[c.type as CredentialTypeId]
    // `renewal: none` is an API key: usage somebody pays for, never picked for them.
    return (
      c.ownerUserId === ask.ownerUserId &&
      c.status === 'ok' &&
      accepted.has(c.type as CredentialTypeId) &&
      spec?.store === 'vault' &&
      spec.renewal !== 'none'
    )
  })
  return subscriptions.length === 1 ? (subscriptions[0]?.id ?? null) : null
}

/** The logins wanted in a sandbox, whatever their state. */
async function loginsOf(store: SessionStore, machineId: MachineId): Promise<SandboxLoginPayload[]> {
  const held: SandboxLoginPayload[] = []
  for (const harness of SandboxLoginPayload.shape.harness.options) {
    const payload = await heldLogin(store, machineId, harness)
    if (payload) held.push(payload)
  }
  return held
}

/**
 * A SANDBOX CONNECTED (its first time, or after a wake): its logins are looked at now. One that
 * waited for the machine goes on; one whose token ended while it slept is brought again.
 */
export async function sandboxConnected(store: SessionStore, machineId: MachineId): Promise<void> {
  if (!(await store.cloudMachines.get(machineId))) return
  for (const payload of await loginsOf(store, machineId)) await wantSandboxLogin(store, payload)
}

/** A SANDBOX IS GONE: nothing more is brought to it. In the caller's transaction. */
export async function forgetSandboxLogins(
  store: SessionStore,
  machineId: MachineId,
): Promise<void> {
  for (const harness of SandboxLoginPayload.shape.harness.options) {
    await store.database.jobs.cancel(
      store.workspaceId,
      SANDBOX_LOGIN.kind,
      sandboxLoginKey(machineId, harness),
    )
  }
}
