/**
 * WHAT A SUPPORT GRANT LETS PODIUM STAFF DO (POD-8549).
 *
 * A support grant is a membership with role `support`, for a Podium staff account, until it
 * expires or an admin ends it. Its member may read what a member reads, EXCEPT credentials and
 * secrets (provider keys, vault entries, stored credentials of any kind), and may do nothing
 * else: no terminal input, no message into a session, no command on a machine, no settings
 * change, no change to the people of the workspace.
 *
 * DEFAULT DENY. Each table below names every entry point of its kind with an explicit rule, and
 * an entry point without one refuses a support member: a procedure or command added without a
 * row is closed to support until somebody decides otherwise. `support-access.census.test.ts`
 * walks the served router, the `sync.submit` registry and the machine command kinds and fails on
 * any without a row, any row that names nothing, and any write marked `read`.
 *
 * The rules are enforced where member and admin are today: the edge's entry-point check
 * (`workspace-edge.ts`), the tRPC procedure middleware (`trpc.ts`), the command front door
 * (`modules/front-door.ts`), the machine command request (`modules/effects/sync-write.ts`), the
 * credential reads (`modules/credentials`) and the terminal input path
 * (`modules/sessions/session-control-policy.ts`). Every request a support member makes is
 * written to the workspace's audit trail as `support.access` (the edge for HTTP routes and
 * sockets, the procedure middleware for tRPC calls).
 */
import type { MachineCommandKind } from '@podium/protocol/daemon'
import type { CommandPrincipal, UserCommandPrincipal } from './command-principal'
import type { MemberResolution } from './identity/member-of-request'
import type { PodiumPlugin, SupportStaffAccount } from './plugins'
import { type SettingsAuditRow, supportAccessRow } from './store/settings-audit'

/** `read`: a support member may call it, and the call is audited. `deny`: refused. */
export type SupportRule = 'read' | 'deny'

/** Whether a principal is a support member. Only a person holds a grant. */
export function isSupportPrincipal(
  principal: CommandPrincipal | undefined,
): principal is UserCommandPrincipal & { support: true } {
  return principal?.kind === 'user' && principal.support === true
}

type Row = readonly [name: string, rule: SupportRule]
const named =
  (rule: SupportRule) =>
  (router: string, names: readonly string[]): Row[] =>
    names.map((name): Row => [`${router}.${name}`, rule])
/** Queries a member may make; none reads a credential or a secret, or acts on a machine. */
const reads = named('read')
/** Every write. */
const writes = named('deny')

/**
 * EVERY tRPC PROCEDURE OF THE SERVED ROUTER (`appRouter`). Every mutation is denied, so is
 * `sync.submit`; the queries are readable except those that read a credential or a secret, or
 * that reach a machine or an outside service on the workspace's behalf.
 */
export const SUPPORT_PROCEDURE_RULES: ReadonlyMap<string, SupportRule> = new Map<
  string,
  SupportRule
