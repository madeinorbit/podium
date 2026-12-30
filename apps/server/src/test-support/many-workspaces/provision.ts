/**
 * PROVISIONING THE HARNESS'S WORKSPACES (POD-8183; design POD-8084, task 8a, DESIGN 3).
 *
 * What a hosting platform does before anyone uses a workspace, done here on the database before
 * the server processes start: the workspace's row (`StoreDatabase.provisionWorkspace`), its first
 * administrator with a password (an invitation accepted, through the workspace's own identity),
 * its machine enrolled with the machine's public key (unless the scenario tests pairing itself),
 * and one session row on that machine, which the machine's daemon reports as running
 * when it links (the path a daemon takes after a server restart). No server process runs yet, so
 * nothing is loaded anywhere.
 *
 * Every name a workspace owns carries its MARKER, `mwmark-<index>-`: a client that ever receives
 * another workspace's marker has seen that workspace's data. The workspace ids carry no marker.
 *
 * Two variants (POD-8096): `sameIds` gives every workspace the SAME machine id, session id,
 * member id and checkout path (scenario d: ids are unique only inside a workspace), while every
 * name, title and address still carries the workspace's marker; `bare` provisions only the
 * workspace's row and its machine, enrolled without an owner (scenario j's many workspaces that
 * nobody uses).
 */
