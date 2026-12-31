/**
 * EVERY ENTRY POINT OF THE SERVER, WITH ITS VERDICT (POD-8185; design "API without session
 * objects", POD-8105, section 1 and 3.3 item 4).
 *
 * One row per tRPC procedure, per registration of `sync.submit` (each is a write of its own),
 * per HTTP route and per socket. The verdict says how the entry point is served by a process
 * with only the `api` role:
 *
 *   a  database only already;
 *   b  database only after a change;
 *   c  is or becomes a machine command;
 *   d  is or becomes a machine query through the relay (POD-8030);
 *   e  live traffic of the machine process (a socket the client app opens to it);
 *   f  deleted.
 *
 * A row with verdict b to f names the task that changes it (`owners`). `api-surface.census.test.ts`
 * walks the served router, the composed `sync.submit` registry and `WORKSPACE_ENTRY_POINTS`,
 * and fails for an entry point without a row and for a row without an entry point.
 *
 * THE DRIVEN SET. A row in {@link API_DRIVEN} is sent by the api-alone harness
 * (`test-support/api-alone.ts`) to a process with only the `api` role and to a combined
 * process, and must answer the same, write the same rows and log the same changes, and build
 * nothing live (docs/agents/testing.md, "The api-alone harness"). It starts EMPTY
 * (POD-8185): every task that converts an entry point adds its row in the same commit. A read
 * is one line here; a write also gets its hand-written inputs in `test-support/api-alone-inputs.ts`.
 *
 * Seeded from section 1 of the design (at 24b591a449) against the router of
 * integrate/6951-cloud-hosting at 9de6130303: the Telegram procedures are gone (POD-8233),
 * `git.*`, `files.list`, `files.search`, `hosts.memoryBreakdown` and `models.refresh` no longer
 * exist, the shipper's procedures and `issues.deliveryReceipt` went with POD-8250, and
 * `effects.list`, `effects.wait` and `quota.refresh` are new (believed verdicts).
 */

export type Verdict = 'a' | 'b' | 'c' | 'd' | 'e' | 'f'

export type EntryKind = 'trpc' | 'sync' | 'http' | 'socket' | 'hook' | 'unix'

export interface SurfaceRow {
  /** `trpc:<procedure>`, `sync:<registration>`, `http:<METHOD> <path>`, `socket:<path>`, `hook:…`, `unix:…`. */
  readonly entry: string
  readonly kind: EntryKind
  readonly verdict: Verdict
  /** The tasks that change it (verdict b to f); empty for verdict a. */
  readonly owners: readonly string[]
  /** For HTTP and socket rows: the `WORKSPACE_ENTRY_POINTS` path it is served under. */
  readonly edge?: string
  /** Whether the api-alone harness drives it: the row is in {@link API_DRIVEN}. */
  readonly driven: boolean
}

/**
 * THE ROWS THE API-ALONE HARNESS DRIVES, by entry. POD-8185 left it empty; POD-8186 converted the
 * session's name, POD-8157 a person's read mark and snooze, POD-8164 the perf diagnostics, the
 * log levels, an agent's wait and a record's wait, POD-8156 a session's columns and an issue's sessions, POD-8163 the transcript,
 * context reads (their machine answers through `answerMachineQueries` in the harness), POD-8161
 * the session commands created from rows, POD-8364 the starts whose ids a later read shows.
 * Add a row here in the commit that converts it; a write's inputs go in
 * `test-support/api-alone-inputs.ts`.
 */
