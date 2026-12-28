/** Spawn companions shared by new sessions and revival: subagent model, theme
 * seed, and the credential a launch runs on. Model/effort belong to the launch
 * resolver. */

import { harnessAccepts } from '@podium/harness/metadata'
import {
  type AgentKind,
  CREDENTIAL_ID_PREFIX,
  type CredentialId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { AccessField } from '@podium/protocol'
import { resolveRole } from '@podium/runtime'
import { CLIENT_REFUSAL, type RefusalCode } from '../../client-refusal'
import { harnessCapabilitiesFor } from '../../harness-manifest'
import type { SessionStore } from '../../store'
import {
  type AccessRefusal,
  type AccessRefused,
  refuse,
  resolveSessionAccess,
} from '../credentials/access'
import { type AttachAccessDeps, attachAccess, checkDelivery } from '../credentials/attach-access'
import { credentialIdFromLegacy, type LegacyIdDeps } from '../credentials/legacy-ids'
import { sandboxSubscription } from '../machines/sandbox-login'

export interface LaunchConfigPorts {
  store: Pick<
    SessionStore,
    | 'settings'
    | 'credentials'
    | 'machines'
    | 'settingsAudit'
    | 'grants'
    | 'users'
    | 'vault'
    | 'cloudMachines'
    | 'nativeLogins'
  >
  /** The live daemon's negotiated capabilities (`MachinesService.daemonSupports`). */
  daemonSupports: AttachAccessDeps['daemonSupports']
  /** Issues a token for a type Podium renews (the ChatGPT plan keeper). */
  issueToken?: AttachAccessDeps['issueToken']
  /** The server's judgement of the live daemon's connection. */
  daemonLinkKind: AttachAccessDeps['daemonLinkKind']
}

export interface LaunchModelDefaults {
  subagentModel?: string
  seedCliTheme?: boolean
}

/**
 * What a launch may run on: the credential and the `access` field for the
 * frame that starts its process (absent: the harness's own login, or a
 * default-home login on an older daemon). Or the refusal.
 */
export type LaunchAccess =
  | { ok: true; credentialId: CredentialId | null; access?: AccessField }
  | AccessRefused

/** A launch refused for its credential. The message is the sentence a person reads. */
export class CredentialRefusal extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return 'PRECONDITION_FAILED'
  }
  override readonly name = 'CredentialRefusal'

  constructor(
    readonly refusal: AccessRefusal,
    message: string,
  ) {
    super(message)
  }
}

// LEGACY(remove-after: 2027-02): reads account ids written before credentials existed; removing it stops old spellings from resolving
/**
 * A role account from before credentials, as a default for this harness. The
 * role was shared by every harness, so an id this harness does not accept
 * (another harness's login, a key it cannot take) means no default here
 * rather than a refusal, as it meant before. A stored key the id names that
 * no longer exists is `'missing'`: the old launch refused it, and so does this
 * one, rather than run on the machine's own login.
 */
export async function legacyRoleDefault(
  store: LegacyIdDeps,
  harness: AgentKind,
  accountId: string,
  owner: UserId,
): Promise<CredentialId | null | 'missing'> {
  const id = await credentialIdFromLegacy(store, accountId, owner)
  if (!id) return accountId === '' || accountId.startsWith('native:') ? null : 'missing'
  const type = (await store.credentials.get(id))?.type
  return harnessAccepts(harness).some((line) => line.type === type) ? id : null
}

/** The credential a launch chose, or why it cannot run. */
export type CredentialChoice = { ok: true; credentialId: CredentialId | null } | AccessRefused

/**
 * The Podium credential a session's row names without a read (POD-7594): its
 * `credentialId`, else an account id that is itself a credential id (a headless
 * turn's fence id). `null` for none, and for an account id from before
 * credentials, which only {@link storedCredentialOf} can read.
 */
export function credentialNamedBy(session: {
  credentialId?: CredentialId | undefined
  accountId?: string | undefined
}): CredentialId | null {
  if (session.credentialId) return session.credentialId
  return session.accountId?.startsWith(CREDENTIAL_ID_PREFIX)
    ? (session.accountId as CredentialId)
    : null
}