>([
  ...reads('agentProfiles', ['export', 'list', 'show']),
  ...reads('auth', ['profile', 'status']),
  ...reads('automations', ['list', 'runs']),
  ...reads('cloud', ['capabilities']),
  ...reads('conversations', ['search']),
  ...reads('cost', ['task', 'taskComparison', 'tasks']),
  ...reads('discovery', ['lastMachineScan']),
  ...reads('effects', ['list', 'wait']),
  ...reads('features', ['state']),
  ...reads('interactions', ['forSession', 'list']),
  ...reads('issues', [
    'artifactRead',
    'blocked',
    'children',
    'closeEligibleEpics',
    'collaborators',
    'comments',
    'count',
    'deck',
    'depReport',
    'doctor',
    'epicStatus',
    'events',
    'findDuplicates',
    'get',
    'graph',
    'labelList',
    'list',
    'mailPending',
    'orphans',
    'preflight',
    'prime',
    'ready',
    'resolveRefs',
    'search',
    'searchNormalized',
    'seat',
    'stale',
    'stats',
    'subscriptionList',
    'textRevisions',
    'tree',
  ]),
  ...reads('layout', ['get']),
  ...reads('lock', ['status']),
  ...reads('machines', ['descriptors', 'list', 'listWithRepos']),
  ...reads('memory', ['export', 'preview', 'search']),
  ...reads('messages', ['ledger', 'records', 'show', 'status']),
  ...reads('models', ['catalog']),
  ...reads('notices', ['list', 'unreadCount']),
  ...reads('operations', ['active', 'history']),
  ...reads('perf', ['snapshot']),
  ...reads('quota', ['history', 'summary']),
  ...reads('repos', ['inferFromPath', 'list', 'listDetailed']),
  ...reads('search', ['query']),
  ...reads('sessions', [
    'activityHistory',
    'concurrencyHistory',
    'contextRead',
    'list',
    'read',
    'recap',
    'resolve',
    'status',
    'transcriptRead',
  ]),
  ...reads('assistantConnections', ['names']), // who created a task, by name
  ...reads('settings', ['viewer']),
  ...reads('setup', ['channel', 'info', 'options', 'provenance']),
  ...reads('snoozes', ['list']),
  ...reads('telemetry', ['preview', 'state']),
  ...reads('updates', ['fleet', 'proposal']),
  ...reads('usage', ['summary']),
  ...reads('workflows', ['bindings', 'get', 'list', 'prime', 'runs', 'status']),
  ...reads('workspace', ['limits']), // plan usage and limits (POD-8443): counts, no secrets
  // Queries that read a credential or a secret, or act beyond reading the workspace's records.
  ['assistantConnections.alerts', 'deny'], // where an assistant is told about its tasks
  ['assistantConnections.list', 'deny'], // connected assistants; a support member has none
  ['assistantConnections.choices', 'deny'], // what an assistant can be told to remember
  ['cloud.agentSetup', 'deny'],
  ['cloud.settings', 'deny'],
  ['cloud.deletePreview', 'deny'],
  ['cloud.projectEnvironment', 'deny'],
  ['cloud.projectLog', 'deny'],
  ['connect.check', 'deny'], // reaches out from the server
  ['credentials.chatgptSignInStatus', 'deny'], // a credential sign-in
  ['credentials.list', 'deny'], // credentials
  ['credentials.serverAiStatus', 'deny'], // credentials
  ['credentials.signInStatus', 'deny'], // a credential sign-in
  ['files.read', 'deny'], // reads files on a machine
  ['issues.linearSearch', 'deny'], // calls Linear with a stored credential
  ['machineQueries.ask', 'deny'], // asks a machine
  ['quota.refresh', 'deny'], // calls a provider with a credential
  ['settings.secretPresence', 'deny'], // secrets
  ['setup.commandFor', 'deny'], // mints a pairing command
  ['updates.checkSpace', 'deny'], // asks machines
  ['vault.status', 'deny'], // the vault
  // Every write.
  ...writes('assistantConnections', ['revoke', 'setAlerts', 'testAlerts', 'update']),
  ...writes('auth', ['setDisplayName', 'setEmail', 'setLoginRequired', 'setPassword']),
  ...writes('automations', ['create', 'remove', 'setEnabled', 'update']),
  ...writes('credentials', [
    'add',
    'allowMachine',
    'chatgptSignInComplete',
    'chatgptSignInStart',
    'disallowMachine',
    'login',
    'placementRemoval',
    'projectEnvironment',
    'remove',
    'rename',
    'renew',
    'share',
    'signInCancel',
    'signInStart',
    'unshare',
    'useOnMyMachines',
  ]),
  ...writes('desktop', ['act', 'frame']),
  ...writes('discovery', ['refreshRepos', 'scanFolder', 'scanMachine']),
  ...writes('files', ['write']),
  ...writes('hosts', ['reclaimInventory']),
  ...writes('interactions', ['answer']),
  ...writes('issues', [
    'action',
    'addComment',
    'addSession',
    'addShell',
    'answerQuestion',
    'applySuggestion',
    'archive',
    'attachSession',
    'claim',
    'cleanup',
    'clearNeedsHuman',
    'close',
    'create',
    'defer',
    'delete',
    'deleteComment',
    'depAdd',
    'depRemove',
    'dismissAssignment',
    'dismissSuggestion',
    'duplicate',
    'editComment',
    'join',
    'mailClaim',
    'mailInbox',
    'mailSend',
    'markRead',
    'markUnread',
    'move',
    'panelApply',
    'promote',
    'refreshAssistant',
    'reparent',
    'restore',
    'restoreTextRevision',
    'setCoordinator',
    'setLabels',
    'setNeedsHuman',
    'setPlacement',
    'setState',
    'setTucked',
    'share',
    'start',
    'stop',
    'subscriptionAdd',
    'supersede',
    'undefer',
    'unshare',
    'update',
  ]),
  ...writes('layout', ['clear', 'set']),
  ...writes('lock', ['acquire', 'cancel', 'release', 'renew', 'steal']),
  ...writes('logs', ['crash', 'forward', 'setDaemonLevel', 'setLevel']),
  ...writes('machines', [
    'adopt',
    'applyUpdate',
    'moveServer',
    'pairingCode',
    'revoke',
    'share',
    'supersede',
    'transferOwnership',
    'uninstall',
    'unshare',
  ]),
  ...writes('messages', [
    'awaitAgent',
    'cancel',
    'dismiss',
    'dismissNotice',
    'inbox',
    'reply',
    'send',
    'spawnAgent',
  ]),
  ...writes('operations', ['action', 'cancel', 'settleAsk']),
  ...writes('perf', ['report', 'reset']),
  ...writes('repos', [
    'add',
    'addMany',
    'cloneGithub',
    'createFolder',
    'createRepo',
    'remove',
    'renameFolder',
    'setDefaultParentBranch',
    'setPrefix',
  ]),
  ...writes('sessions', [
    'answerAskUserQuestion',
    'ask',
    'configure',
    'continue',
    'create',
    'dismissOffer',
    'handoff',
    'hibernate',
    'interrupt',
    'kill',
    'markRead',
    'markUnread',
    'rename',
    'resume',
    'resumeAndSend',
    'resurrect',
    'sendText',
    'setArchived',
    'setWorkState',
    'stop',
    'switchCredential',
    'uploadImage',
  ]),
  ...writes('settings', ['clearSecret', 'setSecret']),
  ...writes('setup', ['activate', 'complete', 'connect', 'join', 'setChannel']),
  ...writes('shells', ['forWorktree']),
  ...writes('snoozes', ['clear', 'set']),
  ...writes('sync', ['submit']),
  ...writes('telemetry', ['recordGithubStar', 'resetId', 'set']),
  ...writes('updates', [
    'approveProposal',
    'checkNow',
    'repairCompatibility',
    'repairPayload',
    'retry',
    'start',
  ]),
  ...writes('vault', ['reset']),
  ...writes('workflows', [
    'adopt',
    'assignStep',
    'checkpoint',
    'create',
    'fork',
    'publish',
    'retry',
    'revise',
    'skip',
  ]),
])

