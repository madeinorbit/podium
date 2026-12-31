/** Real independent daemons carry the same live session out, back, and out again. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { claudeProjectSlug } from '@podium/harness'
import { asMachineId, firstAdminMemberId, type SessionId } from '@podium/model'
import { wireSchemaDigest } from '@podium/protocol'
import { saveConfig } from '@podium/runtime/config'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'
import {
  createMachineSupervisorConnection,
  loadSupervisorState,
  saveSupervisorState,
} from '@podium/runtime/machine-supervisor'
import { afterAll, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../apps/server/src/command-principal'
import { sessionNowOf } from '../../apps/server/src/modules/live-readings/session-now'
import { moveLegId } from '../../apps/server/src/modules/sessions/handoff/move'
import { runCommandId } from '../../apps/server/src/modules/sessions/run-command'
import { handoffThroughEffect } from '../../apps/server/src/modules/sessions/session-handoff-effect'
import { startServer } from '../../apps/server/src/test-support/enrolled-server'
import { type DaemonProcessHandle, startDaemonProcess } from './daemon-restart-harness'
import { FAKE_CLAUDE_SOURCE } from './delivery/fake-claude'
import { freePort, waitFor } from './delivery/world'
import type { HandoffTerminalBrowser } from './handoff-terminal-browser'
import { applyHarnessEnv, reapHarnessSessions } from './harness-env'

const ISOLATION_PORT = 9938
process.env.PODIUM_DEVELOPMENT = '1'
const harness = applyHarnessEnv(ISOLATION_PORT)
afterAll(() => reapHarnessSessions(ISOLATION_PORT))

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

function required<T>(value: T | null | undefined, what: string): T {
  if (value === undefined || value === null) throw new Error(`missing ${what}`)
  return value
}

it('hands a live worktree session back and forth between independent daemons', async () => {
  saveConfig({ mode: 'all-in-one', features: { 'session-handoff': true } })
  // Integration tests suppress the feed process by default. A real browser
  // needs it to finish cold sync and follow the session's placement changes.
  const server = await startServer({
    syncChild: process.env.PODIUM_E2E_HANDOFF_BROWSER === '1' ? 'child' : 'off',
  })
  const { sessionStore: store, live, issues, services } = server.registry
  if (process.env.PODIUM_E2E_HANDOFF_BROWSER === '1') {
    const settings = await store.settings.getSettings()
    await store.settings.setSettings({
      ...settings,
      experimental: { ...settings.experimental, 'session-handoff': true },
    })
  }
  const sourceId = asMachineId(readOrCreateLocalMachineId())
  const owner = await firstAdminMemberId(store)
  const serverUrl = `ws://127.0.0.1:${server.port}`
  const processes: DaemonProcessHandle[] = []
  const agentPids = new Set<number>()
  let sessionId: SessionId | undefined
  let moveId: string | undefined
  let targetUp = false
  let supervisor: ReturnType<typeof createMachineSupervisorConnection> | undefined
  let browser: HandoffTerminalBrowser | undefined
  const records = (
    home: string,
  ): Array<{ t: string; pid: number; nativeId: string; prompt?: string }> => {
    const path = join(home, 'records', `${sessionId}.jsonl`)
    return existsSync(path)
      ? readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  }
  const runRoot = mkdtempSync(join(harness.base, 'move-'))
  const sourceHome = join(runRoot, 'source')
  const targetHome = join(runRoot, 'target')

  try {
    for (const home of [sourceHome, targetHome]) {
      mkdirSync(home, { recursive: true })
      mkdirSync(join(home, 'records'))
      mkdirSync(join(home, 'bin'))
      writeFileSync(join(home, 'fake-claude.cjs'), FAKE_CLAUDE_SOURCE)
      writeFileSync(
        join(home, 'bin', 'claude'),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(home, 'fake-claude.cjs'))} "$@"\n`,
        { mode: 0o755 },
      )
    }
    const sourceRepo = join(sourceHome, 'repo')
    const targetRepo = join(targetHome, 'repo')
    const originUrl = 'https://example.com/team/shared.git'
    mkdirSync(sourceRepo)
    git(sourceRepo, 'init', '-q', '-b', 'main')
    git(sourceRepo, 'config', 'user.name', 'Test')
    git(sourceRepo, 'config', 'user.email', 'person@example.com')
    git(sourceRepo, 'remote', 'add', 'origin', originUrl)
    writeFileSync(join(sourceRepo, 'tracked.txt'), 'base\n')
    git(sourceRepo, 'add', '.')
    git(sourceRepo, 'commit', '-q', '-m', 'base')
    git(
      targetHome,
      'clone',
      '-q',
      '--no-local',
      '--single-branch',
      '-b',
      'main',
      sourceRepo,
      targetRepo,
    )
    git(targetRepo, 'remote', 'set-url', 'origin', originUrl)
    git(targetRepo, 'config', 'user.name', 'Test')
    git(targetRepo, 'config', 'user.email', 'person@example.com')
    const worktreeName = 'issue-qa-shared-transfer'
    const branch = 'issue/qa-shared-transfer'
    const worktree = join(sourceRepo, '.worktrees', worktreeName)
    git(sourceRepo, 'worktree', 'add', '-q', '-b', branch, worktree)
    writeFileSync(join(worktree, 'branch.txt'), 'source commit\n')
    git(worktree, 'add', '.')
    git(worktree, 'commit', '-q', '-m', 'issue commit')
    writeFileSync(join(worktree, 'tracked.txt'), 'dirty tracked content\n')
    writeFileSync(join(worktree, 'untracked.txt'), 'untracked content\n')

    await store.machines.setMachineOwner(sourceId, owner)
    await live.machines.changeAssignment(
      sourceId,
      { server: true, agentExecution: true },
      'handoff-test',
    )
    const targetStateDir = join(targetHome, 'state')
    const targetState = loadSupervisorState(targetStateDir)
    targetState.assignment = { server: false, agentExecution: true }
    targetState.generation = 1
    saveSupervisorState(targetStateDir, targetState)
    supervisor = createMachineSupervisorConnection({
      // Every live dial resolves its address through /live/where (POD-9105).
      liveDirectory: true,
      serverUrl,
      stateDir: targetStateDir,
      state: targetState,
      pairCode: await live.machines.mintPairingCode({ ownerUserId: owner }),
      name: 'handoff-target',
      build: {
        appVersion: 'fixture',
        wireSchemaDigest: wireSchemaDigest(),
        supervisorGeneration: 1,
      },
      deliveryCaps: [],
      report: () => ({
        server: { policy: 'disabled', state: 'stopped', observedAt: new Date().toISOString() },
        agentExecution: {
          policy: 'enabled',
          state: targetUp ? 'available' : 'starting',
          observedAt: new Date().toISOString(),
        },
      }),
      onGrant: () => {},
    })
    supervisor.start()
    expect(await supervisor.waitUntilConnected(15_000)).toBe(true)
    const targetId = asMachineId(targetState.machineId)
    expect(targetId).not.toBe(sourceId)
    await live.machines.changeAssignment(
      targetId,
      { server: false, agentExecution: true },
      'handoff-test',
    )

    // Each machine's host sockets get their own short directory: under its state directory they
    // pass the 107 bytes a socket path may have, on a computer without /run/user/<uid>.
    for (const [home, machineId, hostSockets] of [
      [sourceHome, sourceId, join(runRoot, 's')],
      [targetHome, targetId, join(runRoot, 't')],
    ] as const) {
      const stateDir = join(home, 'state')
      const hookPort = await freePort()
      const daemon = await startDaemonProcess({
        dir: join(home, 'process'),
        inheritEnv: false,
        env: {
          ...harness.env,
          HOME: home,
          PATH: `${join(home, 'bin')}:${harness.env.PATH ?? ''}`,
          PODIUM_DEVELOPMENT: '1',
          PODIUM_STATE_DIR: stateDir,
          PODIUM_NO_SCOPE: '1',
          ABDUCO_SOCKET_DIR: join(home, 'sockets'),
          PODIUM_HOST_SOCKET_DIR: hostSockets,
          PODIUM_TEST_DELIVERY_DIR: join(home, 'records'),
          PODIUM_TEST_DELIVERY_HOOK_PORT: String(hookPort),
          PODIUM_TEST_DELIVERY_HOME: home,
        },
        options: {
          serverUrl,
          machineId,
          ...(machineId === sourceId ? { machineToken: server.machineToken } : {}),
          identityDir: stateDir,
          backend: 'host',
          discovery: {
            background: false,
            homeDir: home,
            cachePath: join(stateDir, 'discovery.db'),
          },
          metrics: { background: false },
          harnessUpdates: false,
          hooks: { port: hookPort, settingsDir: join(home, 'hooks') },
          agentRelay: { port: 0 },
        },
        readyTimeoutMs: 60_000,
      })
      processes.push(daemon)
    }
    targetUp = true
    supervisor.report()
    await waitFor(
      async () => (await live.machines.listMachines()).filter((m) => m.online).length === 2,
      15_000,
      'both independent daemons online',
    )
    await store.repos.addRepo(sourceRepo, sourceId, originUrl)
    await store.repos.addRepo(targetRepo, targetId, originUrl)
    if (process.env.PODIUM_E2E_HANDOFF_BROWSER === '1') {
      // The menu reads reported checkout records. Register through the normal
      // service too so each real daemon learns its roots and reports its git trees.
      for (const [repo, machineId] of [
        [sourceRepo, sourceId],
        [targetRepo, targetId],
      ] as const) {
        await services.repos.add(issues.reports.store.serverWriter, repo, machineId)
      }
      expect(await services.repos.rescanUsable(() => true)).toEqual([])
      await waitFor(
        async () =>
          (await store.checkouts.ofMachine(sourceId)).some(
            (checkout) => checkout.path === worktree,
          ),
        15_000,
        'source daemon reports the movable worktree',
      )
    }
    const repos = await store.repos.listRepos()
    expect(repos.find((repo) => repo.machineId === targetId)?.repoId).toBe(
      repos.find((repo) => repo.machineId === sourceId)?.repoId,
    )
    const issue = await issues.crud.create(issues.reports.store.serverWriter, {
      repoPath: sourceRepo,
      machineId: sourceId,
      title: 'QA shared transfer',
      startNow: false,
    })
    await issues.crud.update(issues.reports.store.serverWriter, issue.id, {
      worktreePath: worktree,
      branch,
      stage: 'in_progress',
    })
    const created = await live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: worktree,
      machineId: sourceId,
      issueId: issue.id,
    })
    sessionId = created.sessionId
    await waitFor(
      async () =>
        (await live.sessions.listSessions(undefined, 'rpc')).some(
          (s) => s.sessionId === sessionId && s.status === 'live',
        ),
      20_000,
      'source agent live',
      () => processes[0]?.output(6000) ?? '',
    )
    if (process.env.PODIUM_E2E_HANDOFF_BROWSER === '1') {
      const { HandoffTerminalBrowser } = await import('./handoff-terminal-browser')
      browser = await HandoffTerminalBrowser.open(`http://127.0.0.1:${server.port}`, sessionId)
      await browser.type('Remember the shared transfer marker')
    } else {
      const sent = await live.sessions.receiptSend('now', {
        writer: live.sessions.serverWriter,
        sessionId,
        text: 'Remember the shared transfer marker',
      })
      expect(sent.ok, JSON.stringify(sent)).toBe(true)
    }
    await waitFor(
      async () => {
        const current = (await live.sessions.listSessions(undefined, 'rpc')).find(
          (s) => s.sessionId === sessionId,
        )
        return (
          current?.status === 'live' &&
          current.resume?.kind === 'claude-session' &&
          (await sessionNowOf(store, current.sessionId))?.state.state === 'idle' &&
          records(sourceHome).some((entry) => entry.t === 'submit')
        )
      },
      40_000,
      'source prompt and resume reference',
      () => processes[0]?.output(6000) ?? '',
    )
    const source = required(await store.sessions.getSession(sessionId), 'source session')
    const sourceTranscript = join(
      sourceHome,
      '.claude',
      'projects',
      claudeProjectSlug(worktree),
      `${source.resumeValue}.jsonl`,
    )
    const sourceBoot = required(
      records(sourceHome).find(
        (entry) => entry.t === 'boot' && entry.nativeId === source.resumeValue,
      ),
      'source agent boot',
    )
    expect(sourceBoot.nativeId, JSON.stringify(sourceBoot)).toBe(source.resumeValue)
    // The submit hook binds the native id before the fake writes its transcript. Wait for
    // the completed turn itself rather than the server's initially idle projection.
    await waitFor(
      () => {
        if (!existsSync(sourceTranscript)) return false
        const transcript = readFileSync(sourceTranscript, 'utf8')
        return (
          transcript.includes('Remember the shared transfer marker') &&
          transcript.includes('"type":"assistant"')
        )
      },
      15_000,
      'source transcript contains the completed turn',
      () => JSON.stringify(sourceBoot),
    )
    expect(readFileSync(sourceTranscript, 'utf8')).toContain('Remember the shared transfer marker')
    agentPids.add(sourceBoot.pid)
    expect(existsSync(join(targetHome, '.podium', 'handoff'))).toBe(false)
    expect(existsSync(join(targetRepo, '.worktrees', worktreeName))).toBe(false)

    const sourceTerminal = live.sessions.sessions.get(sessionId)?.terminal
    await browser?.snapshot('source-native', {
      clients: sourceTerminal?.clientCount,
      controller: sourceTerminal?.controllerId,
    })
    // A feed reconnect may deliver only the final live row. Keep the terminal
    // socket open across that gap: its session ID survives, its machine does not.
    const feedGap = process.env.PODIUM_E2E_HANDOFF_FEED_GAP === '1'
    if (browser) {
      if (feedGap) await browser.pauseFeed()
      else await browser.handoff('handoff-target')
    }
    const moving = (
      browser && !feedGap
        ? Promise.resolve({ ok: true })
        : handoffThroughEffect(services, userCommandPrincipal(store.workspaceId, owner, 'admin'), {
            sessionId,
            machineId: targetId,
          })
    ).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    )
    const movingSessionId = sessionId
    await waitFor(
      async () => {
        moveId ??= (await store.machineMoves.openOf(movingSessionId))?.id
        if (browser && moveId === undefined) {
          const record =
            (await store.effects.newestOnTarget(
              'session.handoff',
              { kind: 'session', id: movingSessionId },
              'active',
            )) ??
            (await store.effects.newestOnTarget(
              'session.handoff',
              { kind: 'session', id: movingSessionId },
              'succeeded',
            ))
          moveId = (record?.result as { moveId?: string } | undefined)?.moveId
        }
        return moveId !== undefined
      },
      10_000,
      'saved handoff move',
    )
    const openedMoveId = required(moveId, 'handoff move')
    const outcome = await moving
    await waitFor(
      async () => (await store.machineMoves.get(openedMoveId))?.outcome === 'done',
      60_000,
      'handoff commits complete',
    )
    const commands = await Promise.all(
      [
        { leg: 'prepare' as const, round: 1 as const },
        { leg: 'export' as const, round: 1 as const },
        { leg: 'import' as const },
        { leg: 'commit-source' as const },
        { leg: 'commit-target' as const },
      ].map((leg) => store.machineCommands.get(moveLegId(openedMoveId, leg))),
    )
    expect(outcome, JSON.stringify(commands)).toHaveProperty('result.ok', true)
    expect(commands.map((command) => [command?.kind, command?.machineId, command?.state])).toEqual([
      ['handoff.prepare', targetId, 'succeeded'],
      ['handoff.export', sourceId, 'succeeded'],
      ['handoff.import', targetId, 'succeeded'],
      ['handoff.commit', sourceId, 'succeeded'],
      ['handoff.commit', targetId, 'succeeded'],
    ])
    const targetWorktree = join(targetRepo, '.worktrees', worktreeName)
    let targetLaunchState = ''
    await waitFor(
      async () => {
        const current = (await live.sessions.listSessions(undefined, 'rpc')).find(
          (s) => s.sessionId === sessionId,
        )
        targetLaunchState = JSON.stringify({
          session: current,
          run: await store.machineCommands.get(
            runCommandId.forTransition(movingSessionId, `adopt:${openedMoveId}:target-launch`),
          ),
          records: records(targetHome),
          move: await store.machineMoves.get(openedMoveId),
        })
        return (
          current?.machineId === targetId &&
          current.status === 'live' &&
          records(targetHome).some(
            (entry) => entry.t === 'boot' && entry.nativeId === source.resumeValue,
          )
        )
      },
      30_000,
      'same session resumed on target',
      () => `${targetLaunchState}\n${processes[1]?.output(6000) ?? ''}`,
    )
    agentPids.add(
      required(
        records(targetHome).find(
          (entry) => entry.t === 'boot' && entry.nativeId === source.resumeValue,
        ),
        'target agent boot',
      ).pid,
    )
    expect(readFileSync(join(targetWorktree, 'tracked.txt'), 'utf8')).toBe(
      'dirty tracked content\n',
    )
    expect(readFileSync(join(targetWorktree, 'untracked.txt'), 'utf8')).toBe('untracked content\n')
    expect(readFileSync(join(targetWorktree, 'branch.txt'), 'utf8')).toBe('source commit\n')
    const targetTranscript = join(
      targetHome,
      '.claude',
      'projects',
      claudeProjectSlug(targetWorktree),
      `${source.resumeValue}.jsonl`,
    )
    expect(readFileSync(targetTranscript, 'utf8')).toBe(readFileSync(sourceTranscript, 'utf8'))
    expect(() => process.kill(sourceBoot.pid, 0)).toThrow()
    expect(await store.issues.getIssue(issue.id)).toMatchObject({
      machineId: targetId,
      repoPath: targetRepo,
      worktreePath: targetWorktree,
    })
    expect((await store.machineMoves.get(openedMoveId))?.outcome).toBe('done')
    if (browser) {
      if (feedGap) await browser.resumeFeed('handoff-target')
      const terminalState = () => {
        const terminal = live.sessions.sessions.get(movingSessionId)?.terminal
        return {
          replaced: terminal !== sourceTerminal,
          clients: terminal?.clientCount,
          controller: terminal?.controllerId,
          attachedClients: [...live.sessions.clients.values()]
            .filter((client) => client.attached.has(movingSessionId))
            .map((client) => client.id),
          submits: records(targetHome).filter((entry) => entry.t === 'submit'),
        }
      }
      await browser.snapshot('target-before-input', terminalState())
      await browser.type('Native prompt after handoff')
      const received = await waitFor(
        () =>
          records(targetHome).some(
            (entry) => entry.t === 'submit' && entry.prompt === 'Native prompt after handoff',
          ),
        8_000,
        'original browser submits to target PTY',
      ).then(
        () => true,
        () => false,
      )
      await browser.snapshot('target-after-input', terminalState())
      if (!received) {
        await browser.freshPrompt('Fresh browser prompt after handoff')
        await waitFor(
          () =>
            records(targetHome).some(
              (entry) =>
                entry.t === 'submit' && entry.prompt === 'Fresh browser prompt after handoff',
            ),
          8_000,
          'fresh browser submits to target PTY',
        )
        await browser.snapshot('fresh-browser-restored-input', terminalState())
      }
      expect(received, JSON.stringify(terminalState())).toBe(true)
    }

    // The packaged upgrade reconnects the original machine after its export. Its
    // retained source binding must admit a new return, without losing replay fences.
    // The dirty source copy is retained by worktree.free. Its imported contents
    // were verified above; remove this test-owned copy to exercise recreation on
    // the original machine, as in the packaged return-handoff regression.
    if (existsSync(worktree)) git(sourceRepo, 'worktree', 'remove', '--force', worktree)
    const originalDaemon = required(processes[0], 'original daemon')
    await originalDaemon.stop()
    await originalDaemon.restart()
    await waitFor(
      async () => (await live.machines.listMachines()).filter((m) => m.online).length === 2,
      15_000,
      'both daemons online after original machine restart',
    )

    let previousHome = targetHome
    let previousWorktree = targetWorktree
    let previousMachineId = targetId
    for (const [index, destination] of [
      { home: sourceHome, repo: sourceRepo, machineId: sourceId },
      { home: targetHome, repo: targetRepo, machineId: targetId },
      { home: sourceHome, repo: sourceRepo, machineId: sourceId },
    ].entries()) {
      const marker = `Prompt before transfer ${index + 2}`
      const sent = await live.sessions.receiptSend('now', {
        writer: live.sessions.serverWriter,
        sessionId,
        text: marker,
      })
      expect(sent.ok, JSON.stringify(sent)).toBe(true)
      const previousTranscript = join(
        previousHome,
        '.claude',
        'projects',
        claudeProjectSlug(previousWorktree),
        `${source.resumeValue}.jsonl`,
      )
      await waitFor(
        async () => {
          const transcript = readFileSync(previousTranscript, 'utf8')
          const promptAt = transcript.lastIndexOf(marker)
          // As with the first transfer, the transcript write precedes Stop.
          return (
            promptAt >= 0 &&
            transcript.indexOf('"type":"assistant"', promptAt) > promptAt &&
            (await sessionNowOf(store, movingSessionId))?.state.state === 'idle'
          )
        },
        15_000,
        `completed turn before transfer ${index + 2}`,
      )
      const transcriptBeforeMove = readFileSync(previousTranscript, 'utf8')
      const previousBoot = required(
        records(previousHome).findLast(
          (entry) => entry.t === 'boot' && entry.nativeId === source.resumeValue,
        ),
        'previous boot',
      )
      const previousBoots = records(destination.home).filter(
        (entry) => entry.t === 'boot' && entry.nativeId === source.resumeValue,
      ).length
      writeFileSync(join(previousWorktree, 'round-trip.txt'), `${marker}\n`)
      const returning = handoffThroughEffect(
        services,
        userCommandPrincipal(store.workspaceId, owner, 'admin'),
        { sessionId, machineId: destination.machineId },
      ).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      )
      let returningMoveId: string | undefined
      await waitFor(
        async () => {
          returningMoveId ??= (await store.machineMoves.openOf(movingSessionId))?.id
          return returningMoveId !== undefined
        },
        10_000,
        `saved move for transfer ${index + 2}`,
      )
      const returnedMoveId = required(returningMoveId, 'return move')
      const returned = await returning
      await waitFor(
        async () => (await store.machineMoves.get(returnedMoveId))?.outcome !== null,
        60_000,
        `transfer ${index + 2} settled`,
      )
      const legs = await Promise.all(
        [
          { leg: 'prepare' as const, round: 1 as const },
          { leg: 'export' as const, round: 1 as const },
          { leg: 'import' as const },
          { leg: 'commit-source' as const },
          { leg: 'commit-target' as const },
        ].map((leg) => store.machineCommands.get(moveLegId(returnedMoveId, leg))),
      )
      // Include only command metadata. The binding and the process output
      // can contain private installation data.
      const failed = legs.find((command) => command?.state === 'failed')
      const because = failed?.resultJson?.match(/"because":"([a-z-]+)"/)?.[1]
      const why = failed?.resultJson?.match(
        /claim-not-admitted|package-mismatch|transfer-mismatch|dirty|occupied|already exists|not empty|permission denied|worktree|conflict|branch|binding|stale|not found|ENOENT|EACCES/gi,
      )
      expect(
        legs.map((command) => [command?.kind, command?.machineId, command?.state]),
        `Transfer ${index + 2} ${failed?.kind} ${failed?.reason} ${why?.join(' ')} ${because ?? ''}`,
      ).toEqual([
        ['handoff.prepare', destination.machineId, 'succeeded'],
        ['handoff.export', previousMachineId, 'succeeded'],
        ['handoff.import', destination.machineId, 'succeeded'],
        ['handoff.commit', previousMachineId, 'succeeded'],
        ['handoff.commit', destination.machineId, 'succeeded'],
      ])
      expect((await store.machineMoves.get(returnedMoveId))?.outcome).toBe('done')
      expect(returned).toHaveProperty('result.ok', true)
      const destinationWorktree = join(destination.repo, '.worktrees', worktreeName)
      await waitFor(
        async () => {
          const current = await store.sessions.getSession(movingSessionId)
          return (
            current?.machineId === destination.machineId &&
            current.status === 'live' &&
            records(destination.home).filter(
              (entry) => entry.t === 'boot' && entry.nativeId === source.resumeValue,
            ).length > previousBoots
          )
        },
        30_000,
        `same session live after transfer ${index + 2}`,
        () => processes.map((child) => child.output(4000)).join('\n'),
      )
      expect(readFileSync(join(destinationWorktree, 'round-trip.txt'), 'utf8')).toBe(`${marker}\n`)
      expect(readFileSync(join(destinationWorktree, 'branch.txt'), 'utf8')).toBe('source commit\n')
      const transcript = join(
        destination.home,
        '.claude',
        'projects',
        claudeProjectSlug(destinationWorktree),
        `${source.resumeValue}.jsonl`,
      )
      expect(readFileSync(transcript, 'utf8')).toBe(transcriptBeforeMove)
      expect(() => process.kill(previousBoot.pid, 0)).toThrow()
      expect(await store.issues.getIssue(issue.id)).toMatchObject({
        machineId: destination.machineId,
        repoPath: destination.repo,
        worktreePath: destinationWorktree,
      })
      // However unproven a message was when the session left, no machine types it a second time.
      const typed = [sourceHome, targetHome].flatMap((home) =>
        records(home).flatMap((entry) => (entry.t === 'submit' ? [entry.prompt] : [])),
      )
      expect(typed.filter((prompt, at) => typed.indexOf(prompt) !== at)).toEqual([])
      previousHome = destination.home
      previousWorktree = destinationWorktree
      previousMachineId = destination.machineId
    }
  } finally {
    await browser?.close()
    if (sessionId) {
      for (const home of [sourceHome, targetHome]) {
        for (const entry of records(home)) agentPids.add(entry.pid)
      }
      await live.sessions
        .killSession(live.sessions.serverWriter, { sessionId })
        .catch(() => undefined)
    }
    for (const child of processes) await child.stop().catch(() => child.crash())
    for (const pid of agentPids) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
    supervisor?.close()
    await server.close()
  }
}, 300_000)
