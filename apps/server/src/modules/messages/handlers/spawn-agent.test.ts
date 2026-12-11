import { asAccountId, firstAdminMemberId, type SessionId } from '@podium/model'
import { afterEach, expect, it } from 'vitest'
import { fixtureInventory, reportInventoryToServer } from '../../../test-support/daemon-inventory'
import { processStarts, runStarted } from '../../../test-support/session-run'
import { disposeOracles, makeOracle } from '../../sessions/oracle-support'

afterEach(() => disposeOracles())

it.each([
  'person',
  'agent',
] as const)('a %s spawning without a harness onto an auto-agent task uses the coding role default', async (caller) => {
  const o = await makeOracle()
  await reportInventoryToServer(
    o.reg,
    o.machineId,
    fixtureInventory({
      homePath: '/home/u',
      runtimeDrivers: [{ harness: 'codex', id: 'codex-pty', family: 'terminal' }],
    }),
  )
  const owner = firstAdminMemberId()
  const settings = await o.store.settings.getSettingsFor(owner)
  await o.store.settings.setSettingsFor(
    owner,
    {
      ...settings,
      roles: {
        ...settings.roles,
        coding: { ...settings.roles.coding, accountId: asAccountId('native:codex') },
      },
    },
    '2026-12-11T00:00:00.000Z',
  )
  await o.store.repos.addRepo('/repo', o.machineId)
  const writer = o.reg.issues.reports.store.serverWriter
  const issue = await o.reg.issues.crud.create(writer, {
    repoPath: '/repo',
    title: 'Auto agent task',
    startNow: false,
  })
  expect(issue.defaultAgent).toBe('auto')
  const cwd = '/repo/.worktrees/auto-agent-task'
  await o.reg.issues.crud.update(writer, issue.id, { worktreePath: cwd })
  const input = { issue: issue.id, prompt: 'x' }
  let result: unknown
  if (caller === 'person') {
    result = await o.call.messages.spawnAgent(input)
  } else {
    const parent = await o.reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd,
      issueId: issue.id,
    })
    await runStarted(o.reg, parent.sessionId)
    const reply = await o.relay({
      requestId: 'auto-agent-spawn',
      sessionId: parent.sessionId,
      router: 'messages',
      proc: 'spawnAgent',
      input,
    })
    expect(reply.ok, JSON.stringify(reply.error)).toBe(true)
    result = reply.result
  }
  expect(result).toMatchObject({ ok: true, issueId: issue.id, sessionId: expect.any(String) })
  const { sessionId } = result as { sessionId: SessionId }
  await runStarted(o.reg, sessionId)
  expect(await o.store.sessions.getSession(sessionId)).toMatchObject({
    agentKind: 'codex',
    issueId: issue.id,
  })
  expect(processStarts(o.daemon).filter((frame) => frame.sessionId === sessionId)).toEqual([
    expect.objectContaining({ agentKind: 'codex', cwd, initialPrompt: 'x' }),
  ])
})