export const API_DRIVEN: ReadonlySet<string> = new Set<string>([
  // The session's name, by row (POD-8186).
  'trpc:sessions.rename',
  'sync:sessions.rename',
  'sync:sessions.title',
  // A person's read mark and snooze, by row (POD-8157).
  'trpc:sessions.markRead',
  'trpc:sessions.markUnread',
  'trpc:snoozes.set',
  'trpc:snoozes.clear',
  'trpc:snoozes.list',
  'sync:sessions.markRead',
  'sync:sessions.markUnread',
  'sync:snoozes.set',
  'sync:snoozes.clear',
  // A session's columns and an issue's sessions, by row (POD-8156).
  'trpc:sessions.setArchived',
  'trpc:sessions.setWorkState',
  'trpc:sessions.dismissOffer',
  'sync:sessions.setArchived',
  'sync:sessions.setWorkState',
  'sync:sessions.dismissOffer',
  'sync:sessions.setIssueId',
  'trpc:issues.attachSession',
  'trpc:issues.join',
  'trpc:issues.claim',
  'trpc:issues.archive',
  'trpc:issues.close',
  'trpc:issues.delete',
  'trpc:issues.restore',
  'trpc:issues.update',
  'trpc:issues.promote',
  'trpc:issues.supersede',
  'trpc:issues.duplicate',
  'sync:records.issueProjection.edit',
  'sync:records.sessionUserState.edit',
  'sync:records.sessionUserState.remove',
  // The issue and workflow writes and reads (POD-8328): every branch on a seeded issue in both
  // the tRPC route and the sync.submit registration.
  'trpc:issues.closeEligibleEpics',
  'trpc:issues.collaborators',
  'trpc:issues.linearSearch',
  ...[
    'addComment',
    'clearNeedsHuman',
    'defer',
    'deleteComment',
    'depAdd',
    'depRemove',
    'dismissAssignment',
    'dismissSuggestion',
    'editComment',
    'markUnread',
    'move',
    'panelApply',
    'reparent',
    'restoreTextRevision',
    'setCoordinator',
    'setLabels',
    'setNeedsHuman',
    'setPlacement',
    'setState',
    'setTucked',
    'share',
    'subscriptionAdd',
    'undefer',
    'unshare',
    'mailClaim',
    'mailInbox',
  ].flatMap((name) => [`trpc:issues.${name}`, `sync:issues.${name}`]),
  'trpc:workflows.fork',
  'sync:workflows.fork',
  'trpc:workflows.publish',
  'sync:workflows.publish',
  'trpc:workflows.revise',
  'sync:workflows.revise',
  // The database services on the data composition (POD-8187): the reads of design 8.2.
  'trpc:layout.get',
  'trpc:notices.list',
  'trpc:notices.unreadCount',
  'trpc:agentProfiles.list',
  'trpc:agentProfiles.show',
  'trpc:agentProfiles.export',
  'trpc:memory.preview',
  'trpc:memory.search',
  'trpc:memory.export',
  'trpc:settings.viewer',
  'trpc:credentials.rename',
  'trpc:credentials.share',
  // A sign-in taken back, with the stops of the sessions that ran on it (POD-8188).
  'trpc:credentials.unshare',
  // A ChatGPT sign-in's status, from its attempt and its listener's rows (POD-8189).
  'trpc:credentials.chatgptSignInStatus',
  'trpc:settings.secretPresence',
  'trpc:search.query',
  'trpc:conversations.search',
  'trpc:features.state',
  'trpc:cost.tasks',
  'trpc:telemetry.preview',
  'trpc:telemetry.state',
  'trpc:auth.profile',
  'trpc:auth.status',
  'trpc:setup.channel',
  'trpc:setup.info',
  'trpc:setup.options',
  'trpc:setup.provenance',
  'trpc:setup.commandFor',
  'trpc:cloud.capabilities',
  'trpc:cloud.agentSetup',
  'trpc:cloud.settings',
  'trpc:cloud.deletePreview',
  'trpc:cloud.projectEnvironment',
  'trpc:cloud.projectLog',
  'trpc:credentials.projectEnvironment',
  'trpc:lock.status',
  'trpc:workflows.bindings',
  'trpc:workflows.get',
  'trpc:workflows.list',
  'trpc:workflows.prime',
  'trpc:workflows.runs',
  'trpc:workflows.status',
  'trpc:automations.list',
  'trpc:automations.runs',
  'trpc:messages.records',
  'trpc:interactions.list',
  'trpc:interactions.forSession',
  'trpc:repos.list',
  'trpc:repos.listDetailed',
  'trpc:repos.inferFromPath',
  // The repository writes and a person's rescan: the fleet gate and the default machine from
  // rows (POD-8162); the machine queries go through the relay (POD-8196).
  'trpc:repos.add',
  'trpc:repos.addMany',
  'trpc:repos.setPrefix',
  'trpc:repos.setDefaultParentBranch',
  'trpc:repos.remove',
  'trpc:discovery.refreshRepos',
  // An added root's origin and a folder scan, asked of the machine through the relay (POD-8196):
  // the writes through `sync.submit` too, and the scans as effect records M runs.
  // The machine writes on rows (POD-8188), through a fleet sync path that reads no registry.
  'trpc:machines.adopt',
  'trpc:machines.share',
  'trpc:machines.unshare',
  'trpc:machines.supersede',
  'trpc:machines.transferOwnership',
  'trpc:machines.revoke',
  // Not `machines.pairingCode`: its code is a fresh secret, so its row differs in every world.
  'sync:machines.adopt',
  'sync:machines.share',
  'sync:machines.unshare',
  'sync:machines.supersede',
  'sync:machines.transferOwnership',
  'sync:machines.revoke',
  'sync:machines.setAssignment',
  'sync:repos.add',
  'sync:repos.addMany',
  'sync:repos.setPrefix',
  'sync:repos.setDefaultParentBranch',
  'sync:repos.remove',
  'trpc:discovery.scanFolder',
  'trpc:discovery.scanMachine',
  'trpc:issues.blocked',
  'trpc:issues.children',
  'trpc:issues.comments',
  'trpc:issues.count',
  'trpc:issues.depReport',
  'trpc:issues.events',
  'trpc:issues.findDuplicates',
  'trpc:issues.graph',
  'trpc:issues.labelList',
  'trpc:issues.mailPending',
  'trpc:issues.resolveRefs',
  'trpc:issues.search',
  'trpc:issues.searchNormalized',
  'trpc:issues.stats',
  'trpc:issues.subscriptionList',
  'trpc:issues.textRevisions',
  'trpc:effects.list',
  'trpc:quota.history',
  // Reads found already on rows (POD-8408).
  'trpc:credentials.signInStatus',
  'trpc:models.catalog',
  'trpc:updates.proposal',
  // Its writes: each with a case per branch in `test-support/api-alone-inputs.ts`.
  'trpc:automations.create',
  'trpc:automations.update',
  'trpc:automations.setEnabled',
  'trpc:automations.remove',
  'trpc:layout.set',
  'trpc:layout.clear',
  'trpc:auth.setLoginRequired',
  'trpc:telemetry.set',
  'trpc:telemetry.resetId',
  'trpc:setup.complete',
  'trpc:lock.acquire',
  'trpc:lock.release',
  'trpc:lock.renew',
  'trpc:lock.cancel',
  'trpc:lock.steal',
  'trpc:workflows.create',
  'trpc:logs.crash',
  'trpc:settings.setSecret',
  'trpc:settings.clearSecret',
  'sync:automations.create',
  'sync:workflows.create',
  'sync:notices.markRead',
  'sync:notices.markAllRead',
  // A session's lifecycle wish, by row (POD-8158).
  'trpc:sessions.stop',
  'trpc:sessions.hibernate',
  'trpc:sessions.resurrect',
  'sync:records.session.edit',
  // A process's own diagnostics, named by the process that answers (POD-8164).
  'trpc:perf.report',
  'trpc:perf.snapshot',
  'trpc:perf.reset',
  // A client app's and a daemon's log level, by row (POD-8164).
  'trpc:logs.setLevel',
  'trpc:logs.setDaemonLevel',
  // An agent's wait, woken by the change log of any process; its claim is a row (POD-8164).
  'trpc:messages.awaitAgent',
  'sync:mail.awaitObserved',
  // A machine command's record, read until it ends; woken by any process's change (POD-8164).
  'trpc:effects.wait',
  // A session's transcript and its context, asked of the machine (POD-8163), and the usage
  // summary, whose machine check reads the ownership rows (POD-8162).
  'trpc:sessions.transcriptRead',
  'trpc:sessions.read',
  'trpc:sessions.recap',
  'trpc:sessions.contextRead',
  'trpc:usage.summary',
  // The session commands created from rows: each writes its rows and its record or machine
  // command in the request, and the machine process runs it (POD-8161).
  'trpc:sessions.create',
  'trpc:sessions.resume',
  'trpc:sessions.continue',
  'trpc:sessions.switchCredential',
  'trpc:sessions.uploadImage',
  'trpc:sessions.answerAskUserQuestion',
  'trpc:shells.forWorktree',
  'sync:concertmaster.assign',
  'trpc:issues.stop',
  // The starts: each mints ids a later read shows, named by creation order in each world
  // (POD-8364); `refreshAssistant` runs on M (POD-8161 acceptance 5b).
  'trpc:issues.start',
  'trpc:issues.addSession',
  'trpc:issues.addShell',
  'trpc:issues.refreshAssistant',
  'trpc:issues.create',
  'sync:issues.create',
  // An agent's spawn: a launch record on rows, the mail gate's ownership from rows (POD-8162).
  'trpc:messages.spawnAgent',
  // A message to a running agent and to a parked one it wakes, from the session's row (POD-8383).
  'trpc:messages.send',
  // A queued message taken back, from its rows (POD-8408).
  'trpc:messages.cancel',
  // The recorders' saved events (POD-8408).
  'trpc:sessions.concurrencyHistory',
  'trpc:sessions.activityHistory',
  // The Concertmaster agent's own conversation, sent as the agent (POD-8408).
  'sync:concertmaster.say',
  'sync:concertmaster.ack',
  'sync:concertmaster.ask',
  'sync:concertmaster.update',
  'sync:concertmaster.resolve',
  'sync:concertmaster.retract',
  // Session and machine reads from rows (POD-8162).
  'trpc:sessions.list',
  'trpc:sessions.status',
  'trpc:sessions.resolve',
  'trpc:messages.inbox',
  'trpc:messages.dismiss',
  'trpc:messages.dismissNotice',
  'trpc:messages.show',
  'trpc:messages.status',
  'trpc:messages.ledger',
  'trpc:issues.deck',
  'trpc:issues.get',
  'trpc:issues.list',
  'trpc:issues.tree',
  'trpc:issues.seat',
  'trpc:issues.prime',
  'trpc:issues.epicStatus',
  'trpc:issues.stale',
  'trpc:issues.ready',
  'trpc:issues.markRead',
  'trpc:machines.list',
  'trpc:machines.listWithRepos',
  'trpc:machines.descriptors',
  'trpc:discovery.lastMachineScan',
  'trpc:credentials.list',
  'trpc:credentials.serverAiStatus',
  // The operations' rows in any process; a start's record runs in the machine process (POD-8127).
  'trpc:operations.active',
  'trpc:operations.history',
  'trpc:operations.cancel',
  'trpc:operations.action',
  'trpc:operations.settleAsk',
  'trpc:updates.start',
  'trpc:updates.retry',
])