/**
 * EVERY COMMAND OF `sync.submit` (the composed registry's names, `SYNC_REGISTRATIONS`). Each
 * is a write, so each is denied; `sync.submit` itself is denied above, and the front door
 * refuses a support member a second time by these rows.
 */
export const SUPPORT_COMMAND_RULES: ReadonlyMap<string, SupportRule> = new Map<string, SupportRule>(
  [
    ...writes('approvals', ['request']),
    ...writes('automations', ['create', 'remove', 'setEnabled', 'update']),
    // Cloud machine lifecycle commands change compute and are never support reads.
    ...writes('cloud', [
      'cancelStart',
      'createMachine',
      'delete',
      'retry',
      'setSleepAfter',
      'sleep',
      'wake',
    ]),
    ...writes('concertmaster', [
      'ack',
      'ask',
      'assign',
      'resolve',
      'respond',
      'retract',
      'say',
      'update',
    ]),
    ...writes('conversations', ['setMeta']),
    ...writes('effects', ['cancel', 'create', 'dismiss']),
    ...writes('issues', [
      'addComment',
      'applySuggestion',
      'archive',
      'attachSession',
      'claim',
      'clearNeedsHuman',
      'close',
      'create',
      'defer',
      'delete',
      'deleteComment',
      'depAdd',
      'depRemove',
      'dismissAssignment',
      'dismissSuggestion',
      'duplicate',
      'editComment',
      'join',
      'mailClaim',
      'mailInbox',
      'mailSend',
      'markRead',
      'markUnread',
      'move',
      'panelApply',
      'promote',
      'reparent',
      'restore',
      'restoreTextRevision',
      'setCoordinator',
      'setLabels',
      'setNeedsHuman',
      'setPlacement',
      'setState',
      'setTucked',
      'share',
      'subscriptionAdd',
      'supersede',
      'undefer',
      'unshare',
      'update',
    ]),
    ...writes('layout', ['clear', 'set']),
    ...writes('machines', [
      'adopt',
      'revoke',
      'setAssignment',
      'share',
      'supersede',
      'transferOwnership',
      'unshare',
    ]),
    ...writes('mail', [
      'ask',
      'awaitObserved',
      'cancel',
      'dismiss',
      'dismissNotice',
      'inboxConsume',
      'pendingReminders',
      'reply',
      'send',
      'spawnAgent',
    ]),
    ...writes('memory', ['correct', 'edit', 'forget', 'pin', 'remove', 'revert', 'undo', 'write']),
    ...writes('notices', ['markAllRead', 'markRead']),
    ...writes('offer', ['clear', 'set']),
    ...writes('records', [
      'agentProfile.create',
      'agentProfile.edit',
      'agentProfile.remove',
      'effect.edit',
      'instancePreferences.edit',
      'issueProjection.create',
      'issueProjection.edit',
      'issueUserState.edit',
      'machine.edit',
      'pin.create',
      'pin.remove',
      'session.edit',
      'session.remove',
      'sessionUserState.edit',
      'sessionUserState.remove',
      'subscription.edit',
      'subscription.remove',
      'tabOrder.edit',
      'tabOrder.remove',
      'userLayout.edit',
      'userLayout.remove',
      'userPreferences.edit',
      'userReadPosition.edit',
      'workflowBinding.edit',
    ]),
    ...writes('repos', ['add', 'addMany', 'remove', 'setDefaultParentBranch', 'setPrefix']),
    ...writes('sessions', [
      'continue',
      'dismissOffer',
      'markRead',
      'markUnread',
      'rename',
      'resumeAndSend',
      'sendText',
      'setArchived',
      'setIssueId',
      'setWorkState',
      'title',
    ]),
    ...writes('shells', ['forWorktree']),
    ...writes('snoozes', ['clear', 'set']),
    ...writes('workflows', [
      'adopt',
      'assignStep',
      'checkpoint',
      'create',
      'fork',
      'publish',
      'retry',
      'revise',
      'skip',
    ]),
  ],
)

