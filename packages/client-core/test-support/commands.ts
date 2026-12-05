import type { PodiumClientApi } from '../src/api'
import { type CommandDeps, createCommands } from '../src/commands'
import { createChatSends } from '../src/conversation/sends'
/** The old test call shape, over the real command modules and UiStore. */
export function fixtureCommands<TApi extends PodiumClientApi>(rt: FixtureCommandDeps<TApi>) {
  const modules = createCommands(rt)
  const chat = createChatSends(rt)
  return {
    renameMachine: modules.machines.rename,
    setMachineUpdateChannel: modules.machines.setUpdateChannel,
    setPinned: modules.preferences.setPinned,
    setTabOrder: modules.preferences.setTabOrder,
    navigateWorkspace: rt.ui.navigateWorkspace,
    batchGesture: (fn: () => void) => rt.batch(fn),
    setView: rt.ui.setView,
    setSettingsTab: rt.ui.setSettingsTab,
    setOpenIssueId: rt.ui.setOpenIssueId,
    setSuperThreadId: rt.ui.setSuperThreadId,
    setSuperOpen: rt.ui.setSuperOpen,
    setDockTab: rt.ui.setDockTab,
    startBtw: modules.sessions.startBtw,
    clearAttachedSession: rt.ui.clearAttachedSession,
    setPaletteOpen: rt.palette.setOpen,
    setSelectedWorktree: rt.ui.setSelectedWorktree,
    setSelectedIssueId: rt.ui.setSelectedIssueId,
    setPane: rt.ui.setPane,
    openSessionTab: rt.ui.openSessionTab,
    openSessionAtTranscript: rt.ui.openSessionAtTranscript,
    openTabInWorkspace: rt.ui.openTabInWorkspace,
    promoteWorkspaceTab: rt.ui.promoteWorkspaceTab,
    activateWorkspaceTab: rt.ui.activateWorkspaceTab,
    closeWorkspaceTab: rt.ui.closeWorkspaceTab,
    moveWorkspaceTab: rt.ui.moveWorkspaceTab,
    splitWorkspacePane: rt.ui.splitWorkspacePane,
    closeWorkspacePane: rt.ui.closeWorkspacePane,
    focusWorkspacePane: rt.ui.focusWorkspacePane,
    resizeWorkspaceSplit: rt.ui.resizeWorkspaceSplit,
    setFocusedPane: rt.ui.setFocusedPane,
    navigateToSession: rt.ui.navigateToSession,
    focusIssueSession: rt.ui.focusIssueSession,
    setPanelMode: rt.ui.setPanelMode,
    preferPanelMode: rt.ui.preferPanelMode,
    setDockVisibleSession: rt.ui.setDockVisibleSession,
    setDockShell: rt.ui.setDockShell,
    toggleSplit: rt.ui.toggleSplit,
    openFile: rt.ui.openFile,
    openFileInWorktree: rt.ui.openFileInWorktree,
    openArtifact: rt.ui.openArtifact,
    closeFileTab: rt.ui.closeFileTab,
    readFileScoped: modules.files.read,
    writeFileScoped: modules.files.write,
    listDir: modules.files.list,
    gitStatus: modules.files.status,
    gitLog: modules.files.log,
    gitDiffFile: modules.files.diff,
    gitCommitFiles: modules.files.commitFiles,
    gitCommitDiffFile: modules.files.commitDiffFile,
    spawnDraftAgent: modules.sessions.spawnDraftAgent,
    launchSession: modules.sessions.launch,
    spawnIssueAgent: modules.sessions.spawnIssueAgent,
    killSession: modules.sessions.killSession,
    continueSession: modules.sessions.continueSession,
    closeAutoContinuePrompt: rt.autoContinueDialog.close,
    hibernateSession: modules.sessions.hibernate,
    endSession: (id: Parameters<typeof modules.sessions.stop>[0], force?: boolean) =>
      modules.sessions.stop(id, { force }),
    resurrectSession: modules.sessions.resume,
    decideApproval: modules.automations.decideApproval,
    setSubscriptionEnabled: modules.automations.setSubscriptionEnabled,
    removeSubscription: modules.automations.removeSubscription,
    interruptTurn: modules.sessions.interrupt,
    configureSession: modules.sessions.configure,
    handoffSession: modules.sessions.handoff,
    dismissEffect: modules.sessions.dismissEffect,
    startIssueSession: modules.sessions.startIssueSession,
    issueAction: modules.sessions.issueAction,
    answerSession: modules.sessions.answer,
    sendChat: chat.sendChat,
    chatSendsFor: chat.chatSendsFor,
    discardChat: chat.discardChat,
    renameSession: modules.sessions.rename,

    archiveSession: modules.sessions.archive,
    dismissOffer: modules.issues.dismissOffer,
    setWorkState: modules.sessions.setWorkState,
    setSnooze: modules.sessions.snooze,
    clearSnooze: modules.sessions.clearSnooze,
    markSessionRead: modules.sessions.markRead,
    markSessionUnread: modules.sessions.markUnread,
    markIssueRead: modules.issues.markRead,
    markIssueUnread: modules.issues.markUnread,
    setIssueTucked: modules.issues.setTucked,
    updateIssue: modules.issues.update,
    records: modules.records,
    archiveIssue: modules.issues.archive,
    deleteIssue: modules.issues.delete,
    closeIssue: modules.issues.close,
    deferIssue: modules.issues.defer,
    undeferIssue: modules.issues.undefer,
    setIssueLabels: modules.issues.setLabels,
    setIssuePlacement: modules.issues.setPlacement,
    restoreIssue: modules.issues.restore,
    setSessionDraft: modules.sessions.setSessionDraft,
    setPreferences: modules.preferences.setPreferences,
    setInstancePreferences: modules.preferences.setInstancePreferences,
  }
}

export interface FixtureCommandDeps<TApi extends PodiumClientApi> extends CommandDeps<TApi> {
  readonly palette: import('../src/ui/view-models').PaletteViewModel
  readonly hub: import('../src/socket-transport').SocketHub
  readonly outboxSettlements: import('../src/conversation/sends').OutboxSettlements
  readonly layoutSeed?: import('@podium/model').LayoutSnapshot
  state(): Readonly<import('../src/ui/state').ScreenState>
  batch(fn: () => void): void
  onLocals(keys: readonly ('selectedIssueId' | 'navigation')[], listener: () => void): () => void
  waitForSpawnConfirmed(sessionId: import('@podium/model').SessionId): Promise<void>
}