type Spec = readonly [verdict: Verdict, owners: readonly string[]]

const A: Spec = ['a', []]
const spec = (verdict: Exclude<Verdict, 'a'>, ...owners: string[]): Spec => [verdict, owners]

/** The procedures of one router, each with its verdict. */
function procedures(
  router: string,
  groups: readonly (readonly [names: readonly string[], verdict: Spec])[],
): [string, Spec][] {
  return groups.flatMap(([names, verdict]) =>
    names.map((name): [string, Spec] => [`${router}.${name}`, verdict]),
  )
}

/** Every tRPC procedure, by name (design 1.1). */
export const PROCEDURE_VERDICTS: ReadonlyMap<string, Spec> = new Map<string, Spec>([
  // The bound workspace's plan usage and the caller's role; no live session service.
  ...procedures('workspace', [[['limits'], A]]),
  ...procedures('sessions', [
    // By row, with no session object, in every process (POD-8186).
    [['rename'], A],
    // By row, with no session object, in every process (POD-8156).
    [['setArchived', 'setWorkState', 'dismissOffer'], A],
    // A person's read mark, by row, in every process (POD-8157).
    [['markRead', 'markUnread'], A],
    // A lifecycle wish, by row; the machine link's holder acts on it (POD-8158).
    [['stop', 'hibernate', 'resurrect'], A],
    [['kill'], spec('c', 'POD-8066')],
    [['create', 'resume', 'continue', 'switchCredential'], spec('c', 'POD-8161', 'POD-8068')],
    [['interrupt'], spec('c', 'POD-8016')],
    [['configure'], spec('c', 'POD-8065')],
    [['answerAskUserQuestion'], spec('c', 'POD-8108', 'POD-8161')],
    [['sendText', 'resumeAndSend', 'ask'], spec('c', 'POD-8062')],
    [['handoff'], spec('c', 'POD-8072')],
    // Held on rows, or placed by an `upload.place` record, from rows (POD-8109, POD-8161).
    [['uploadImage'], A],
    // From rows (POD-8162).
    [['list', 'status', 'resolve'], A],
    [['read', 'recap', 'transcriptRead', 'contextRead'], spec('d', 'POD-8163')],
    // The saved events of the machine process's recorders, read in any process (POD-8408).
    [['concurrencyHistory', 'activityHistory'], A],
  ]),
  // A person's snooze, by row, in every process (POD-8157).
  ...procedures('snoozes', [[['set', 'clear', 'list'], A]]),
  // The api services' entry point; each registration is a row of its own (POD-8158).
  ...procedures('sync', [[['submit'], A]]),
  ...procedures('messages', [
    // A running agent's turn is a queued row and its delivery (POD-8372), a parked agent's with
    // the run that wakes it (POD-8383); a shell's terminal stays the machine's.
    [['send'], spec('c', 'POD-8062', 'POD-8372', 'POD-8383')],
    // A reply is a send; a cancel withdraws the queued row, or a `session.retract` asks the
    // machine, from rows (POD-8408).
    [['reply', 'cancel'], spec('c', 'POD-8062')],
    // The start is a record on rows (POD-8161); the mail gate's policy reads machine ownership from
    // rows (POD-8162).
    [['spawnAgent'], spec('c', 'POD-8068', 'POD-8161')],
    // Re-read at each wake-up of the change log, from any process (POD-8164).
    [['awaitAgent'], A],
    [['records'], A],
    // The mail gate's policy reads machine ownership from rows (POD-8162).
    [['inbox', 'dismiss', 'dismissNotice', 'show', 'status', 'ledger'], A],
  ]),
  ...procedures('interactions', [
    [['list', 'forSession'], A],
    [['answer'], spec('c', 'POD-8108')],
  ]),
  ...procedures('issues', [
    [
      [
        'blocked',
        'children',
        'closeEligibleEpics',
        'collaborators',
        'comments',
        'count',
        'depReport',
        'events',
        'findDuplicates',
        'graph',
        'labelList',
        'mailPending',
        'resolveRefs',
        'search',
        'searchNormalized',
        'stats',
        'subscriptionList',
        'textRevisions',
        'linearSearch',
        'addComment',
        'clearNeedsHuman',
        'defer',
        'deleteComment',
        'depAdd',
        'depRemove',
        'dismissAssignment',
        'dismissSuggestion',
        'editComment',
        'markUnread',
        'move',
        'panelApply',
        'reparent',
        'restoreTextRevision',
        'setCoordinator',
        'setLabels',
        'setNeedsHuman',
        'setPlacement',
        'setState',
        'setTucked',
        'share',
        'subscriptionAdd',
        'undefer',
        'unshare',
        'mailClaim',
        'mailInbox',
      ],
      A,
    ],
    // Each checkout's log is a `git.read` query through the relay (POD-8025).
    [['orphans'], spec('d', 'POD-8025')],
    // Their sessions and machines from rows (POD-8162).
    [
      ['deck', 'get', 'list', 'tree', 'seat', 'prime', 'epicStatus', 'stale', 'ready', 'markRead'],
      A,
    ],
    [['doctor', 'preflight'], spec('d', 'POD-8025')],
    [['artifactRead'], spec('d', 'POD-8024')],
    // What they do to the issue's sessions is rows, in every process (POD-8156).
    [['applySuggestion', 'supersede', 'duplicate', 'restore'], A],
    // A parent-branch change's git refresh is one machine query after the commit, no timer and
    // no in-flight map (POD-8188).
    [['update', 'promote'], A],
    [['attachSession', 'join', 'claim', 'archive', 'close', 'delete'], A],
    // An effect record, created on rows from the kinds as data (POD-8161); its run, in the
    // machine process, stops the issue's sessions by row (`stopIssueRows`, POD-8156).
    [['stop'], spec('c', 'POD-8161')],
    [['create'], spec('c', 'POD-8161')],
    [['mailSend'], spec('c', 'POD-8062')],
    [['answerQuestion'], spec('c', 'POD-8108')],
    [['start', 'addSession', 'addShell', 'refreshAssistant'], spec('c', 'POD-8068', 'POD-8161')],
    // The merge action and the worktree cleanup run on the machine (POD-8069 makes the cleanup
    // a machine command; POD-8126 was superseded by POD-8250).
    [['action', 'cleanup'], spec('c', 'POD-8069')],
  ]),
  ...procedures('lock', [
    [['status'], A],
    // A holder's session is running by its row (POD-8187).
    [['acquire', 'cancel', 'release', 'renew', 'steal'], A],
  ]),
  ...procedures('workflows', [
    [['bindings', 'get', 'list', 'prime', 'runs', 'status'], A],
    // An agent caller's session from its row (POD-8187).
    [['create', 'fork', 'publish', 'revise'], A],
    // The coordinator notice is saved in the advance's transaction (POD-8188), its session read
    // from rows (POD-8162); it reaches the session as a queued row and its `session.deliver`
    // (POD-8372, POD-8383).
    [['adopt', 'assignStep', 'checkpoint', 'retry', 'skip'], A],
  ]),
  ...procedures('automations', [
    [['list', 'runs'], A],
    // The parking facts follow the automation records in the machine process (POD-8187).
    [['create', 'update', 'remove', 'setEnabled'], A],
  ]),
  ...procedures('cloud', [
    // Capabilities use the plan and settings. The caller's setup report reads the
    // saved workspace bundle. Neither read needs a live machine (POD-8516, POD-9347).
    [['capabilities', 'agentSetup', 'projectEnvironment', 'projectLog'], A],
    [['deletePreview'], A],
    // Only the admin view requests provider capacity from the control plane (POD-9339).
    [['settings'], A],
  ]),
  // Checks on rows; the action is the live control kind `desktop.act` and the picture the link
  // holder's `desktop.frame`, both over the relay (POD-8123).
  ...procedures('desktop', [
    [['act'], spec('d', 'POD-8123')],
    [['frame'], spec('d', 'POD-8123')],
  ]),
  ...procedures('shells', [[['forWorktree'], spec('c', 'POD-8110', 'POD-8161')]]),
  ...procedures('files', [
    [['read'], spec('d', 'POD-8024')],
    [['write'], spec('c', 'POD-8060')],
  ]),
  ...procedures('machineQueries', [[['ask'], spec('d', 'POD-8030')]]),
  ...procedures('machines', [
    // Rows, and `machine_links` for who is connected (POD-8162).
    [['list', 'listWithRepos', 'descriptors'], A],
    // The writes are rows (POD-8188, `modules/machines/writes.ts`); each answers with the
    // caller's machines from rows (POD-8162), and the synced ones run in the fleet sync path,
    // which reads no registry (POD-8196).
    [['adopt', 'share', 'unshare', 'supersede', 'transferOwnership', 'revoke', 'pairingCode'], A],
    // A record (`machine.update`, `server.move`) or a command (`machine.uninstall`) on rows, run by
    // the machine process; the route waits on the rows and answers the caller's machines from
    // rows (POD-8127).
    [['applyUpdate', 'moveServer', 'uninstall'], A],
  ]),
  ...procedures('repos', [
    [['list', 'listDetailed', 'inferFromPath'], A],
    // The repository registry is an api service (POD-8196): rows, and the `checkout.scan` and
    // `git.read` queries through the relay. The fleet gate's ownership and a default machine
    // for a write that names none are rows (POD-8162).
    [['remove', 'setPrefix'], A],
    [['setDefaultParentBranch', 'add', 'addMany'], spec('d', 'POD-8196')],
    [['cloneGithub', 'createFolder', 'createRepo', 'renameFolder'], spec('c', 'POD-8060')],
  ]),
  ...procedures('discovery', [
    // Under the scan's fleet gate, which reads machine ownership from rows (POD-8162).
    [['lastMachineScan'], A],
    // A person's rescan asks each machine `machine.refresh` (POD-8196); the machines it may use
    // are the machine list, from rows (POD-8162).
    [['refreshRepos'], spec('d', 'POD-8196')],
    // Effect records whose executors ask `checkout.scan` (POD-8191) in the machine process; an
    // api process creates one from the effect kinds as data (POD-8161) and waits on its row.
    [['scanFolder', 'scanMachine'], spec('c', 'POD-8161', 'POD-8196')],
  ]),
  ...procedures('hosts', [[['reclaimInventory'], spec('d', 'POD-8026')]]),
  ...procedures('credentials', [
    // Rows, and `machine_links` for who is connected (POD-8162).
    [['list', 'serverAiStatus'], A],
    // The attempt's row (POD-8111, POD-8106).
    [['signInStatus'], A],
    // The attempt row and its listener's command row (POD-8189).
    [['chatgptSignInStatus'], A],
    [['signInStart', 'signInCancel', 'login', 'renew'], spec('c', 'POD-8106', 'POD-8027')],
    // The attempt and its `chatgpt.listen` in one transaction; a paste cancels it (POD-8189).
    [['chatgptSignInStart', 'chatgptSignInComplete'], spec('c', 'POD-8189')],
    [['rename', 'share', 'projectEnvironment'], A],
    // A pasted key is verified by the data composition's credential health (POD-8190).
    [['add'], A],
    // Its stops are judged from rows and saved in its transaction (POD-8188).
    [['unshare'], A],
    [['remove'], spec('c', 'POD-8060')],
    // A removal retried: a run and its machine command (POD-8075), through the data
    // composition's credential health (POD-8190).
    [['placementRemoval'], spec('c', 'POD-8187')],
    [['allowMachine', 'disallowMachine', 'useOnMyMachines'], spec('c', 'POD-8027')],
  ]),
  // The saved catalog row of the machine (POD-8008).
  ...procedures('models', [[['catalog'], A]]),
  ...procedures('operations', [
    // The `operations` rows through the data composition's store (POD-8127).
    [['active', 'history'], A],
    // A missing or ended operation is answered from the rows; a live one reaches the engine,
    // which runs only on the single-process self-hosted server (POD-8160 option c) through the
    // update rollout (`Context.updateRollout`, POD-8190): a process without the machine role
    // refuses with `SELF_HOSTED_ONLY_MESSAGE`. POD-7710 moves the engine after POD-8469.
    [['action', 'cancel', 'settleAsk'], A],
  ]),
  ...procedures('updates', [
    // Self-hosted only (POD-8160, operator option c; POD-8408): server updates and their rollout
    // (a machine's re-delivery included) run on the single-process self-hosted server. A process
    // without the machine role is hosted, and refuses with `SELF_HOSTED_ONLY_MESSAGE` before any
    // machine process is asked.
    [['fleet', 'checkNow', 'repairPayload', 'checkSpace'], A],
    // The development publisher is the self-hosted process's own (POD-8130): an api-only process
    // has none, answers no proposal and refuses an approval in its words.
    [['proposal', 'approveProposal'], A],
    // A `server.update` record the machine process runs with its own ports; the answer from the
    // rows (POD-8127). A restart for the web app is the request's own server port: an api-only
    // process has none and refuses in its words.
    [['start', 'retry', 'repairCompatibility'], A],
  ]),
  ...procedures('logs', [
    // A stored crash is a data event (POD-8187).
    [['forward', 'crash'], A],
    // A level is a saved row; the processes holding client sockets and daemon links act on its
    // wake-up or nudge (POD-8164).
    [['setLevel', 'setDaemonLevel'], A],
  ]),
  // Per process by nature: each answer names the process whose numbers it holds (POD-8164).
  ...procedures('perf', [[['report', 'snapshot', 'reset'], A]]),
  ...procedures('settings', [
    // No bus: the machine process follows the settings records (POD-8187).
    [['viewer', 'secretPresence', 'setSecret', 'clearSecret'], A],
  ]),
  ...procedures('setup', [
    [['channel', 'commandFor', 'info', 'options', 'provenance', 'activate', 'join'], A],
    // The host machine's setup by rows (`HostSetup`, POD-8187).
    [['complete'], A],
    // The channel is a row. Its target refresh is self-hosted only (POD-8160 option c; POD-8408):
    // hosted saves its workspace's channel and refreshes no update target (`ApiUpdateTarget`).
    [['setChannel'], A],
    // It scans nothing (POD-8196 checked): the host's mode and its enrollment.
    [['connect'], spec('c', 'POD-8125')],
  ]),
  ...procedures('auth', [
    [['profile', 'status', 'setDisplayName', 'setEmail', 'setPassword', 'setLoginRequired'], A],
  ]),
  ...procedures('telemetry', [[['preview', 'state', 'recordGithubStar', 'resetId', 'set'], A]]),
  // The workspace store's vault: each process reads the stored data key and its reset guard from
  // the rows (POD-8480), so any process answers.
  ...procedures('vault', [[['status', 'reset'], A]]),
  ...procedures('agentProfiles', [[['list', 'show', 'export'], A]]),
  // The caller's connected assistants (POD-9275): rows, and a job row for a revoke.
  ...procedures('assistantConnections', [
    [['alerts', 'choices', 'list', 'names', 'revoke', 'setAlerts', 'testAlerts', 'update'], A],
  ]),
  ...procedures('memory', [[['preview', 'search', 'export'], A]]),
  ...procedures('notices', [[['list', 'unreadCount'], A]]),
  ...procedures('layout', [[['get', 'set', 'clear'], A]]),
  ...procedures('search', [[['query'], A]]),
  ...procedures('conversations', [[['search'], A]]),
  ...procedures('features', [[['state'], A]]),
  ...procedures('connect', [[['check'], A]]),
  ...procedures('cost', [
    [['tasks'], A],
    // The stored figures, and a transcript's presence as a machine query through the relay
    // (POD-8026).
    [['task', 'taskComparison'], spec('d', 'POD-8026')],
  ]),
  ...procedures('quota', [
    [['history'], A],
    [['summary', 'refresh'], spec('d', 'POD-8026')],
  ]),
  ...procedures('usage', [[['summary'], spec('d', 'POD-8163')]]),
  ...procedures('effects', [
    [['list'], A],
    // From rows, woken by the change notice of any process (POD-8164).
    [['wait'], A],
  ]),
])

