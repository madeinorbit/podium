/**
 * Client send budget primitives shared by the gateway's ordered send pump.
 *
 * `OrderedSendBudget` is the process-wide queued-byte accounting without
 * compression jobs; `WorkspaceSendBudget` bounds one workspace's share of it
 * and forwards every release to the whole so other workspaces wake correctly.
 */

/** Shared queued-byte accounting for all client traffic, without compression jobs. */
export class OrderedSendBudget {
  bytes = 0
  private readonly listeners = new Set<() => void>()
  constructor(readonly maxBytes = 256 * 1024 * 1024) {}
  reserve(bytes: number): boolean {
    if (this.bytes + bytes > this.maxBytes) return false
    this.bytes += bytes
    return true
  }
  release(bytes: number): void {
    this.bytes -= bytes
    for (const listener of [...this.listeners]) listener()
  }
  onRelease(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

export const sharedBudget = new OrderedSendBudget()

/**
 * ONE WORKSPACE'S SHARE OF THE PROCESS'S BUDGET (POD-8093): at most `share` bytes of the
 * process's queued client bytes. A reliable frame that cannot reserve because its workspace is
 * over its share ends its socket, as a full process budget does; the sockets of other
 * workspaces are not ended for it. Its releases wake every waiter of the process budget.
 */
export class WorkspaceSendBudget extends OrderedSendBudget {
  constructor(
    private readonly whole: OrderedSendBudget,
    share: number,
  ) {
    super(share)
  }
  override reserve(bytes: number): boolean {
    if (this.bytes + bytes > this.maxBytes) return false
    if (!this.whole.reserve(bytes)) return false
    this.bytes += bytes
    return true
  }
  override release(bytes: number): void {
    this.bytes -= bytes
    this.whole.release(bytes)
  }
  override onRelease(listener: () => void): () => void {
    return this.whole.onRelease(listener)
  }
}

/** The part of the process budget one workspace may hold, of several in a process. */
export const WORKSPACE_SEND_BUDGET_SHARE = 0.25

/**
 * The budget a workspace's client sockets reserve from (POD-8093): a quarter of the process's,
 * or the whole of it for a self-hosted server's one workspace.
 */
export function workspaceSendBudget(
  wholeBudget: boolean,
  whole: OrderedSendBudget = sharedBudget,
): OrderedSendBudget {
  return wholeBudget
    ? whole
    : new WorkspaceSendBudget(whole, Math.floor(whole.maxBytes * WORKSPACE_SEND_BUDGET_SHARE))
}
