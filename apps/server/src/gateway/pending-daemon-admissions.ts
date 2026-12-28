import { addressLimitKey, type WorkspaceId } from '@podium/model'

/** Unproven sockets have their own budget, never an authenticated machine's link budget. */
export const MAX_PENDING_DAEMONS_PER_WORKSPACE = 8
export const MAX_PENDING_DAEMONS_PER_ADDRESS = 16

/** Live socket reservations in one process, released on establishment or close. */
export class PendingDaemonAdmissions {
  private readonly byWorkspace = new Map<WorkspaceId, number>()
  /** By `addressLimitKey`: IPv4 address or IPv6 /64. */
  private readonly byAddress = new Map<string, number>()

  /** Reserve before acquiring a composition or upgrading. A refusal keeps no state. */
  take(workspaceId: WorkspaceId, callerAddress: string): (() => void) | undefined {
    const address = addressLimitKey(callerAddress)
    const workspaceCount = this.byWorkspace.get(workspaceId) ?? 0
    const addressCount = this.byAddress.get(address) ?? 0
    if (
      workspaceCount >= MAX_PENDING_DAEMONS_PER_WORKSPACE ||
      addressCount >= MAX_PENDING_DAEMONS_PER_ADDRESS
    )
      return undefined
    this.byWorkspace.set(workspaceId, workspaceCount + 1)
    this.byAddress.set(address, addressCount + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.release(this.byWorkspace, workspaceId)
      this.release(this.byAddress, address)
    }
  }

  private release<K>(counts: Map<K, number>, key: K): void {
    const count = counts.get(key) ?? 0
    if (count <= 1) counts.delete(key)
    else counts.set(key, count - 1)
  }
}
