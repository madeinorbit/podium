import { createLogger, setNamespaceLevel } from '@podium/logger'
import { asMachineId, asUserId, firstAdminMemberId } from '@podium/model'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_REPO_ROOT_CHECK,
  CAP_SESSION_ACCESS,
  CAP_TOPICS_V1,
  type ServerMessage,
  topicKey,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
} from '@podium/protocol/daemon'
import { expect, it } from 'vitest'
import { SessionRegistry } from '../live/relay'
import { captureLogs } from '../test-support/capture-logs'
import { attachTestClient } from '../test-support/client-transport'
import { attachHostDaemon } from '../test-support/host-daemon'
import { openTestStore } from '../test-support/open-test-store'
import { runStarted } from '../test-support/session-run'
import {
  countStatements,
  quietBackgroundWork,
  settledOperation,
  settlePostCommitWork,
} from '../test-support/statement-count'
import { agentDetailProducer } from './topic-routing'

it('session.agentDetail refuses a teammate like a missing key and reaches only its owner without SQL, log or change-log writes', async () => {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const daemon: ControlMessage[] = []
  const logs = captureLogs()
  setNamespaceLevel('*', 'debug')
  try {
    await attachHostDaemon(reg, (frame) => daemon.push(frame), {
      caps: [
        CAP_TOPICS_V1,
        CAP_SESSION_ACCESS,
        CAP_REPO_ROOT_CHECK,
        CAP_MACHINE_SESSIONS_HELD_V1,
        CAP_MACHINE_REPORTS_V1,
        CAP_MACHINE_COMMANDS_V1,
        CAP_MACHINE_QUERIES_V1,
      ],
    })
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/project',
    })
    await runStarted(reg, sessionId)
    const key = topicKey('session.agentDetail', sessionId)
    const missing = topicKey('session.agentDetail', 'missing')
    const sent: ServerMessage[] = []
    const other: ServerMessage[] = []
    const viewer = attachTestClient(reg.clientGateway, {
      userId: await firstAdminMemberId(store),
      userRole: 'admin',
      send: (frame) => sent.push(frame),
    })
    const teammate = attachTestClient(reg.clientGateway, {
      userId: asUserId('teammate'),
      userRole: 'member',
      send: (frame) => other.push(frame),
    })
    for (const requested of [key, missing]) {
      await reg.clientGateway.routeClientFrame(teammate, { type: 'topicSubscribe', key: requested })
    }
    expect(other.filter((frame) => frame.type === 'topicClosed')).toEqual(
      [key, missing].map((key) => ({ type: 'topicClosed', key, reason: 'refused' })),
    )
    expect(daemon.some((frame) => frame.type === 'topicWatch' && frame.key === key)).toBe(false)
    await reg.clientGateway.routeClientFrame(viewer, { type: 'topicSubscribe', key })
    expect(daemon).toContainEqual({ type: 'topicWatch', key, on: true })
    await quietBackgroundWork(reg)
    await reg.changeLedger.authority.settled()
    await settlePostCommitWork(store)
    const before = await reg.changeLedger.authority.cursor()
    const command = 'unique-command-marker'
    const title = 'unique-task-marker'
    const payload = { line: 'Bash echo ' + command, tasks: [{ id: 'c', kind: 'command', title }] }
    const publish = (payload: unknown) =>
      reg.gateway.routeDaemonFrame(store.hostMachine!.id, { type: 'topicPublish', key, payload })
    createLogger('gateway:topics').debug('debug capture active')
    const tally = await countStatements(store, async () => {
      await settledOperation(() => publish(payload))
      // Rejection logging must not include the rejected payload either.
      await settledOperation(() => publish({ ...payload, line: command.repeat(50) }))
      reg.topics.flushNow()
    })
    expect(sent).toContainEqual(expect.objectContaining({ type: 'topicUpdate', key, payload }))
    expect(
      other.some((frame) => frame.type === 'topicSnapshot' || frame.type === 'topicUpdate'),
    ).toBe(false)
    // The real store driver saw no statements, hence no writes to any table.
    expect([...tally.byQuery]).toEqual([])
    await reg.changeLedger.authority.settled()
    expect(await reg.changeLedger.authority.cursor()).toBe(before)
    await reg.clientGateway.routeClientFrame(viewer, { type: 'topicUnsubscribe', key })
    expect(daemon).toContainEqual({ type: 'topicWatch', key, on: false })
    expect(logs.at('debug').some((record) => record.msg === 'debug capture active')).toBe(true)
    expect(logs.text()).not.toContain(command)
    expect(logs.text()).not.toContain(title)
  } finally {
    setNamespaceLevel('*', null)
    logs.restore()
    await reg.dispose()
    await store.close()
  }
})

it('session.agentDetail forgets held content on a disconnect, move, stop and final unsubscribe', () => {
  const first = asMachineId('first')
  const second = asMachineId('second')
  let machine: typeof first | undefined = first
  const watches: unknown[] = []
  const updates: unknown[] = []
  const topic = agentDetailProducer({
    machineOf: () => machine,
    supportsTopics: () => true,
    send: (machine, frame) => watches.push([machine, frame.on]),
    publish: (_, value) => updates.push(value),
  })
  const value = { line: 'Read package.json', tasks: [] }
  topic.start('s')
  topic.receive('s', value)
  expect(topic.snapshot('s')).toEqual(value)
  topic.disconnected(first)
  expect(updates.at(-1)).toBeUndefined()
  expect(topic.snapshot('s')).toBeUndefined()
  topic.start('s')
  topic.receive('s', value)
  machine = second
  topic.changed('s')
  expect(watches.slice(-2)).toEqual([
    [first, false],
    [second, true],
  ])
  expect(topic.snapshot('s')).toBeUndefined()
  topic.receive('s', value)
  machine = undefined
  topic.changed('s')
  expect(watches.at(-1)).toEqual([second, false])
  expect(topic.snapshot('s')).toBeUndefined()
  machine = first
  topic.recheck()
  topic.receive('s', value)
  expect(topic.snapshot('s')).toEqual(value)
  topic.stop('s')
  topic.receive('s', value)
  topic.start('s')
  expect(topic.snapshot('s')).toBeUndefined()
})
