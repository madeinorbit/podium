import { asMachineId, asUserId } from '@podium/model'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_REPO_ROOT_CHECK,
  MACHINE_QUERY_KINDS as K,
  type MachineQueryMessage,
} from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
import { countStatements } from '../../test-support/statement-count'
import type { MachineQueryServiceDeps } from '../machine-queries/service'
import { MachineQueryService } from '../machine-queries/service'
import './queries'
import { createGitReader, resolveGitMachine } from './read'

const machineId = asMachineId('git-machine')
const member = asUserId('git-reader')
const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

async function harness() {
  const store = await openTestStore(':memory:', machineId)
  stores.push(store)
  await seedRows(store, async () => {
    await store.repos.addRepo('/repo', machineId)
  })
  const sent: MachineQueryMessage[] = []
  const link = { current: {} as object | undefined }
  const access = { allowed: true }
  const caps = new Set<string>([CAP_MACHINE_QUERIES_V1, CAP_REPO_ROOT_CHECK])
  const deps: MachineQueryServiceDeps = {
    store,
    link: () => link.current,
    linkSupports: (_machine, capability = CAP_MACHINE_QUERIES_V1) => caps.has(capability),
    send: (_machine, frame) => {
      if (frame.type === 'machineQuery') sent.push(frame)
      return true
    },
    links: { of: async () => undefined, release: async () => {} },
    secretLinkUnsafe: async () => undefined,
    access: {
      machines: { capabilityRejection: async () => undefined, machineName: async () => 'laptop' },
      mayUseMachine: async () => access.allowed,
    },
  }
  let service = new MachineQueryService(deps)
  const answer = (output = '## main') => {
    const request = sent.at(-1)!
    service.onAnswer(machineId, {
      type: 'machineQueryAnswer',
      id: request.id,
      ok: true,
      answer: { ok: true, output },
    })
  }
  const ask = () =>
    service.ask(K.gitRead, machineId, { op: 'statusProbe', cwd: '/repo' }, { member })
  return {
    store,
    sent,
    caps,
    link,
    access,
    ask,
    answer,
    service,
    restart: () => {
      service.close()
      service = new MachineQueryService(deps)
      return service
    },
  }
}

// Let async authorization finish without adding a test-runner polling interval to the query.
async function sent(f: Awaited<ReturnType<typeof harness>>, n: number) {
  await expect.poll(() => f.sent.length).toBe(n)
}

describe('git machine queries', () => {
  it('fills repository roots from stored facts and saves nothing for an answer', async () => {
    const f = await harness()
    const measured = await countStatements(f.store, async () => {
      const promise = f.service.ask(
        K.gitRead,
        machineId,
        { op: 'statusProbe', cwd: '/repo/src', repoRoot: '/forged', worktreeRoot: '/forged' },
        { member },
      )
      await sent(f, 1)
      expect(f.sent[0]!.request).toEqual({ op: 'statusProbe', cwd: '/repo/src', repoRoot: '/repo' })
      f.answer()
      expect(await promise).toEqual({ ok: true, output: '## main' })
    })
    expect(
      [...measured.byQuery.keys()].filter((sql) => /^(?:insert|update|delete)/i.test(sql.trim())),
    ).toEqual([])
  })

  it('refuses private or unregistered checkouts without sending', async () => {
    const f = await harness()
    f.access.allowed = false
    await expect(f.ask()).rejects.toMatchObject({
      reason: 'forbidden',
      message: 'checkout not found',
    })
    f.access.allowed = true
    await expect(
      f.service.ask(K.gitRead, machineId, { op: 'log', cwd: '/elsewhere' }, { member }),
    ).rejects.toMatchObject({ reason: 'forbidden' })
    expect(f.sent).toEqual([])
  })

  it('refuses offline machines and links without machine queries immediately', async () => {
    const f = await harness()
    f.link.current = undefined
    const started = performance.now()
    await expect(f.ask()).rejects.toMatchObject({ reason: 'machine-offline' })
    expect(performance.now() - started).toBeLessThan(200)
    f.link.current = {}
    f.caps.delete(CAP_MACHINE_QUERIES_V1)
    await expect(f.ask()).rejects.toMatchObject({ reason: 'machine-too-old' })
    expect(f.sent).toEqual([])
    expect(f.service.inFlight).toBe(0)
  })

  it('keeps the failed-operation branch for workflow reads and resolves from saved placement', async () => {
    const f = await harness()
    f.link.current = undefined
    const read = createGitReader(f.service, (cwd) => resolveGitMachine(f.store, cwd))
    expect(await resolveGitMachine(f.store, '/repo')).toBe(machineId)
    expect(await read('status', '/repo')).toMatchObject({ ok: false })
    expect(f.sent).toEqual([])
  })

  it('refuses an oversized git answer with a sentence', async () => {
    const f = await harness()
    const promise = f.ask()
    const refused = expect(promise).rejects.toMatchObject({ reason: 'result-too-large' })
    await sent(f, 1)
    f.answer('x'.repeat(K.gitRead.maxAnswerBytes + 1))
    await refused
    expect(f.service.inFlight).toBe(0)
  })

  it('ends a read on server shutdown, drops the old answer, and permits a fresh ask', async () => {
    const f = await harness()
    const pending = f.ask()
    const refused = expect(pending).rejects.toMatchObject({ reason: 'link-lost' })
    await sent(f, 1)
    const old = f.sent[0]!
    const restarted = f.restart()
    await refused
    const next = f.ask()
    await sent(f, 2)
    restarted.onAnswer(machineId, {
      type: 'machineQueryAnswer',
      id: old.id,
      ok: true,
      answer: { ok: true, output: 'stale' },
    })
    expect(restarted.inFlight).toBe(1)
    f.answer('fresh')
    expect(await next).toEqual({ ok: true, output: 'fresh' })
  })
})