/**
 * The registrations of `sync.submit` that are not also a procedure of the same name (design
 * 1.2). One that is, is the procedure's verdict.
 */
export const REGISTRATION_VERDICTS: ReadonlyMap<string, Spec> = new Map<string, Spec>([
  // The api services' approvals (POD-8187).
  ['approvals.request', A],
  // An agent's own conversation, on the api services' rows (POD-8408); an opened ask's inbox
  // notice is a worker reaction on its row (`concertmaster.ask-attention`, POD-8422).
  ...['say', 'ack', 'ask', 'update', 'resolve', 'retract'].map((name): [string, Spec] => [
    `concertmaster.${name}`,
    A,
  ]),
  // The person's writes, on rows (POD-8161): the desktop notification follows the column.
  ['concertmaster.assign', A],
  ['concertmaster.respond', A],
  // Cloud machines: rows and a background job, in any process (POD-8516).
  ['cloud.createMachine', A],
  ['cloud.delete', A],
  ['cloud.sleep', A],
  ['cloud.wake', A],
  ['cloud.retry', A],
  ['cloud.cancelStart', A],
  ['cloud.setSleepAfter', A],
  ['conversations.setMeta', A],
  ['effects.create', spec('c', 'POD-8161')],
  ['effects.cancel', spec('c', 'POD-8015')],
  ['effects.dismiss', A],
  // A row and a machine nudge (POD-8188); the answer and the fleet sync path as machines.*.
  ['machines.setAssignment', A],
  ['mail.send', spec('c', 'POD-8062')],
  ['mail.reply', spec('c', 'POD-8062')],
  ['mail.ask', spec('c', 'POD-8062')],
  ['mail.cancel', spec('c', 'POD-8062')],
  ['mail.spawnAgent', spec('c', 'POD-8068', 'POD-8161')],
  // The parent's claim, a row; the child's provenance read from its row (POD-8164).
  ['mail.awaitObserved', A],
  ['mail.dismiss', A],
  ['mail.dismissNotice', A],
  ['mail.inboxConsume', A],
  ['mail.pendingReminders', A],
  ...['correct', 'edit', 'forget', 'pin', 'remove', 'revert', 'undo', 'write'].map(
    (name): [string, Spec] => [`memory.${name}`, A],
  ),
  ['notices.markRead', A],
  ['notices.markAllRead', A],
  // By row, in every process (POD-8156).
  // The seat check reads the calling session from rows (POD-8162).
  ['offer.set', A],
  ['offer.clear', A],
  ['records.agentProfile.create', A],
  ['records.agentProfile.edit', A],
  ['records.agentProfile.remove', A],
  ['records.effect.edit', spec('c', 'POD-8161')],
  ['records.instancePreferences.edit', A],
  // Files the issue through the api services' issue commands, starting nothing (POD-8187).
  ['records.issueProjection.create', A],
  // Its archive and close reach the sessions by row (POD-8156).
  ['records.issueProjection.edit', A],
  ['records.issueUserState.edit', A],
  // Rows (POD-8188); its gate reads the ownership rows (POD-8162). A channel pin's target refresh
  // after the commit is self-hosted only (POD-8160 option c; POD-8408): hosted refreshes nothing.
  ['records.machine.edit', A],
  ['records.pin.create', A],
  ['records.pin.remove', A],
  // A lifecycle wish and the name label by row (POD-8158); archiving and a work state answer
  // 503 in an api process until POD-8156.
  ['records.session.edit', A],
  ['records.session.remove', spec('c', 'POD-8066')],
  // By row, in every process (POD-8157).
  ['records.sessionUserState.edit', A],
  ['records.sessionUserState.remove', A],
  ['records.subscription.edit', A],
  ['records.subscription.remove', A],
  ['records.tabOrder.edit', A],
  ['records.tabOrder.remove', A],
  ['records.userLayout.edit', A],
  ['records.userLayout.remove', A],
  ['records.userPreferences.edit', A],
  ['records.userReadPosition.edit', A],
  ['records.workflowBinding.edit', A],
  // By row, in every process (POD-8156).
  ['sessions.setIssueId', A],
  // By row, with no session object, in every process (POD-8186).
  ['sessions.title', A],
])

