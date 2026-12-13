import { parseReplicaNamespaceKey } from '../replica/principal-storage'

/** A missing workspace is conclusive only through the hosted account directory.
 * The principal's server-authored boundary is the workspace id on hosted installs. */
export async function eraseGoneWorkspace(args: {
  reason: 'deleted' | 'not-found'
  principal: string | undefined
  workspaces(): Promise<unknown>
  erase(principal: string): Promise<void>
  isCurrent?(): boolean
}): Promise<boolean> {
  const identity = args.principal && parseReplicaNamespaceKey(args.principal)
  if (!identity || !args.principal) return false
  if (args.reason === 'not-found') {
    let rows: unknown
    try {
      rows = await args.workspaces()
    } catch {
      return false
    }
    if (
      !Array.isArray(rows) ||
      !rows.every((row) => typeof row?.id === 'string' && row.id.length > 0) ||
      rows.some((row) => row.id === identity.syncBoundaryId)
    )
      return false
  }
  if (args.isCurrent?.() === false) return false
  await args.erase(args.principal)
  return true
}
