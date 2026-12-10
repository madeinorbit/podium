// THE HOME REQUEST ON THE DAEMON (credential management §10 homes; epic plan
// Task 8, acceptance 1). Removing a home or a copied login is a machine command
// (POD-8075, `../machine-commands/removals.test.ts`).

import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HomeRegistry } from '../homes/registry'
import type { DaemonContext } from './context'
import { homeHandlers } from './homes'

const CRED = 'cred_eeeeeeee-0000-4000-8000-000000000005'

let root: string
let person: string
let sent: DaemonMessage[]
let removed: string[]

function context(): DaemonContext {
  return {
    send: (frame: DaemonMessage) => void sent.push(frame),
    homeDir: person,
    homes: new HomeRegistry({
      root: join(root, 'homes'),
      beforeRemove: async (home) => void removed.push(home.homeId),
    }),
  } as unknown as DaemonContext
}

async function reply<T extends DaemonMessage['type']>(
  type: T,
): Promise<Extract<DaemonMessage, { type: T }>> {
  const start = Date.now()
  for (;;) {
    const frame = sent.find((candidate) => candidate.type === type)
    if (frame) return frame as Extract<DaemonMessage, { type: T }>
    if (Date.now() - start > 5_000) throw new Error(`no ${type}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'podium-home-handlers-'))
  person = join(root, 'person')
  mkdirSync(person)
  sent = []
  removed = []
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('homeEnsureRequest', () => {
  it('twice for one credential and harness answers the same owner-only home (acceptance 1)', async () => {
    const ctx = context()
    homeHandlers.homeEnsureRequest(ctx, {
      type: 'homeEnsureRequest',
      requestId: 'e1',
      credentialId: CRED,
      harness: 'codex',
    })
    const first = await reply('homeEnsureResult')
    sent = []
    homeHandlers.homeEnsureRequest(ctx, {
      type: 'homeEnsureRequest',
      requestId: 'e2',
      credentialId: CRED,
      harness: 'codex',
    })
    const second = await reply('homeEnsureResult')
    expect(first).toEqual({
      type: 'homeEnsureResult',
      requestId: 'e1',
      ok: true,
      homeId: `${CRED}:codex`,
      created: true,
    })
    expect(second).toMatchObject({
      requestId: 'e2',
      ok: true,
      homeId: `${CRED}:codex`,
      created: false,
    })
    const dir = join(root, 'homes', CRED, 'codex')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('answers not ok on a daemon built without homes', async () => {
    const ctx = { ...context(), homes: undefined } as unknown as DaemonContext
    homeHandlers.homeEnsureRequest(ctx, {
      type: 'homeEnsureRequest',
      requestId: 'e3',
      credentialId: CRED,
      harness: 'claude-code',
    })
    expect(await reply('homeEnsureResult')).toMatchObject({ requestId: 'e3', ok: false })
  })
})
