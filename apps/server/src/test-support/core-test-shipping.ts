/**
 * Test-only shipping setup across real Core processes (POD-7921): an issue ready to ship on a
 * machine, its admission through this process, and the order's saved state.
 *
 * The git and approval edges of an admission and a run are stubbed in this process (the tips,
 * ancestry, the authorization checks, the branch custody), because they are not what these tests
 * are about. What stays real: the admission's saved write, the local refresh that tells every
 * process about it, the machine links, and the step requests a run sends over them.
 */
import { asMachineId, asShipOrderId } from '@podium/model'
import { systemPrincipal } from '../command-principal'
import type { SessionRegistry } from '../relay'

export const CORE_SHIPPING_REPO = '/core-test/shipping'

export type CoreShippingOp =
  /** Only stub the run edges of this process: a process that runs orders but admits none. */
  | { op: 'stub' }
  | { op: 'seed'; machineId: string; title: string }
  | { op: 'enqueue'; issueId: string }
  | { op: 'state'; orderId: string }

/** The run edges of `registry.shipping`, stubbed once in this process. */
function stubEdges(registry: SessionRegistry): void {
  const deps = (registry.shipping as unknown as { deps: Record<string, unknown> }).deps
  if (deps.coreTestStubbed === true) return
  const authorization = deps.authorization as Record<string, unknown>
  const issues = deps.issues as Record<string, unknown>
  Object.assign(deps, {
    coreTestStubbed: true,
    resolveBranchTip: async () => 'head-sha',
    resolveRefTip: async () => 'base-sha',
    isAncestor: async () => false,
    authorization: { ...authorization, authorize: () => {}, reauthorize: async () => {} },
    issues: { ...issues, takeBranchCustody: async () => ({ ok: true, detail: 'core test' }) },
  })
}

export function coreTestShipping(registry: SessionRegistry) {
  const store = registry.sessionStore
  const issues = registry.modules.issues
  const issueStore = issues.reports.store
  return async (op: CoreShippingOp): Promise<unknown> => {
    stubEdges(registry)
    if (op.op === 'stub') return null
    if (op.op === 'state') {
      const id = asShipOrderId(op.orderId)
      const order = await store.shipping.getOrder(id)
      const attempts = await store.shipping.attemptsForOrder(id)
      return {
        state: order?.state ?? null,
        attempts: attempts.length,
        live: attempts.filter((attempt) => attempt.finishedAt === undefined).length,
      }
    }
    if (op.op === 'enqueue') {
      const writer = (registry.shipping as unknown as { deps: { ledger: never } }).deps.ledger
      const admitted = await registry.shipping.enqueueCurrent(writer, {
        issueId: op.issueId as never,
        principal: systemPrincipal(store.workspaceId, 'core-test-shipping'),
        overrideScope: false,
      })
      return { orderId: admitted.order.id }
    }
    const machineId = asMachineId(op.machineId)
    await issueStore.serverWriter.commit({
      write: async () => await store.repos.addRepo(CORE_SHIPPING_REPO, machineId),
    })
    const created = await issues.crud.create(issueStore.serverWriter, {
      repoPath: CORE_SHIPPING_REPO,
      title: op.title,
      startNow: false,
      machineId,
    })
    const row = await issueStore.draftOrThrow(created.id)
    row.branch = `issue/${created.id}`
    await issueStore.persist(issueStore.serverWriter, row)
    await issues.crud.update(issueStore.serverWriter, created.id, { stage: 'review' })
    return { issueId: created.id }
  }
}
