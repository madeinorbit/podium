/** Every retained timer: a stable source name, its reason, and the task that owns removal.
 * Do not allow a whole file. The source guard rejects a new site even in an allowed file.
 * POD-7945 owns the orphan audit’s whole-pass work bound, not a timer exception.
 */
export const SERVER_TIMER_ALLOWLIST: readonly { file: string; name: string; reason: string }[] = [
  {
    file: 'server.ts',
    name: 'startServer:externalIdentitySweep',
    reason:
      'stays: separate identity DB has no atomic expiry scheduling; source adapter is POD-7947.',
  },
  {
    file: 'relay.ts',
    name: 'SessionRegistry.constructor:this.messageSweep',
    reason: 'owned by POD-7917: message delivery retry backstop.',
  },
  {
    file: 'relay.ts',
    name: 'SessionRegistry.constructor:this.queuedInputSweep',
    reason: 'owned by POD-7916: queued-input delivery.',
  },
  {
    file: 'auto-continue.ts',
    name: 'AutoContinueController.tick:loop.timer',
    reason: 'owned by POD-7676: session continuation moves to its machine.',
  },
  {
    file: 'sync-worker/sync-worker.ts',
    name: 'module:heartbeat',
    reason: 'stays: heartbeat of this sync worker process.',
  },
  {
    file: 'sync-worker/worker-client.ts',
    name: 'SyncWorkerClient.constructor:this.monitorTimer',
    reason: 'stays: monitor and restart this process’s sync worker child.',
  },
  {
    file: 'sync-worker/worker-client.ts',
    name: 'SyncWorkerClient.restart:this.restartTimer',
    reason: 'stays: monitor and restart this process’s sync worker child.',
  },
  {
    file: 'identity/membership-catch-up.ts',
    name: 'schedule:timer',
    reason: 'stays: separate identity DB has no atomic scheduling; follow-up POD-7947.',
  },
  {
    file: 'store/legacy-plaintext-jobs.ts',
    name: 'withProgressHeartbeat:timer',
    reason: 'stays: progress heartbeat of this process’s legacy snapshot conversion.',
  },
  {
    file: 'store/workspace-wake-up.ts',
    name: 'WakeUpHub.startPolling:this.pollTimer',
    reason: 'stays: one batched safety poll of the feed heads subscribed by this process.',
  },
  {
    file: 'store/executor/operation-scope.ts',
    name: 'withOperation.end:limit',
    reason: 'stays: one operation’s bounded lifetime deadline in this process.',
  },
  {
    file: 'store/workspace-wake-up-pg.ts',
    name: 'pgWakeUpTransport.listen.scheduleRelisten:reconnectTimer',
    reason: 'stays: reconnect this process’s database notice socket.',
  },
  {
    file: 'store/workspace-wake-up-local.ts',
    name: 'localWakeUpTransport.scheduleReconnect:reconnectTimer',
    reason: 'stays: reconnect this process’s local change-notice socket.',
  },
  {
    file: 'gateway/daemon-socket.ts',
    name: 'wireDaemonSocket.receiveDaemonMessage:settle',
    reason: 'stays: inventory settling on the daemon socket held by this process.',
  },
  {
    file: 'gateway/feed-serving.ts',
    name: 'FeedServing.owe:retry',
    reason: 'stays: retry this process’s owed feed delivery.',
  },
  {
    file: 'gateway/ordered-client-send.ts',
    name: 'setTimeout:handle',
    reason: 'stays: clock adapter for flow control on this process’s client socket.',
  },
  {
    file: 'gateway/topic-routing.ts',
    name: 'setTimeout:handle',
    reason: 'stays: coalesce and retry live topic values for this process’s subscribers.',
  },
  {
    file: 'gateway/topic-routing.ts',
    name: 'TopicRouting.publish:state.timer',
    reason: 'stays: coalesce and retry live topic values for this process’s subscribers.',
  },
  {
    file: 'gateway/topic-routing.ts',
    name: 'TopicRouting.scheduleResend:this.resendTimer',
    reason: 'stays: coalesce and retry live topic values for this process’s subscribers.',
  },
  {
    file: 'gateway/member-access-follower.ts',
    name: 'MemberAccessFollower.start:this.pollTimer',
    reason: 'stays: safety poll of member access for this process’s sockets.',
  },
  {
    file: 'gateway/plane-liveness.ts',
    name: 'setInterval:handle',
    reason: 'stays: heartbeat of a socket held by this process (including its clock adapter).',
  },
  {
    file: 'gateway/plane-liveness.ts',
    name: 'definePlaneLiveness.startHeartbeat:handle',
    reason: 'stays: heartbeat of a socket held by this process (including its clock adapter).',
  },
  {
    file: 'gateway/feed-tail.ts',
    name: 'FeedTail.pass:following.retry',
    reason: 'stays: retry the feed tail consumed by this process’s sockets.',
  },
  {
    file: 'gateway/mobile-client-versions.ts',
    name: 'MobileClientVersions.constructor:this.timer',
    reason: 'stays: checkpoint versions seen by this process’s client sockets.',
  },
  {
    file: 'modules/superagent/service.ts',
    name: 'SuperagentService.constructor:this.reaper',
    reason: 'owned by POD-7778 and POD-7780: headless superagent turn reaping and retries.',
  },
  {
    file: 'modules/superagent/service.ts',
    name: 'SuperagentService.dispatchPendingTurn:retry',
    reason: 'owned by POD-7778 and POD-7780: headless superagent turn reaping and retries.',
  },
  {
    file: 'modules/superagent/service.ts',
    name: 'SuperagentService.interruptTurn:timer',
    reason: 'owned by POD-7778 and POD-7780: headless superagent turn reaping and retries.',
  },
  {
    file: 'modules/effects/runner.ts',
    name: 'defaultEvery:timer',
    reason: 'owned by POD-7294: durable effect recovery replaces the sweep.',
  },
  {
    file: 'modules/messaging/session-attachment.ts',
    name: 'SessionAttachments.relayNow:timer',
    reason: 'owned by POD-7829: attachment delivery depends on the session’s machine link.',
  },
  {
    file: 'modules/messaging/service.ts',
    name: 'MessagingService.acquireTyping:interval',
    reason: 'stays: typing indicator of one live conversation held by this process.',
  },
  {
    file: 'modules/jobs/runner.ts',
    name: 'JobRunner.start:this.summaryTimer',
    reason: 'stays: job runner polling, summary, live hold renewal and loop probe in this process.',
  },
  {
    file: 'modules/jobs/runner.ts',
    name: 'JobRunner.schedulePoll:this.pollTimer',
    reason: 'stays: job runner polling, summary, live hold renewal and loop probe in this process.',
  },
  {
    file: 'modules/jobs/runner.ts',
    name: 'JobRunner.armRenewals:this.renewTimer',
    reason: 'stays: job runner polling, summary, live hold renewal and loop probe in this process.',
  },
  {
    file: 'modules/jobs/runner.ts',
    name: 'startLoopProbe:timer',
    reason: 'stays: job runner polling, summary, live hold renewal and loop probe in this process.',
  },
  {
    file: 'modules/messages/brakes.ts',
    name: 'DeliveryBrakes.scheduleWakeRetry:timer',
    reason: 'owned by POD-7914 and POD-7917: cooldown wake of a message delivery.',
  },
  {
    file: 'modules/messages/scheduler.ts',
    name: 'DeliveryScheduler.scheduleDeliveryFlush:this.deliveryTriggerTimer',
    reason: 'owned by POD-7917: message delivery paging and retries.',
  },
  {
    file: 'modules/messages/scheduler.ts',
    name: 'DeliveryScheduler.runReconcilePage:this.reconcileTimer',
    reason: 'owned by POD-7917: message delivery paging and retries.',
  },
  {
    file: 'modules/messages/scheduler.ts',
    name: 'DeliveryScheduler.runRetryBackstopPage:this.retryBackstopTimer',
    reason: 'owned by POD-7917: message delivery paging and retries.',
  },
  {
    file: 'modules/local-refresh/index.ts',
    name: 'LocalRefreshFeed.pass:following.retry',
    reason: 'stays: retry the local-refresh tail consumed by this process.',
  },
  {
    file: 'modules/desktop/stream-transport.ts',
    name: 'DesktopStreamTransport.expireView:grant.expiry',
    reason: 'stays: expiry of one live view grant on this process’s stream.',
  },
  {
    file: 'modules/operations/cleanup.ts',
    name: 'OperationCleanupWorker.tick:this.timer',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'modules/operations/engine.ts',
    name: 'setTimeout:handle',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'modules/operations/engine.ts',
    name: 'OperationEngine.invokeWithin:timer',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'modules/operations/engine.ts',
    name: 'OperationEngine.invokeCancelWithin:timer',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'modules/operations/engine.ts',
    name: 'OperationEngine.armWaitingGrace:setTimeout',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'modules/operations/engine.ts',
    name: 'OperationEngine.armDeadline:setTimeout',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'modules/quota-history/backfill.ts',
    name: 'QuotaBackfill.start:this.timer',
    reason: 'owned by POD-7830: boot quota backfill becomes a machine report.',
  },
  {
    file: 'modules/quota-history/service.ts',
    name: 'QuotaSampler.start:this.bootTimer',
    reason:
      'owned by POD-7830: quota sampling becomes a machine report; retention belongs to POD-7920.',
  },
  {
    file: 'modules/quota-history/service.ts',
    name: 'QuotaSampler.start:this.timer',
    reason:
      'owned by POD-7830: quota sampling becomes a machine report; retention belongs to POD-7920.',
  },
  {
    file: 'modules/quota-history/quota-topic.ts',
    name: 'HeldAccountTopic.start:this.timer',
    reason: 'stays: live quota value only while this process has a subscriber.',
  },
  {
    file: 'modules/issues/git-ref-watch-refresh.ts',
    name: 'GitRefWatchRefresh.recheck:this.timer',
    reason:
      'stays: retry refresh of the git-watch subscription held by this process; the periodic git scan is gone (POD-7677).',
  },
  {
    file: 'modules/issues/service/assistant.ts',
    name: 'IssueAssistantDigestModule.onSessionActivity:setTimeout',
    reason: 'owned by POD-7829: issue summary debounce performs work on a machine.',
  },
  {
    file: 'modules/concertmaster/labels/murmur-labels.ts',
    name: 'setTimeout:handle',
    reason: 'stays: sample live labels only for this process’s held topic.',
  },
  {
    file: 'modules/concertmaster/labels/murmur-labels.ts',
    name: 'MurmurLabelTopic.schedule:held.timer',
    reason: 'stays: sample live labels only for this process’s held topic.',
  },
  {
    file: 'modules/sessions/oracle-support.ts',
    name: 'paintOracleTui:painter',
    reason:
      'stays: test oracle TUI painter; production imports are type-only and erase at runtime.',
  },
  {
    file: 'modules/sessions/turn-preview.ts',
    name: 'TurnPreviewAccumulator.setTimer:setTimeout',
    reason: 'owned by POD-7672: turn preview depends on a session on a machine.',
  },
  {
    file: 'modules/sessions/publication/broadcast.ts',
    name: 'SessionBroadcastCoordinator.broadcast:this.cooldown',
    reason: 'stays: coalesce live publication for this process’s sockets.',
  },
  {
    file: 'modules/sessions/repository.ts',
    name: 'SessionRepository.scheduleVolatileSessionCapture:this.volatileSessionCaptureTimer',
    reason:
      'stays: coalesce volatile session publication in this process; no periodic activity flush.',
  },
  {
    file: 'modules/sessions/session-state/service.ts',
    name: 'SessionStateService.persistDraftDoc:timer',
    reason: 'owned by POD-7829: session settling depends on the machine link.',
  },
  {
    file: 'modules/sessions/residency.ts',
    name: 'SessionResidency.constructor:this.sweepTimer',
    reason: 'stays: evict only this process’s session registry entries until the registry retires.',
  },
  {
    file: 'modules/server-transfer/lifecycle.ts',
    name: 'retireSourceAfterTransfer:setTimeout',
    reason: 'stays: one deferred shutdown or restart of the source process.',
  },
  {
    file: 'modules/server-transfer/lifecycle.ts',
    name: 'restartSourceAfterRecovery:setTimeout',
    reason: 'stays: one deferred shutdown or restart of the source process.',
  },
  {
    file: 'modules/machine-nudges/index.ts',
    name: 'MachineNudges.start:this.pollTimer',
    reason: 'stays: safety poll of commands for machine sockets held by this process.',
  },
  {
    file: 'modules/shipping/service.ts',
    name: 'ShippingService.start:this.timer',
    reason: 'owned by POD-7921: shipping scheduling and a shipping run’s resource lease.',
  },
  {
    file: 'modules/shipping/service.ts',
    name: 'ShippingService.acquireResources:lease.timer',
    reason: 'owned by POD-7921: shipping scheduling and a shipping run’s resource lease.',
  },
  {
    file: 'modules/credentials/chatgpt-plan/session-renewal.ts',
    name: 'realTimer:timer',
    reason: 'owned by POD-7829: renew the token on the session’s machine.',
  },
  {
    file: 'modules/credentials/sign-in.ts',
    name: 'HomeSignInService.after:timer',
    reason: 'owned by POD-7829: expire a sign-in running on a machine.',
  },
  {
    file: 'modules/connect/publisher.ts',
    name: 'ConnectPublisher.constructor:setTimeout',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'modules/updates/target-refresh.ts',
    name: 'timerSchedule:timer',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'modules/updates/dev-bundle.ts',
    name: 'buildDevBundle:renewTimer',
    reason: 'stays: renew the lock held by this process’s build run.',
  },
  {
    file: 'server.ts',
    name: 'startServer:signInCarryOverSweep',
    reason: 'stays: LEGACY(remove-after: 2027-06) sign-in carry-over expiry.',
  },
  {
    file: 'server.ts',
    name: 'startServer:poll',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'server.ts',
    name: 'startServer.startDeferredSourceMovePoll:poll',
    reason: 'stays, self-hosted only; the operator has not confirmed yet',
  },
  {
    file: 'server.ts',
    name: 'startServer.listen:attributionWindow',
    reason: 'stays: this process’s stall watch and attribution window.',
  },
  {
    file: 'server.ts',
    name: 'startServer.listen:stallWatchTick',
    reason: 'stays: this process’s stall watch and attribution window.',
  },
  {
    file: 'store.ts',
    name: 'StoreDatabase.startPlannerStatistics:this.plannerStatisticsTimer',
    reason:
      'stays: SQLite planner statistics belong to the primary connection; POD-7704 second-writer lifecycle refreshPlannerStatistics is a no-op. Postgres starts none.',
  },
]