// LEGACY(remove-after: 2027-02): reads account ids written before credentials existed; removing it stops old spellings from resolving
async function legacyChoiceOf(
  store: LegacyIdDeps & Pick<SessionStore, 'settingsAudit'>,
  harness: AgentKind,
  accountId: string,
  owner: UserId,
  machineId: MachineId,
  sessionId?: SessionId,
): Promise<CredentialChoice> {
  const id = await legacyRoleDefault(store, harness, accountId, owner)
  if (id !== 'missing') return { ok: true, credentialId: id }
  return await refuse(store, 'not-found', {
    credentialId: null,
    actingUserId: owner,
    machineId,
    ...(sessionId ? { sessionId } : {}),
  })
}

// LEGACY(remove-after: 2027-02): reads account ids written before credentials existed; removing it stops old spellings from resolving
/**
 * The credential a stored session runs on: its `credentialId`, else the
 * account id it was launched with before credentials existed. That id was
 * copied from the role shared by every harness, so it reads as the role did
 * (`legacyRoleDefault`): one this harness cannot take means none, as it did
 * when the session last ran. A credential id in that field passes through
 * (a headless turn's fence id), and the resolver says whether it fits.
 */
export async function storedCredentialOf(
  store: LegacyIdDeps & Pick<SessionStore, 'settingsAudit'>,
  session: {
    harness: AgentKind
    credentialId?: CredentialId | undefined
    accountId?: string | undefined
    ownerUserId: UserId
    machineId: MachineId
    sessionId?: SessionId
  },
): Promise<CredentialChoice> {
  const named = credentialNamedBy(session)
  if (named) return { ok: true, credentialId: named }
  if (!session.accountId) return { ok: true, credentialId: null }
  return await legacyChoiceOf(
    store,
    session.harness,
    session.accountId,
    session.ownerUserId,
    session.machineId,
    session.sessionId,
  )
}

export class SessionLaunchConfig {
  constructor(private readonly ports: LaunchConfigPorts) {}

  /** Companions only, from the preferences of `owner`, the person the session
   *  runs for (POD-6285): Bob's spawn uses Bob's choices, never Alice's. */
  async modelDefaults(agentKind: AgentKind, owner: UserId): Promise<LaunchModelDefaults> {
    const settings = await this.ports.store.settings.getSettingsFor(owner)
    const coding = settings.roles.coding
    const subagentModel = coding.subagentModel
    return {
      ...(subagentModel !== 'auto' && harnessCapabilitiesFor(agentKind)?.subagentModelEnv
        ? { subagentModel }
        : {}),
      // Per-session CLI theme seeding rides every (re)spawn so a resurrected
      // session keeps the configured behaviour too.
      ...(agentKind !== 'shell' ? { seedCliTheme: coding.seedCliTheme } : {}),
    }
  }

  /**
   * The credential a new launch runs on (credential management §9 "Choosing
   * for a session"): the one the launch named (`null`: none), then the owner's
   * default for this harness, then, in a cloud sandbox, the owner's one subscription, then none.
   */
  async selectCredential(i: {
    harness: AgentKind
    named?: CredentialId | null
    owner: UserId
    machineId: MachineId
    /** The driver the launch asked for, if any. */
    driverId?: string
  }): Promise<CredentialChoice> {
    if (i.named !== undefined) return { ok: true, credentialId: i.named }
    if (i.harness === 'shell') return { ok: true, credentialId: null }
    const settings = await this.ports.store.settings.getSettingsFor(i.owner)
    const chosen = settings.credentialDefaults[i.harness]
    if (chosen) return { ok: true, credentialId: chosen }
    const legacy = await legacyChoiceOf(
      this.ports.store,
      i.harness,
      resolveRole(settings, 'coding').accountId,
      i.owner,
      i.machineId,
    )
    if (!legacy.ok || legacy.credentialId !== null) return legacy
    // A cloud sandbox starts signed out: the owner's one subscription in the vault (POD-9336).
    const subscription = await sandboxSubscription(this.ports.store, {
      machineId: i.machineId,
      harness: i.harness,
      ownerUserId: i.owner,
      ...(i.driverId !== undefined ? { driverId: i.driverId } : {}),
    })
    return { ok: true, credentialId: subscription }
  }

  /** {@link storedCredentialOf} over this launch's store. */
  async storedCredential(
    session: Parameters<typeof storedCredentialOf>[1],
  ): Promise<CredentialChoice> {
    return await storedCredentialOf(this.ports.store, session)
  }