import { randomBytes } from 'node:crypto'
import {
  asMachineId,
  asSessionId,
  asUserId,
  asWorkspaceId,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@podium/model'
import { machinePublicKeyWire } from '@podium/runtime/machine-credential'
import { mintSigningKeyPair, type SigningKeyPair } from '@podium/runtime/signing'
import { fixtureWriteScope } from '@podium/sync/testing'
import { PairingManager } from '../../hub/pairing'
import { openServerIdentity } from '../../identity/server-identity'
import { composeWorkspaceLedger } from '../../ledger-composition'
import { StoreDatabase, storeWakeUpOptions } from '../../store'
import { seedSessionRow } from '../session-row-seed'

/** One workspace as the harness provisioned it: what its daemon and its client need. */
export interface ProvisionedWorkspace {
  readonly index: number
  readonly id: WorkspaceId
  /** Every name this workspace owns starts with it. */
  readonly marker: string
  readonly email: string
  readonly password: string
  readonly machineId: MachineId
  readonly key: SigningKeyPair
  /** When set, the machine still needs to pair on its first visit. */
  readonly pairing?: { source: 'api' } | { source: 'offline'; code: string }
  readonly sessionId: SessionId
  /** The session's working folder, which the daemon's bind states. */
  readonly cwd: string
  /** Members besides the administrator (POD-8487: their access is changed), role `member`. */
  readonly members: readonly ProvisionedMember[]
}

/** A member besides the administrator, with a password to sign in with. */
export interface ProvisionedMember {
  readonly memberId: string
  readonly email: string
  readonly password: string
}

export const markerOf = (index: number) => `mwmark-${String(index).padStart(3, '0')}-`

/** The ids every workspace of a `sameIds` provisioning has. */
export const SAME_IDS = {
  machineId: 'mw-same-machine',
  sessionId: 'mw-same-session',
  memberId: 'mw-same-member',
  cwd: '/work/mw-same-checkout',
} as const

/** Every marker in `text`, by its index. */
export function markersIn(text: string): number[] {
  return [...text.matchAll(/mwmark-(\d{3})-/g)].map((match) => Number(match[1]))
}

/**
 * Provision workspaces `ids` on the database at `location`. `bootWorkspace` names the one
 * workspace of a self-hosted SQLite file (it is created and migrated as a server's first start
 * would); a hosted Postgres database is already migrated.
 */
export async function provisionWorkspaces(
  location: string,
  ids: readonly string[],
  options: {
    readonly selfHosted?: boolean
    readonly sameIds?: boolean
    readonly bare?: boolean
    /** Leave the machine unenrolled. Choose when to mint its code for each workspace. */
    readonly pairing?: (index: number) => 'offline' | 'api'
    /** The first workspace's index (markers), when several provisionings share a database. */
    readonly firstIndex?: number
    /** Members besides the administrator, each with the role `member` (POD-8487). */
    readonly members?: number
    /** The run's vault key file (`Cluster.vaultKeyFile`): the processes' own. */
    readonly vaultKeyFile?: string
  } = {},
): Promise<ProvisionedWorkspace[]> {
  const selfHosted = options.selfHosted === true
  const sameIds = options.sameIds === true
  const firstIndex = options.firstIndex ?? 0
  const database = await StoreDatabase.open(location, null, {
    ...(selfHosted ? { bootWorkspace: asWorkspaceId(ids[0] as string), migrateAtBoot: true } : {}),
    ...(options.vaultKeyFile === undefined ? {} : { vaultKeyFile: options.vaultKeyFile }),
    wakeUp: storeWakeUpOptions(),
  })
  const provisioned: ProvisionedWorkspace[] = []
  try {
    for (const [position, raw] of ids.entries()) {
      const index = firstIndex + position
      const id = asWorkspaceId(raw)
      const marker = markerOf(index)
      if (!selfHosted) await database.provisionWorkspace(id)
      const store = await database.workspace(id)
      await store.attachChangeLog()
      composeWorkspaceLedger(store, { now: Date.now })
      if (options.bare === true) {
        const machineId = asMachineId(`${marker}machine`)
        const key = mintSigningKeyPair()
        await store.machines.enrollMachine({
          id: machineId,
          name: `${marker}box`,
          hostname: `${marker}host`,
          tokenHash: '',
          credentialKind: 'ed25519',
          publicKey: machinePublicKeyWire(key),
          ownerUserId: null,
          podiumManaged: false,
          assignment: { server: false, agentExecution: true },
          assignmentEvidence: { version: 1, source: 'enrollment', requestId: `${marker}enroll` },
        })
        if (!selfHosted) await database.releaseWorkspace(id)
        provisioned.push({
          index,
          id,
          marker,
          email: '',
          password: '',
          machineId,
          key,
          sessionId: asSessionId(`${marker}session`),
          cwd: `/work/${marker}checkout`,
          members: [],
        })
        continue
      }
      const identity = (
        await openServerIdentity(store, sameIds ? { newMemberId: () => SAME_IDS.memberId } : {})
      ).workspace
      const email = `${marker}owner@example.com`
      const password = randomBytes(12).toString('hex')
      const { invitation } = await identity.memberships.invite({
        actor: { system: 'host' },
        role: 'admin',
        email,
      })
      // The member signed in as owns the machine and the session: on a self-hosted server the
      // first start made an owner of its own, so it is not the earliest administrator.
      const { memberId } = await identity.memberships.accept({
        token: invitation.token,
        account: { kind: 'new', name: `${marker}owner`, email, password },
      })
      const ownerUserId = asUserId(memberId)
      if (!(await store.users.get(ownerUserId))) {
        throw new Error(`workspace ${id}: the accepted member ${memberId} has no member row`)
      }
      const members: ProvisionedMember[] = []
      for (let n = 0; n < (options.members ?? 0); n++) {
        const memberEmail = `${marker}member-${n}@example.com`
        const memberPassword = randomBytes(12).toString('hex')
        const invited = await identity.memberships.invite({
          actor: { system: 'host' },
          role: 'member',
          email: memberEmail,
        })
        const accepted = await identity.memberships.accept({
          token: invited.invitation.token,
          account: {
            kind: 'new',
            name: `${marker}member-${n}`,
            email: memberEmail,
            password: memberPassword,
          },
        })
        members.push({ memberId: accepted.memberId, email: memberEmail, password: memberPassword })
      }
      const machineId = asMachineId(sameIds ? SAME_IDS.machineId : `${marker}machine`)
      const key = mintSigningKeyPair()
      const source = options.pairing?.(index)
      let pairing: ProvisionedWorkspace['pairing']
      if (source === 'offline') {
        // Enrollment checks the installation even for a code minted before any server starts.
        const { installationId } = await database.installationIdentity()
        const manager = new PairingManager({ store, installationId })
        const ownerAuthzGeneration = await store.users.authzGenerationOf(ownerUserId)
        const code = await manager.mint({
          ownerUserId,
          ...(ownerAuthzGeneration === undefined ? {} : { ownerAuthzGeneration }),
          podiumManaged: false,
        })
        pairing = { source, code }
      } else if (source === 'api') {
        pairing = { source }
      } else {
        await store.machines.enrollMachine({
          id: machineId,
          name: `${marker}box`,
          hostname: `${marker}host`,
          tokenHash: '',
          credentialKind: 'ed25519',
          publicKey: machinePublicKeyWire(key),
          ownerUserId,
          podiumManaged: false,
          assignment: { server: false, agentExecution: true },
          assignmentEvidence: { version: 1, source: 'enrollment', requestId: `${marker}enroll` },
        })
      }
      const sessionId = asSessionId(sameIds ? SAME_IDS.sessionId : `${marker}session`)
      const cwd = sameIds ? SAME_IDS.cwd : `/work/${marker}checkout`
      await seedSessionRow(store, fixtureWriteScope(), {
        id: sessionId,
        ownerUserId,
        agentKind: 'shell',
        cwd,
        title: `${marker}title`,
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'live',
        exitCode: null,
        durableLabel: `podium-${sessionId}`,
        createdAt: new Date().toISOString(),
        finalActivityAt: new Date().toISOString(),
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId,
      })
      if (!selfHosted) await database.releaseWorkspace(id)
      provisioned.push({
        index,
        id,
        marker,
        email,
        password,
        ...(pairing ? { pairing } : {}),
        machineId,
        key,
        sessionId,
        cwd,
        members,
      })
    }
  } finally {
    await database.close()
  }
  if (options.bare !== true)
    await checkProvisioned(location, provisioned, selfHosted, options.vaultKeyFile)
  return provisioned
}

/**
 * Read every workspace back through a new handle, as a server process will. A pairing
 * workspace must have no machine yet, and any code minted offline must already be readable.
 */
async function checkProvisioned(
  location: string,
  provisioned: readonly ProvisionedWorkspace[],
  selfHosted: boolean,
  vaultKeyFile: string | undefined,
): Promise<void> {
  const database = await StoreDatabase.open(location, null, {
    ...(selfHosted ? { bootWorkspace: provisioned[0]?.id, migrateAtBoot: false } : {}),
    ...(vaultKeyFile === undefined ? {} : { vaultKeyFile }),
    wakeUp: storeWakeUpOptions(),
  })
  try {
    for (const workspace of provisioned) {
      const store = await database.workspace(workspace.id)
      const { pairing } = workspace
      const machine = await store.machines.getMachine(workspace.machineId)
      if (pairing && machine) throw new Error(`workspace ${workspace.id} already has its machine`)
      const missing = [
        pairing || machine ? '' : 'machine',
        pairing?.source === 'offline' &&
        !(await store.machinePairingCodes.peek(pairing.code, Date.now()))
          ? 'pairing code'
          : '',
        (await store.users.earliestAdmin()) ? '' : 'administrator',
        (await store.sessions.getSession(workspace.sessionId)) ? '' : 'session',
      ].filter(Boolean)
      if (missing.length > 0) {
        throw new Error(`workspace ${workspace.id} reads back without: ${missing.join(', ')}`)
      }
      if (!selfHosted) await database.releaseWorkspace(workspace.id)
    }
  } finally {
    await database.close()
  }
}
