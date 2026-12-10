import type { EffectModel } from '@podium/client-graph/models'
import type { DesktopBrowserSummary } from '@podium/protocol'
import { observable, runInAction } from 'mobx'
import { describe, expect, it, vi } from 'vitest'
import {
  CLEAR_SIGN_INS_KIND,
  type MachineBrowserClient,
  type MachineBrowserMachine,
  MachineBrowserSignIns,
} from './machine-browser'

type Answer = DesktopBrowserSummary | { ok: false; reason: string; message: string }

/** A machine whose records this test moves, as the feed would. */
function machine(online = true) {
  const state = observable({ online, records: [] as EffectModel[] })
  const view: MachineBrowserMachine = {
    id: 'm1',
    name: 'Desk',
    get online() {
      return state.online
    },
    get commandStatuses() {
      return state.records
    },
  }
  const end = (id: string, record: Partial<EffectModel>) =>
    runInAction(() => {
      state.records = [{ id, kind: CLEAR_SIGN_INS_KIND, inFlight: false, ...record } as EffectModel]
    })
  return { view, state, end }
}

function client(answer: Answer) {
  const ask = vi.fn(async () =>
    'ok' in answer && answer.ok === false ? answer : { ok: true as const, answer },
  )
  const submit = vi.fn(async (_input: unknown) => ({
    outcome: 'applied' as const,
    result: { ok: true },
    receipt: { feedId: 'f', epoch: 'e', seq: 1 },
    replayed: false,
  }))
  const api = {
    machineQueries: { ask: { query: ask } },
    sync: { submit: { mutate: submit } },
  } as unknown as MachineBrowserClient
  return { api, ask, submit }
}

describe('MachineBrowserSignIns (POD-7732, POD-8075)', () => {
  it('asks the machine query for the count, and clears by a command, reading its record', async () => {
    const { view, end } = machine()
    const { api, ask, submit } = client({ state: 'ready', signedInSites: 4 })
    const row = new MachineBrowserSignIns(view, api, () => 'eff_clear')
    await row.open()
    expect(ask).toHaveBeenCalledWith(
      { machineId: 'm1', kind: 'desktop.sign-in-summary', request: {} },
      undefined,
    )
    expect(row.value).toBe('Signed in to 4 sites')
    expect(row.canClear).toBe(true)
    const clearing = row.clear()
    await vi.waitFor(() => expect(submit).toHaveBeenCalled())
    expect(JSON.stringify(submit.mock.calls[0]?.[0])).toContain('desktop.clear-sign-ins')
    end('eff_clear', { status: 'succeeded', result: { state: 'ready', signedInSites: 0 } })
    await clearing
    expect(row.value).toBe('Not signed in anywhere')
    expect(row.canClear).toBe(false)
  })

  it('a clear that waits for a machine that is not connected says so, and so does Too late', async () => {
    const { view, end } = machine(false)
    const { api } = client({ state: 'ready', signedInSites: 2 })
    const row = new MachineBrowserSignIns(view, api, () => 'eff_late')
    await row.open()
    const clearing = row.clear()
    await vi.waitFor(() => expect(row.clearId).toBe('eff_late'))
    expect(row.description).toBe('Desk is not connected.')
    end('eff_late', { status: 'expired', error: { code: 'start-by-passed', message: 'x' } })
    await expect(clearing).rejects.toThrow('Desk is not connected.')
    expect(row.description).toBe('Desk is not connected.')
  })

  it('offers no clear where the machine cannot count', async () => {
    const row = new MachineBrowserSignIns(machine().view, client({ state: 'not-installed' }).api)
    await row.open()
    expect(row.value).toBeNull()
    expect(row.canClear).toBe(false)
    expect(row.description).toMatch(/cannot count or clear/)
  })

  it('an offline machine is not connected; a refusal hides the row', async () => {
    const offline = new MachineBrowserSignIns(
      machine().view,
      client({ ok: false, reason: 'machine-offline', message: '' }).api,
    )
    await offline.open()
    expect(offline.description).toBe('Desk is not connected.')
    const refused = new MachineBrowserSignIns(
      machine().view,
      client({ ok: false, reason: 'forbidden', message: "unknown machine 'm1'" }).api,
    )
    await refused.open()
    expect(refused.hidden).toBe(true)
  })
})
