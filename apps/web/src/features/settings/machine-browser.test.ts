import type { DesktopBrowserSummary } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { type MachineBrowserApi, MachineBrowserSignIns } from './machine-browser'

function api(answer: DesktopBrowserSummary | Error, cleared?: DesktopBrowserSummary) {
  const browser = vi.fn(async () => {
    if (answer instanceof Error) throw answer
    return answer
  })
  const clearBrowser = vi.fn(async () => cleared ?? { state: 'ready' as const, signedInSites: 0 })
  const trpc: MachineBrowserApi = {
    desktop: { browser: { mutate: browser }, clearBrowser: { mutate: clearBrowser } },
  }
  return { trpc, browser, clearBrowser }
}

describe('MachineBrowserSignIns (POD-7732)', () => {
  it('says how many sites, and clears them', async () => {
    const { trpc, clearBrowser } = api({ state: 'ready', signedInSites: 4 })
    const row = new MachineBrowserSignIns('m1', trpc)
    await row.open()
    expect(row.value).toBe('Signed in to 4 sites')
    expect(row.canClear).toBe(true)
    await row.clear()
    expect(clearBrowser).toHaveBeenCalledWith({ machineId: 'm1' })
    expect(row.value).toBe('Not signed in anywhere')
    expect(row.canClear).toBe(false)
  })

  it('offers no clear where the machine cannot count', async () => {
    const row = new MachineBrowserSignIns('m1', api({ state: 'not-installed' }).trpc)
    await row.open()
    expect(row.value).toBeNull()
    expect(row.canClear).toBe(false)
    expect(row.description).toMatch(/cannot count or clear/)
  })

  it('hides itself when the machine is not the viewer’s to use', async () => {
    const notFound = Object.assign(new Error("unknown machine 'm1'"), {
      data: { code: 'NOT_FOUND' },
    })
    const row = new MachineBrowserSignIns('m1', api(notFound).trpc)
    await row.open()
    expect(row.hidden).toBe(true)
  })
})
