/**
 * PROVISIONING THE HARNESS'S WORKSPACES (POD-8183; design POD-8084, task 8a, DESIGN 3).
 *
 * What a hosting platform does before anyone uses a workspace, done here on the database before
 * the server processes start: the workspace's row (`StoreDatabase.provisionWorkspace`), its first
 * administrator with a password (an invitation accepted, through the workspace's own identity),
 * its one machine enrolled with the machine's public key (owned by that administrator, as a pair
 * leaves it), and one session row on that machine, which the machine's daemon reports as running
 * when it links (the path a daemon takes after a server restart). No server process runs yet, so
 * nothing is loaded anywhere.
 *
 * Every name a workspace owns carries its MARKER, `mwmark-<index>-`: a client that ever receives
 * another workspace's marker has seen that workspace's data. The workspace ids carry no marker.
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
  readonly sessionId: SessionId
  /** The session's working folder, which the daemon's bind states. */
  readonly cwd: string
}

export const markerOf = (index: number) => `mwmark-${String(index).padStart(3, '0')}-`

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
  options: { readonly selfHosted?: boolean } = {},
): Promise<ProvisionedWorkspace[]> {
  const selfHosted = options.selfHosted === true
  const database = await StoreDatabase.open(location, null, {
    ...(selfHosted ? { bootWorkspace: asWorkspaceId(ids[0] as string), migrateAtBoot: true } : {}),
    wakeUp: storeWakeUpOptions(),
  })
  const provisioned: ProvisionedWorkspace[] = []
  try {
    for (const [index, raw] of ids.entries()) {
      const id = asWorkspaceId(raw)
      const marker = markerOf(index)
      if (!selfHosted) await database.provisionWorkspace(id)
      const store = await database.workspace(id)
      await store.attachChangeLog()
      composeWorkspaceLedger(store, { now: Date.now })
      const identity = (await openServerIdentity(store, { workspaceId: id })).workspace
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
      const machineId = asMachineId(`${marker}machine`)
      const key = mintSigningKeyPair()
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
      const sessionId = asSessionId(`${marker}session`)
      const cwd = `/work/${marker}checkout`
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
        lastActiveAt: new Date().toISOString(),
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
        machineId,
        key,
        sessionId,
        cwd,
      })
    }
  } finally {
    await database.close()
  }
  await checkProvisioned(location, provisioned, selfHosted)
  return provisioned
}

/**
 * Read every workspace back through a new handle, as a server process will: its code, its
 * administrator and its session. A failure names what did not reach the database.
 */
async function checkProvisioned(
  location: string,
  provisioned: readonly ProvisionedWorkspace[],
  selfHosted: boolean,
): Promise<void> {
  const database = await StoreDatabase.open(location, null, {
    ...(selfHosted ? { bootWorkspace: provisioned[0]?.id, migrateAtBoot: false } : {}),
    wakeUp: storeWakeUpOptions(),
  })
  try {
    for (const workspace of provisioned) {
      const store = await database.workspace(workspace.id)
      const missing = [
        (await store.machines.getMachine(workspace.machineId)) ? '' : 'machine',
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