/**
 * EVERY MACHINE COMMAND KIND. Running anything on a machine is refused to support, a read-only
 * peek included: the machine is the customer's computer. A `Record` over the kinds, so a kind
 * added to the protocol does not compile until it has a rule here.
 */
export const SUPPORT_MACHINE_COMMAND_RULES: Readonly<Record<MachineCommandKind, SupportRule>> = {
  'test.probe': 'deny',
  'session.interrupt': 'deny',
  'cloud.prepareSleep': 'deny',
  'sandbox.restore': 'deny',
  'cloud.projectSetup': 'deny',
  'cloud.projectResume': 'deny',
  'session.park': 'deny',
  'session.run': 'deny',
  'worktree.free': 'deny',
  'file.write': 'deny',
  'harness.install': 'deny',
  'harness.check': 'deny',
  'harness.back': 'deny',
  'harness.pause': 'deny',
  'harness.resume': 'deny',
  'harness.take-settings': 'deny',
  'harness.remove-changes': 'deny',
  'harness.remove': 'deny',
  'harness.remove-home': 'deny',
  'repo.clone': 'deny',
  'folder.create': 'deny',
  'folder.rename': 'deny',
  'repo.create': 'deny',
  'machine.uninstall': 'deny',
  'machine.update': 'deny',
  'machine.channel': 'deny',
  'machine.stop': 'deny',
  'machine.set-server': 'deny',
  'upload.place': 'deny',
  'login.remove': 'deny',
  'home.remove': 'deny',
  'desktop.clear-sign-ins': 'deny',
  'session.configure': 'deny',
  'session.compact': 'deny',
  'worktree.ensure': 'deny',
  'session.deliver': 'deny',
  'session.retract': 'deny',
  'session.custody': 'deny',
  'peek.bases': 'deny',
  'peek.export': 'deny',
  'peek.import': 'deny',
  'peek.clean': 'deny',
  'home.ensure': 'deny',
  'session.remove': 'deny',
  'branch.tips': 'deny',
  'branch.export': 'deny',
  'branch.import': 'deny',
  'issue.cleanup': 'deny',
  'handoff.prepare': 'deny',
  'handoff.export': 'deny',
  'handoff.import': 'deny',
  'handoff.commit': 'deny',
  'handoff.abort': 'deny',
  'chatgpt.listen': 'deny',
  'session.answer': 'deny',
  'issue.rebase': 'deny',
  'issue.pr': 'deny',
  'issue.merge': 'deny',
}

