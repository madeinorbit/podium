/**
 * THE SESSION LIST FROM ROWS ANSWERS AS THE RESIDENT ONE DID (POD-8162, acceptance 2).
 *
 * `SessionRowReads` is the only session read of request code: an api process has no resident
 * session, so it wires every session from its row, its satellites and its saved readings. Over a
 * lifecycle walk (running, exited, hibernated, archived, renamed, on an issue) the row list is
 * compared field by field with the list the resident lifecycle wires in the same process, in
 * process and after a reboot. Every field that differs is named in `EXPECTED_DIFFERENCES`, with
 * the home its value has now; any other difference fails.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId, SessionMeta } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../relay'
import type { SessionStore } from '../../store'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { sessionColumns } from '../../test-support/session-columns'
import { nameSessionRow } from '../../test-support/session-name'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

/**
 * The fields the row list answers differently, by the session's state in the walk. Empty: the
 * row list answers every field as the resident list does.
 */
const EXPECTED_DIFFERENCES: Record<string, readonly string[]> = {}

/** The fields of two wired sessions whose values differ. */
function differingFields(resident: SessionMeta, rows: SessionMeta | undefined): string[] {
  if (!rows) return ['(missing from the row list)']
  const keys = new Set([...Object.keys(resident), ...Object.keys(rows)])
  return [...keys]
    .filter(
      (key) =>
        JSON.stringify((resident as unknown as Record<string, unknown>)[key]) !==
        JSON.stringify((rows as unknown as Record<string, unknown>)[key]),
    )
    .sort()
}

async function compare(
  reg: SessionRegistry,
  named: Record<string, SessionId>,
): Promise<Record<string, readonly string[]>> {
  const resident = await reg.modules.sessions.listSessions(undefined, 'rpc')
  const rows = new Map(
    (await reg.services.sessionRecords.list(undefined, 'rpc')).map((s) => [s.sessionId, s]),
  )
  const differences: Record<string, readonly string[]> = {}
  for (const [state, id] of Object.entries(named)) {
    const wired = resident.find((s) => s.sessionId === id)
    if (!wired) throw new Error(`the resident list has no ${state} session`)
    const fields = differingFields(wired, rows.get(id))
    if (fields.length > 0) differences[state] = fields
  }
  // The same sessions, in the same order.
  expect([...rows.keys()]).toEqual(resident.map((s) => s.sessionId))
  return differences
}

async function walk(store: SessionStore, reg: SessionRegistry) {
  await store.repos.addRepo('/r/podium', store.hostMachine!.id)
  const sessions = reg.modules.sessions
  const machine = store.hostMachine!.id
  const issue = await reg.modules.issues.crud.create(
    reg.modules.issues.reports.store.serverWriter,
    { repoPath: '/r/podium', title: 'T', startNow: false },
  )
  const spawn = async (cwd: string, agentKind: 'shell' | 'claude-code' = 'claude-code') => {
    const { sessionId } = await sessions.createSession({ agentKind, cwd })
    await reg.gateway.routeDaemonFrame(machine, {
      type: 'bind',
      sessionId,
      cmd: agentKind,
      cwd,
      agentKind,
      geometry: { cols: 100, rows: 30 },
    } as never)
    return sessionId
  }
  const ids: SessionId[] = []
  for (let i = 0; i < 6; i++)
    ids.push(await spawn(`/r/podium/w${i}`, i % 3 === 2 ? 'shell' : 'claude-code'))
  const [exited, hibernated, archived, renamed, attached, running] = ids as [
    SessionId,
    SessionId,
    SessionId,
    SessionId,
    SessionId,
    SessionId,
  ]
  for (const id of [exited, hibernated, archived, renamed]) {
    await reg.gateway.routeDaemonFrame(machine, {
      type: 'sessionResumeRef',
      sessionId: id,
      resume: { kind: 'claude', value: `conv-${id}` },
    })
  }
  // A session's columns are written by row (POD-8156); the follower installs each into the
  // resident copy, as it does in a machine process once it sees the change.
  const columns = sessionColumns(reg)
  await columns.setOffer(sessions.serverWriter, {
    sessionId: exited,
    message: 'next',
    actions: [{ label: 'Merge', prompt: 'merge' }],
  })
  await nameSessionRow(reg, { sessionId: renamed, name: 'Renamed' })
  await columns.setSessionIssueId(sessions.serverWriter, attached, issue.id)
  await reg.gateway.routeDaemonFrame(machine, { type: 'agentExit', sessionId: exited, code: 0 })
  await reg.gateway.routeDaemonFrame(machine, { type: 'agentExit', sessionId: renamed, code: 1 })
  expect((await sessions.hibernateSession({ sessionId: hibernated })).ok).toBe(true)
  await reg.gateway.routeDaemonFrame(machine, { type: 'agentExit', sessionId: archived, code: 0 })
  await columns.setArchived(sessions.serverWriter, { sessionId: archived, archived: true })
  return { exited, hibernated, archived, renamed, attached, running }
}

describe('the session list from rows', () => {
  it('answers as the resident list, in process and after a reboot', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'podium-session-row-reads-')), 'state.sqlite')
    const store = await openTestStore(file)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg)
    const named = await walk(store, reg)
    // A running session's volatile fields reach its row by the residency sweep.
    reg.modules.sessions.residency.sweep()
    const inProcess = await compare(reg, named)
    console.info('row list differences, in process', JSON.stringify(inProcess))
    await reg.dispose()
    await store.close()

    const store2 = await openTestStore(file)
    const reg2 = await SessionRegistry.create(store2, undefined, { instanceId: 'default' })
    registries.push(reg2)
    await attachHostDaemon(reg2)
    const afterReboot = await compare(reg2, named)
    console.info('row list differences, after a reboot', JSON.stringify(afterReboot))
    expect({ inProcess, afterReboot }).toEqual({
      inProcess: EXPECTED_DIFFERENCES,
      afterReboot: EXPECTED_DIFFERENCES,
    })
  })
})
