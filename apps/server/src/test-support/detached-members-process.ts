/** A second process using detached identity handles and the server's database-only lookup. */
import type { WorkspaceIdentity } from '@podium/identity'
import { asWorkspaceId } from '@podium/model'
import { identitySeamDeps } from '../identity/server-identity'
import { StoreDatabase } from '../store'
import { detachedMembersIdentity } from './detached-members-identity'

export type DetachedMembersOp =
  | { op: 'invite'; workspaceId: string; memberId?: string }
  | { op: 'accept'; workspaceId: string; token: string; name: string }
  | { op: 'load'; workspaceId: string }
  | { op: 'close' }

export interface DetachedMembersReply {
  ok: boolean
  pid: number
  stores: number
  code?: string
  memberId?: string
  token?: string
}

const appUrl = process.env.DETACHED_MEMBERS_APP_DATABASE
const identityUrl = process.env.DETACHED_MEMBERS_IDENTITY_DATABASE
if (!appUrl || !identityUrl) throw new Error('detached member fixture needs both databases')
const app = await StoreDatabase.open(appUrl, null, { changeCapture: 'whenLogAttaches' })
const identity = await detachedMembersIdentity(identityUrl, (workspaceId, memberId) =>
  app.memberExists(asWorkspaceId(workspaceId), memberId),
)
const { core } = identity
const loaded: WorkspaceIdentity[] = []
const reply = (value: Partial<DetachedMembersReply> = {}) =>
  process.send?.({ ok: true, pid: process.pid, stores: app.workspaceDiagnostics.stores, ...value })

process.on('message', async (op: DetachedMembersOp) => {
  try {
    if (op.op === 'close') {
      for (const workspace of loaded) workspace.release()
      await app.close()
      await identity.close()
      process.disconnect?.()
      return
    }
    if (op.op === 'load') {
      const store = await app.workspace(asWorkspaceId(op.workspaceId))
      const deps = identitySeamDeps(store)
      loaded.push(
        core.workspace(op.workspaceId, {
          rows: deps.memberRows,
          sameDatabase: false,
          cursor: deps.appliedCursor,
        }),
      )
      reply()
      return
    }
    const workspace = core.workspace(op.workspaceId)
    try {
      if (op.op === 'invite') {
        const issued = await workspace.memberships.invite({
          actor: { system: 'organisation' },
          role: 'member',
          ...(op.memberId === undefined ? {} : { memberId: op.memberId }),
        })
        reply({ memberId: issued.membership.memberId, token: issued.invitation.token })
      } else {
        const accepted = await workspace.memberships.accept({
          token: op.token,
          account: { kind: 'new', name: op.name },
        })
        reply({ memberId: accepted.memberId })
      }
    } finally {
      workspace.release()
    }
  } catch (error) {
    reply({ ok: false, code: error instanceof Error ? error.message : String(error) })
  }
})
reply()