/** A rule's answer for a procedure: refused unless its row says `read` and it reads. */
export function supportMayCall(path: string, type: string): boolean {
  return SUPPORT_PROCEDURE_RULES.get(path) === 'read' && type !== 'mutation'
}

/** A `sync.submit` command: refused unless its row says `read` (none does). */
export function supportMaySubmit(command: string): boolean {
  return SUPPORT_COMMAND_RULES.get(command) === 'read'
}

/** A machine command kind: refused unless its rule says `read` (none does). */
export function supportMayRunMachineCommand(kind: string): boolean {
  return (SUPPORT_MACHINE_COMMAND_RULES as Readonly<Record<string, SupportRule>>)[kind] === 'read'
}

/**
 * THE EDGE'S RULE FOR EACH ENTRY POINT a member reaches (`WORKSPACE_ENTRY_POINTS` rows bound
 * `member` or `signed-in`, and the fallback `*`). `read`: GET and HEAD only. `procedures`: the
 * tRPC endpoint, whose procedures each have their own rule above. `socket`: a client socket,
 * whose input and control frames refuse a support member where they refuse anyone (terminal
 * input, session control). `deny`: refused. A path not listed (a plugin route, a route added
 * later) is denied.
 */
export const SUPPORT_EDGE_RULES: ReadonlyMap<string, 'read' | 'procedures' | 'socket' | 'deny'> =
  new Map([
    ['/trpc/', 'procedures'],
    ['/sync/', 'read'],
    ['/files/', 'read'],
    ['/client', 'socket'],
    ['/feed', 'socket'],
    // A session's desktop belongs to the session's person alone.
    ['/desktop-stream/', 'deny'],
    ['/auth/status', 'read'],
    // The people routes refuse a non-admin's changes themselves; support reads the directory.
    ['/auth/members/', 'read'],
    // The admin area is an admin's; a support member is none.
    ['/auth/admin/', 'deny'],
    ['/auth/client-sessions', 'read'],
    // Pairing a phone makes a sign-in of the workspace: never under a grant.
    ['/auth/mobile-pair/start', 'deny'],
    ['/auth/mobile-pair/approve', 'deny'],
    ['/auth/mobile-pair/deny', 'deny'],
    ['*', 'deny'],
  ])