/** The registrations of `sync.submit` (the composed registry's names; the census holds it equal). */
export const SYNC_REGISTRATIONS: readonly string[] = [
  'approvals.request',
  'automations.create',
  'automations.remove',
  'automations.setEnabled',
  'automations.update',
  'cloud.createMachine',
  'cloud.delete',
  'cloud.sleep',
  'cloud.wake',
  'cloud.retry',
  'cloud.cancelStart',
  'cloud.setSleepAfter',
  'concertmaster.ack',
  'concertmaster.ask',
  'concertmaster.assign',
  'concertmaster.resolve',
  'concertmaster.respond',
  'concertmaster.retract',
  'concertmaster.say',
  'concertmaster.update',
  'conversations.setMeta',
  'effects.cancel',
  'effects.create',
  'effects.dismiss',
  'issues.addComment',
  'issues.applySuggestion',
  'issues.archive',
  'issues.attachSession',
  'issues.claim',
  'issues.clearNeedsHuman',
  'issues.close',
  'issues.create',
  'issues.defer',
  'issues.delete',
  'issues.deleteComment',
  'issues.depAdd',
  'issues.depRemove',
  'issues.dismissAssignment',
  'issues.dismissSuggestion',
  'issues.duplicate',
  'issues.editComment',
  'issues.join',
  'issues.mailClaim',
  'issues.mailInbox',
  'issues.mailSend',
  'issues.markRead',
  'issues.markUnread',
  'issues.move',
  'issues.panelApply',
  'issues.promote',
  'issues.reparent',
  'issues.restore',
  'issues.restoreTextRevision',
  'issues.setCoordinator',
  'issues.setLabels',
  'issues.setNeedsHuman',
  'issues.setPlacement',
  'issues.setState',
  'issues.setTucked',
  'issues.share',
  'issues.subscriptionAdd',
  'issues.supersede',
  'issues.undefer',
  'issues.unshare',
  'issues.update',
  'layout.clear',
  'layout.set',
  'machines.adopt',
  'machines.revoke',
  'machines.setAssignment',
  'machines.share',
  'machines.supersede',
  'machines.transferOwnership',
  'machines.unshare',
  'mail.ask',
  'mail.awaitObserved',
  'mail.cancel',
  'mail.dismiss',
  'mail.dismissNotice',
  'mail.inboxConsume',
  'mail.pendingReminders',
  'mail.reply',
  'mail.send',
  'mail.spawnAgent',
  'memory.correct',
  'memory.edit',
  'memory.forget',
  'memory.pin',
  'memory.remove',
  'memory.revert',
  'memory.undo',
  'memory.write',
  'notices.markAllRead',
  'notices.markRead',
  'offer.clear',
  'offer.set',
  'records.agentProfile.create',
  'records.agentProfile.edit',
  'records.agentProfile.remove',
  'records.effect.edit',
  'records.instancePreferences.edit',
  'records.issueProjection.create',
  'records.issueProjection.edit',
  'records.issueUserState.edit',
  'records.machine.edit',
  'records.pin.create',
  'records.pin.remove',
  'records.session.edit',
  'records.session.remove',
  'records.sessionUserState.edit',
  'records.sessionUserState.remove',
  'records.subscription.edit',
  'records.subscription.remove',
  'records.tabOrder.edit',
  'records.tabOrder.remove',
  'records.userLayout.edit',
  'records.userLayout.remove',
  'records.userPreferences.edit',
  'records.userReadPosition.edit',
  'records.workflowBinding.edit',
  'repos.add',
  'repos.addMany',
  'repos.remove',
  'repos.setDefaultParentBranch',
  'repos.setPrefix',
  'sessions.continue',
  'sessions.dismissOffer',
  'sessions.markRead',
  'sessions.markUnread',
  'sessions.rename',
  'sessions.resumeAndSend',
  'sessions.sendText',
  'sessions.setArchived',
  'sessions.setIssueId',
  'sessions.setWorkState',
  'sessions.title',
  'shells.forWorktree',
  'snoozes.clear',
  'snoozes.set',
  'workflows.adopt',
  'workflows.assignStep',
  'workflows.checkpoint',
  'workflows.create',
  'workflows.fork',
  'workflows.publish',
  'workflows.retry',
  'workflows.revise',
  'workflows.skip',
]

