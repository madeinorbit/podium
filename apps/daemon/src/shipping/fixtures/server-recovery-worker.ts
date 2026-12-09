import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import {
  asMachineId,
  asShipAttemptId,
  firstAdminMemberId,
  type IssueReport,
  type MachineId,
} from '@podium/model'
import { type ControlMessage, shippingJobRequestFingerprint } from '@podium/protocol/daemon'
import { normalizeSettings } from '@podium/runtime'
import { Ledger } from '@podium/sync'
import { testLedgerWriter } from '@podium/sync/testing'
import { IssueService } from '../../../../server/src/modules/issues/service'
import { issueGitTestPorts } from '../../../../server/src/modules/issues/service/test-plumbing'
import { DaemonRpcService } from '../../../../server/src/modules/machines/rpc'
import {
  CompatibilityShippingPolicyResolver,
  type ShippingEvidencePort,
  type ShippingIssuePort,
  ShippingService,
} from '../../../../server/src/modules/shipping'
import { SELF_HOSTED_WORKSPACE_ID } from '../../../../server/src/self-hosted-workspace'
import { SessionStore } from '../../../../server/src/store'
import { changeLogCommit } from '../../../../server/src/store/change-log-commit'
import { installChangeLogHooks } from '../../../../server/src/test-support/change-log-hooks'
import { assignHostMachine } from '../../../../server/src/test-support/host-daemon'
import { logStoreRecords } from '../../../../server/src/test-support/record-writer'

const [phase, dbPath, repoPath, daemonJournal] = process.argv.slice(2)
if (!phase || !dbPath || !repoPath || !daemonJournal) throw new Error('missing recovery arguments')
const machineId = asMachineId('shipping-recovery-machine')
const store = await SessionStore.open(dbPath, { id: machineId })
const ownerUserId = await firstAdminMemberId(store)
const ledger = new Ledger({
  repo: store.sync,
  records: await logStoreRecords(store),
  now: Date.now,
  transact: (fn) => store.transact(fn),
})
installChangeLogHooks(store, testLedgerWriter(ledger))
await changeLogCommit(testLedgerWriter(ledger))(async () => {
  await assignHostMachine(store)
  await store.repos.addRepo(repoPath, machineId)
})
const issues = await IssueService.create({
  store,
  runningSessionFacts: () => [],
  readSessionFacts: async () => [],
  readSessionSeatFacts: async () => [],
  readSessionFactsById: async () => undefined,
  readSessionFactsByIssue: async () => [],
  readSessionFactsByIssues: async () => new Map(),
  sessionById: async () => undefined,
  listSessionsForIssue: async () => [],
  sessionsById: async () => [],
  getSettings: async () =>
    normalizeSettings({
      gitWorkflow: {
        defaultParentBranch: 'main',
        autoRebaseBeforeMerge: true,
      },
      sessionDefaults: { agent: 'codex' },
    }),
  spawnSession: async () => ({ sessionId: 'recovery-session' as never, machine: machineId }),
  ...issueGitTestPorts(),
  repoOp: async () => ({ ok: true, output: '' }),
  resolveMachine: async () => machineId,
  funnel: { run: (op) => op.write() },
  ledger: testLedgerWriter(ledger),
})

const daemonWorker = new URL('./daemon-rpc-worker.ts', import.meta.url).pathname
const git = (...argv: string[]): string =>
  execFileSync('git', ['-C', repoPath, ...argv], { encoding: 'utf8' }).trim()
const daemon = spawn(
  'bun',
  ['--conditions=@podium/source', daemonWorker, daemonJournal, machineId],
  { stdio: ['pipe', 'pipe', 'inherit'] },
)
// `as never`: the fixture supplies only the three members this test reaches. The block body is
// load-bearing: `stdin.write` returns a boolean, and the request broker reads any truthy
// return from `toMachine` as a promise. The worker daemon is always linked: the broker answers
// a request to a machine with no link at once.
const rpc = new DaemonRpcService({
  toMachine: (_target: MachineId, message: ControlMessage): void => {
    daemon.stdin.write(`${JSON.stringify(message)}\n`)
  },
  defaultMachine: () => machineId,
  hasDaemon: () => true,
} as never)
const replies = createInterface({ input: daemon.stdout, crlfDelay: Number.POSITIVE_INFINITY })
replies.on('line', (line) => {
  const message = JSON.parse(line)
  if (message.type === 'shippingJobResult') rpc.settleDaemonReply(machineId, message)
})