/** The routes under a `read` entry point that read with a POST: their body is the query. */
export const SUPPORT_READING_POSTS: ReadonlySet<string> = new Set(['/sync/collections'])

/**
 * Whether the edge admits a support member's request to an entry point. `routed` is the
 * request's path (the workspace's prefix removed), for the reads that are a POST.
 */
export function supportEdgeAdmits(
  path: string,
  method: string,
  upgrade: boolean,
  routed: string,
): boolean {
  const rule = SUPPORT_EDGE_RULES.get(path) ?? 'deny'
  if (rule === 'procedures') return !upgrade
  if (rule === 'socket') return upgrade
  if (rule === 'read') {
    if (upgrade) return false
    if (method === 'GET' || method === 'HEAD') return true
    return method === 'POST' && SUPPORT_READING_POSTS.has(routed)
  }
  return false
}

/** One request a support member made, as the audit trail records it. */
export interface SupportAccess {
  /** The grant: its membership's member id. */
  readonly grantId: string
  /** The staff account the grant admits. */
  readonly accountId: string
  /** The route or procedure: `GET /sync/bootstrap`, `trpc issues.get`, `socket /client`. */
  readonly route: string
  /** Whether it was served or refused. */
  readonly outcome: 'applied' | 'refused'
}

/** Where a support request is recorded: the workspace's audit trail. */
export interface SupportAccessTrail {
  append(row: SettingsAuditRow): Promise<void>
}

/** Writes one support request to the trail (`support.access`, action `request`). */
export async function recordSupportAccess(
  trail: SupportAccessTrail,
  access: SupportAccess,
  now: Date = new Date(),
): Promise<void> {
  await trail.append(
    supportAccessRow({
      action: 'request',
      grantId: access.grantId,
      accountId: access.accountId,
      route: access.route,
      outcome: access.outcome,
      now: now.toISOString(),
    }),
  )
}

/**
 * The recorder a request's tRPC context carries (`Context.supportAccess`): each procedure a support
 * member calls goes on the trail, under the grant that admitted them. None for anyone else.
 */
export function supportAccessOf(
  resolution: MemberResolution,
  trail: SupportAccessTrail,
): ((route: string, outcome: SupportAccess['outcome']) => Promise<void>) | undefined {
  if (resolution.kind !== 'member' || !isSupportPrincipal(resolution.principal)) return undefined
  const { memberId, accountId } = resolution
  return (route, outcome) =>
    recordSupportAccess(trail, { grantId: memberId, accountId, route, outcome })
}

/** The staff accounts the plugins name, joined; undefined when no plugin answers (self-hosted). */
export type SupportStaffOf = () => Promise<readonly SupportStaffAccount[]>

/** The plugins' {@link PodiumPlugin.supportStaff} hooks as one function, or none at all. */
export function supportStaffOf(
  plugins: readonly Pick<PodiumPlugin, 'supportStaff'>[] | undefined,
): SupportStaffOf | undefined {
  const hooks = (plugins ?? []).flatMap((plugin) =>
    plugin.supportStaff ? [plugin.supportStaff.bind(plugin)] : [],
  )
  if (hooks.length === 0) return undefined
  return async () => {
    const seen = new Map<string, SupportStaffAccount>()
    for (const hook of hooks) {
      for (const account of await hook()) {
        if (!seen.has(account.accountId)) seen.set(account.accountId, account)
      }
    }
    return [...seen.values()]
  }
}

/** The lengths an admin may choose for a consent grant, in hours (POD-8549). */
export const SUPPORT_CONSENT_HOURS = [4, 24, 72] as const