  /**
   * The one driver a credential's type runs on for this harness, when its
   * accepted line names exactly one (a ChatGPT plan: Codex's server driver).
   * Undefined when any driver will do, or with no credential.
   */
  async requiredDriver(
    harness: AgentKind,
    credentialId: CredentialId | null,
  ): Promise<string | undefined> {
    if (credentialId === null || harness === 'shell') return undefined
    const type = (await this.ports.store.credentials.get(credentialId))?.type
    if (type === undefined) return undefined
    const lines = harnessAccepts(harness).filter((line) => line.type === type)
    const drivers = lines.length === 1 ? lines[0]?.drivers : undefined
    return drivers?.length === 1 ? drivers[0] : undefined
  }

  /**
   * THE CREDENTIAL A NEW SESSION RUNS ON, BY NAME (POD-7758): `credentialId` resolved for the
   * owner, the harness, the driver and this machine, with every refusal {@link access} has
   * before it reads the secret, except `machine-offline`: a start for an offline machine waits
   * for it (`checkDelivery`). The secret is not read: the daemon asks for it when it starts the
   * process. A shell gets no credential and no check.
   */
  async named(i: {
    harness: AgentKind
    driverId?: string
    credentialId: CredentialId | null
    owner: UserId
    machineId: MachineId
    sessionId?: SessionId
  }): Promise<{ ok: true; credentialId: CredentialId | null } | AccessRefused> {
    if (i.harness === 'shell') return { ok: true, credentialId: null }
    const plan = await resolveSessionAccess(this.ports.store, {
      harness: i.harness,
      ...(i.driverId !== undefined ? { driverId: i.driverId } : {}),
      credentialId: i.credentialId,
      actingUserId: i.owner,
      // In a cloud sandbox the login may still be on its way: the start waits for it.
      loginMayArrive: true,
      machineId: i.machineId,
      ...(i.sessionId ? { sessionId: i.sessionId } : {}),
    })
    if (!plan.ok) return plan
    const delivery = await checkDelivery(
      {
        store: this.ports.store,
        daemonSupports: this.ports.daemonSupports,
        daemonLinkKind: this.ports.daemonLinkKind,
      },
      plan,
      {
        machineId: i.machineId,
        actingUserId: i.owner,
        ...(i.sessionId ? { sessionId: i.sessionId } : {}),
      },
    )
    if (!delivery.ok) return delivery
    return { ok: true, credentialId: plan.credentialId }
  }

  /**
   * Resolve `credentialId` for this launch, then attach it for the daemon
   * connected for the machine now (`attachAccess`): the secret is read last,
   * only for a capable daemon on a safe connection, and the frame that starts
   * the process carries it in `access`. A shell pane gets no credential and
   * no check: it is a prompt the person drives, not a harness.
   * Await the frame send inside `use`; its access secret expires with the callback.
   */
  async access<T>(
    i: {
      harness: AgentKind
      driverId?: string
      credentialId: CredentialId | null
      owner: UserId
      machineId: MachineId
      sessionId?: SessionId
      /** Sent to a process that is already running (a reconnect refresh). */
      refresh?: true
    },
    use: (access: LaunchAccess) => Promise<T>,
  ): Promise<T> {
    if (i.harness === 'shell') return await use({ ok: true, credentialId: null })
    const plan = await resolveSessionAccess(this.ports.store, {
      harness: i.harness,
      ...(i.driverId !== undefined ? { driverId: i.driverId } : {}),
      credentialId: i.credentialId,
      actingUserId: i.owner,
      machineId: i.machineId,
      ...(i.sessionId ? { sessionId: i.sessionId } : {}),
    })
    if (!plan.ok) return await use(plan)
    return await attachAccess(
      {
        store: this.ports.store,
        daemonSupports: this.ports.daemonSupports,
        daemonLinkKind: this.ports.daemonLinkKind,
        ...(this.ports.issueToken ? { issueToken: this.ports.issueToken } : {}),
      },
      plan,
      {
        machineId: i.machineId,
        actingUserId: i.owner,
        ...(i.sessionId ? { sessionId: i.sessionId } : {}),
        ...(i.refresh ? { refresh: true as const } : {}),
      },
      async (attached) => {
        if (!attached.ok) return await use(attached)
        return await use({
          ok: true,
          credentialId: plan.credentialId,
          ...(attached.access ? { access: attached.access } : {}),
        })
      },
    )
  }
}