const issuePort = {
  async get(id: string): Promise<IssueReport> {
    const issue = await issues.reports.get(id)
    if (!issue) throw new Error(`unknown issue ${id}`)
    return issue
  },
  children: (id: string, recursive?: boolean) => issues.reports.children(id, recursive),
  shippingCommit: ((writer, id, mutation, write) =>
    issues.crud.shippingCommit(writer, id, mutation, write)) as ShippingIssuePort['shippingCommit'],
  shippingCommitMany: ((writer, entries, write) =>
    issues.crud.shippingCommitMany(
      writer,
      entries,
      write,
    )) as ShippingIssuePort['shippingCommitMany'],
}
const compatibilityPolicy = new CompatibilityShippingPolicyResolver(() => 'main')
const recoveryPolicy = {
  // ASYNC, AND THE SPREAD IS AWAITED. compatibilityPolicy.resolve returns
  // Promise<ResolvedShippingPolicy>; spreading the promise copies none of its
  // fields, so this override silently kept only the two literals below and lost
  // targetBranch, id, evidenceOptional and the rest. Downstream that produced
  // `git rev-parse refs/heads/undefined`, which fails BEFORE the point the
  // restart-recovery test measures -- so the test could not prove recovery.
  // TypeScript does not object because a spread of a Promise structurally
  // preserves its methods in the type, even though nothing is copied at runtime.
  resolve: async (issue: IssueReport) => ({
    ...(await compatibilityPolicy.resolve(issue)),
    validationProfileId: 'recovery-proof',
    validationProfile: {
      id: 'recovery-proof',
      argv: ['git', 'diff', '--quiet'],
      cwd: 'integration-root' as const,
      timeoutMs: 30_000,
      resourceLocks: [],
    },
  }),
}
const evidence: ShippingEvidencePort = {
  rootIntegrationReceipt: (rootIssueId, approvedHeadSha) =>
    store.shipping.rootIntegrationReceipt(rootIssueId, approvedHeadSha),
  // The compatibility recovery fixture has no accepted-review repository.
  acceptedReviewEvidence: async () => null,
}
const service = new ShippingService({
  workspaceId: store.workspaceId,
  repository: store.shipping,
  issues: issuePort,
  ledger: testLedgerWriter(ledger),
  daemon: rpc,
  authorization: {
    attribution: () => ({
      actor: { kind: 'user', id: ownerUserId },
      onBehalfOf: ownerUserId,
    }),
    authorize: async () => {},
    reauthorize: async () => {},
  },
  evidence,
  policy: recoveryPolicy,
  machineFor: () => machineId,
  resolveBranchTip: async (issue) => git('rev-parse', `refs/heads/${issue.branch}`),
  resolveRefTip: async (_issue, ref) => git('rev-parse', `refs/heads/${ref}`),
  isAncestor: async (_issue, ancestorSha, descendantSha) => {
    try {
      git('merge-base', '--is-ancestor', ancestorSha, descendantSha)
      return true
    } catch {
      return false
    }
  },
  ...(phase === 'crash'
    ? {
        beforeCompletionCommit: () => {
          writeSync(process.stdout.fd, 'completion-boundary\n')
          process.kill(process.pid, 'SIGKILL')
        },
      }
    : {}),
  background: false,
})

if (phase === 'crash') {
  const created = await issues.crud.create(issues.reports.store.serverWriter, {
    repoPath,
    title: 'process recovery',
    startNow: false,
  })
  const started = await issues.gitWorkflow.start(created.id)
  if (!started.branch) throw new Error('started recovery issue has no branch')
  git('branch', started.branch, 'main')
  await issues.crud.update(issues.reports.store.serverWriter, created.id, {
    stage: 'review',
    machineId,
  })
  const head = git('rev-parse', started.branch)
  await store.shipping.recordRootIntegrationReceipt({
    rootIssueId: created.id,
    approvedHeadSha: head,
    descendants: [],
  })
  const { order } = await service.enqueueCurrent(testLedgerWriter(ledger), {
    issueId: created.id,
    principal: {
      kind: 'user',
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      user: ownerUserId,
      capability: {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'admin',
        scope: { kind: 'all' },
        actorUser: ownerUserId,
        onBehalfOf: ownerUserId,
      },
    },
    overrideScope: false,
  })
  await service.runOrder(order.id)
  throw new Error('crash hook did not terminate the process')
}

await service.reconcile()
const order = (await store.shipping.listOrders())[0]
if (!order) throw new Error('recovery database has no order')
const issue = await issuePort.get(order.issueId)
const staleFacts = {
  jobId: `attempt:${order.id}:0:verify`,
  orderId: order.id,
  attemptId: asShipAttemptId(`attempt:${order.id}:0`),
  generation: 0,
  operation: 'verify' as const,
  shippingProtocolVersion: 2 as const,
  repoPath,
  repoId: order.repoId,
  sourceBranch: issue.branch!,
  targetBranch: order.targetBranch,
  approvedBaseSha: order.approvedBaseSha,
  approvedHeadSha: order.approvedHeadSha,
  expectedTargetSha: order.approvedBaseSha,
  destination: order.destination,
  policyId: order.policyId,
  validationProfile: (await recoveryPolicy.resolve(issue)).validationProfile,
}
const staleGeneration = await rpc.shippingJob(
  {
    action: 'status',
    ...staleFacts,
    requestDigest: createHash('sha256')
      .update(shippingJobRequestFingerprint(staleFacts))
      .digest('hex'),
  },
  machineId,
)
process.stdout.write(
  `${JSON.stringify({
    orderState: order.state,
    issueStage: (await store.issues.getIssue(order.issueId))?.stage,
    attempt: await store.shipping.latestAttemptForOrder(order.id),
    receipt: await store.shipping.receiptForOrder(order.id),
    staleGeneration,
  })}\n`,
)
service.dispose()
await store.close()
daemon.stdin.end()
await once(daemon, 'close')