interface EdgeSpec {
  readonly entry: string
  readonly edge: string
  readonly verdict: Spec
}

const route = (entry: string, edge: string, verdict: Spec): EdgeSpec => ({ entry, edge, verdict })

/**
 * The HTTP routes, sockets, the plugin hook and the control socket (design 1.1, "HTTP routes"
 * and "Sockets"). `edge` is the `WORKSPACE_ENTRY_POINTS` path the edge serves it under (`*`:
 * the fallback, the web shell and static files). The api-alone harness drives tRPC and
 * `sync.submit` rows only, so no row here is in {@link API_DRIVEN}.
 */
export const EDGE_ROWS: readonly EdgeSpec[] = [
  // Every route group answers from the request's data composition since POD-8090 and POD-8091;
  // the installation's own answers are per process.
  route('http:GET /health', '/health', A),
  route('http:GET /ready', '/ready', A),
  route('http:GET /.well-known/podium', '/.well-known/', A),
  route('http:GET /', '*', A),
  route('http:GET /workspace', '*', A),
  route('http:GET /desktop', '*', A),
  route('http:GET /mobile/*', '*', A),
  route('http:GET /locate-proof', '*', A),
  route('http:GET /updates/*', '/updates/', A),
  // Public signed daemon bundles are installation files, with no workspace state.
  route('http:GET /updates/daemon/*', '/updates/daemon/', A),
  route('http:ALL /platform/*', '/platform/', A),
  route('http:GET /version', '/version', A),
  route('http:GET /readiness', '/readiness', A),
  // Its machine check from `machine_links` (POD-8162).
  route('http:GET /setup/config', '/setup/', A),
  route('http:GET /setup/mobile', '/setup/', A),
  route('http:GET /auth/status', '/auth/status', A),
  // The signed link authorizes one member's notification preference write.
  route('http:GET /notifications/unsubscribe', '/notifications/unsubscribe', A),
  route('http:POST /auth/logout', '/auth/logout', A),
  route('http:POST /auth/login', '/auth/login', A),
  route('http:POST /auth/members/inspect', '/auth/members/inspect', A),
  route('http:POST /auth/members/complete', '/auth/members/complete', A),
  ...['GET list', 'GET directory', 'POST invite', 'POST role', 'POST recovery'].map((route) => {
    const [method, name] = route.split(' ')
    return { entry: `http:${method} /auth/members/${name}`, edge: '/auth/members/', verdict: A }
  }),
  ...['revoke', 'disable', 'enable', 'sign-out-everywhere'].map((name) => ({
    entry: `http:POST /auth/members/${name}`,
    edge: '/auth/members/',
    verdict: A,
  })),
  route('http:GET /auth/admin/viewer', '/auth/admin/', A),
  route('http:POST /auth/admin/setup/finish', '/auth/admin/', A),
  route('http:GET /auth/admin/access', '/auth/admin/', A),
  route('http:GET /auth/admin/audit', '/auth/admin/', A),
  route('http:GET /auth/admin/sign-ins', '/auth/admin/', A),
  route('http:POST /auth/admin/sign-ins/revoke', '/auth/admin/', A),
  route('http:GET /auth/client-sessions', '/auth/client-sessions', A),
  route('http:POST /auth/client-sessions/revoke', '/auth/client-sessions', A),
  route('http:POST /auth/mobile-pair/start', '/auth/mobile-pair/start', A),
  route('http:POST /auth/mobile-pair/approve', '/auth/mobile-pair/approve', A),
  route('http:POST /auth/mobile-pair/deny', '/auth/mobile-pair/deny', A),
  route('http:POST /auth/mobile-pair/claim', '/auth/mobile-pair/', A),
  route('http:POST /auth/mobile-pair/status', '/auth/mobile-pair/', A),
  route('http:POST /auth/mobile-pair/complete', '/auth/mobile-pair/', A),
  // The server move's claim (self-hosted): the installation's transfer, read on the identity.
  route('http:GET /auth/server-transfer-claim', '/auth/', A),
  route('http:POST /auth/server-transfer-claim', '/auth/', A),
  // Served from the data composition's `syncServing` since POD-8102.
  route('http:GET /sync/bootstrap', '/sync/', A),
  route('http:GET /sync/delta', '/sync/', A),
  route('http:POST /sync/collections', '/sync/', A),
  route('http:POST /trpc/*', '/trpc/', A),
  route('http:GET /files/asset', '/files/', spec('d', 'POD-8091', 'POD-8024')),
  route('http:GET /files/artifact/:issueId/:artifactId/*', '/files/', A),
  // A long tool output's body (POD-9059): rows and files of the bound workspace.
  route('http:GET /files/chat-body/:sessionId/:sha256', '/files/', A),
  route('http:GET /files/chat-body/:sessionId/:sha256/preview', '/files/', A),
  route('http:GET /files/artifact/workspace/:workspace/:issueId/:artifactId/*', '/files/', A),
  // An artifact page's files, by the token in the path (POD-9493): files of the bound workspace.
  route('http:GET /files/view/workspace/:workspace/:token/*', '/files/view/', A),
  // A session's tool token, a row of the request's workspace (`workspaceOf`); no tool is mounted.
  route('http:POST /mcp', '/mcp', A),
  route('http:GET /mcp', '/mcp', A),
  // Outside assistants (POD-9276): the token names the workspace; rows of it, in any process.
  route('http:ALL /assistant/mcp', '/assistant/mcp', A),
  // Its public metadata: the plugin's configuration, no workspace.
  route('http:GET /.well-known/oauth-protected-resource/assistant/mcp', '/.well-known/', A),
  route('http:GET /.well-known/oauth-protected-resource', '/.well-known/', A),
  // A daemon's upload of a session's history (POD-9060): a machine upload token of the request's
  // workspace; rows and files of that workspace.
  route('http:PUT /machine-upload/history/:sessionId/:first/:last', '/machine-upload/', A),
  // A daemon's upload of a long tool output's body (POD-9059): the same token and binding.
  route('http:GET /machine-upload/chat-body/:sessionId/:sha256', '/machine-upload/', A),
  route('http:PUT /machine-upload/chat-body/:sessionId/:sha256/:part', '/machine-upload/', A),
  // The hosted import of a moved workspace (POD-9040): the source server's calls, behind its
  // one-time import grant, unbound at the edge because the grant names the workspace.
  route('http:ALL /import/v1/*', '/import/', A),
  // The live directory (POD-9106): the lease row and the slot list; a connect token.
  route('http:GET /live/where', '/live/where', A),
  // Given only the request, before the edge; `register` offers no registry.
  route('hook:plugin onRequest', 'plugin onRequest', A),
  route('unix:control socket', 'control socket', A),
  // The operator's routes (POD-8104): this process's own accounting and its drain, by an
  // operator token; per process by nature.
  route('http:GET /operator/workspaces', '/operator/', A),
  route('http:POST /operator/workspaces/:id/drain', '/operator/', A),
  // The operator's move of one workspace to this machine process (POD-9106).
  route('http:POST /operator/workspaces/:id/take', '/operator/', A),
  // The cloud control plane's end reports (POD-8516): rows of the workspace the report names.
  route('http:POST /internal/cloud-machines/operation-ended', '/internal/', A),
  // The enrollment of a cloud machine it made (POD-9344): the workspace the request names.
  route('http:POST /internal/cloud-machines/enroll', '/internal/', A),
  route('http:GET /desktop-stream/*', '/desktop-stream/', spec('e', 'POD-8091')),
  route('http:GET /desktop-stream/view/*', '/desktop-stream/view/', spec('e', 'POD-8091')),
  route('socket:/client', '/client', spec('e', 'POD-8168')),
  route('socket:/daemon', '/daemon', spec('e', 'POD-8168')),
  route('socket:/machine', '/machine', spec('e', 'POD-8168')),
  // The Sync process's saved-data socket (POD-7766): never the api process's; it reads the log.
  route('socket:/feed', '/feed', A),
  route('socket:/desktop-stream/', '/desktop-stream/', spec('e', 'POD-8123')),
  route('socket:/desktop-stream/attach', '/desktop-stream/attach', spec('e', 'POD-8123')),
  route('socket:/desktop-stream/view/', '/desktop-stream/view/', spec('e', 'POD-8123')),
]

const kindOf = (entry: string): EntryKind => entry.slice(0, entry.indexOf(':')) as EntryKind

function row(entry: string, [verdict, owners]: Spec, edge?: string): SurfaceRow {
  return {
    entry,
    kind: kindOf(entry),
    verdict,
    owners,
    ...(edge === undefined ? {} : { edge }),
    driven: API_DRIVEN.has(entry),
  }
}

/** Every entry point of the server, with its verdict. */
export const API_SURFACE: readonly SurfaceRow[] = [
  ...[...PROCEDURE_VERDICTS].map(([name, verdict]) => row(`trpc:${name}`, verdict)),
  ...SYNC_REGISTRATIONS.map((name) => {
    const verdict = REGISTRATION_VERDICTS.get(name) ?? PROCEDURE_VERDICTS.get(name)
    if (verdict === undefined) throw new Error(`sync registration ${name} has no verdict`)
    return row(`sync:${name}`, verdict)
  }),
  ...EDGE_ROWS.map(({ entry, edge, verdict }) => row(entry, verdict, edge)),
]
