import { ServerCapabilitiesContext } from '@podium/client-core/react/server-capabilities'
import { cloudServer } from '@/test-support/auth-capabilities'
import '@/test-support/mock-core-store-handle'
import { DEFAULT_SETTINGS, type PodiumSettings } from '@podium/runtime'
/**
 * Settings → Privacy tests.
 *
 * The behaviours that matter: the toggle self-persists (no Save button to
 * forget), a kill switch disables it WITH the reason, and the page shows the
 * real report rather than marketing copy.
 */
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const trpcMock = vi.hoisted(() => ({
  state: vi.fn(),
  set: vi.fn(),
  resetId: vi.fn(),
  preview: vi.fn(),
  setupInfo: vi.fn(),
  provenance: vi.fn(),
  openTakeover: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('../settings-frame', () => ({
  useSettingsFrame: () => ({ openTakeover: trpcMock.openTakeover }),
}))
vi.mock('sonner', () => ({ toast: trpcMock.toast }))

vi.mock('@/app/store', () => {
  const trpc = {
    telemetry: {
      state: { query: trpcMock.state },
      set: { mutate: trpcMock.set },
      resetId: { mutate: trpcMock.resetId },
      preview: { query: trpcMock.preview },
    },
    setup: { info: { query: trpcMock.setupInfo }, provenance: { query: trpcMock.provenance } },
  }
  return {
    readFixture: (fn: (s: unknown) => unknown) => fn({ trpc }),
  }
})

import { resetForcedSettingCache } from '../use-forced-setting'
import { PrivacySection } from './privacy'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

const OFF = { usage: 'absent', crash: 'absent', endpoint: 'https://pulse.meetpodium.com/v1/u' }

beforeEach(() => {
  resetForcedSettingCache()
  trpcMock.provenance.mockResolvedValue({})
  trpcMock.state.mockResolvedValue(OFF)
  trpcMock.preview.mockResolvedValue(null)
  trpcMock.set.mockImplementation(async (input: Record<string, string>) => ({
    ...OFF,
    ...input,
    installId: '3f9c1a2e-0000-4000-8000-000000000000',
  }))
  trpcMock.resetId.mockResolvedValue({ ...OFF, installId: 'new-id-0000-4000-8000-000000000000' })
  trpcMock.setupInfo.mockResolvedValue({ transcriptLake: 'on', transcriptLakeSource: 'default' })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const settings = DEFAULT_SETTINGS

it('names cloud storage for the workspace transcript preference', async () => {
  const view = render(
    <ServerCapabilitiesContext.Provider value={cloudServer}>
      <PrivacySection settings={settings} patch={vi.fn()} />
    </ServerCapabilitiesContext.Provider>,
  )
  await act(async () => {
    await flush()
  })
  expect(view.getByTestId('transcript-mirror').getAttribute('aria-label')).toContain('Podium Cloud')
  expect(view.queryByText(/every transcript on the server/)).toBeNull()
  expect(view.queryByText(/stored on the server either way/)).toBeNull()
})

const renderSection = async (patch: (p: Partial<PodiumSettings>) => void = () => {}) => {
  const { container } = render(<PrivacySection settings={settings} patch={patch} />)
  await act(async () => {
    await flush()
  })
  return within(container)
}

const renderReport = async () => {
  const page = await renderSection()
  expect(page.queryByTestId('telemetry-report')).toBeNull()
  expect(trpcMock.preview).not.toHaveBeenCalled()
  fireEvent.click(page.getByRole('button', { name: 'Show report' }))
  const flow = trpcMock.openTakeover.mock.calls.at(-1)?.[0]
  expect(flow.title).toBe('What a report contains')
  const { container } = render(flow.content)
  await act(flush)
  return within(container)
}

describe('PrivacySection', () => {
  it('shows usage ON and crash OFF on a fresh install — the effective state (POD-5922)', async () => {
    const view = await renderSection()
    expect(view.getByTestId('telemetry-usage').getAttribute('aria-checked')).toBe('true')
    expect(view.getByTestId('telemetry-crash').getAttribute('aria-checked')).toBe('false')
    expect(view.queryByText(/never enabled/i)).toBeNull()
    expect(view.queryByText(/\(default\)/i)).toBeNull()
  })

  it('shows an explicit usage off as off, and an explicit crash on as on', async () => {
    trpcMock.state.mockResolvedValue({ ...OFF, usage: 'off', crash: 'on' })
    const view = await renderSection()
    expect(view.getByTestId('telemetry-usage').getAttribute('aria-checked')).toBe('false')
    expect(view.getByTestId('telemetry-crash').getAttribute('aria-checked')).toBe('true')
  })

  it('persists a toggle IMMEDIATELY — there is no Save button to forget', async () => {
    const view = await renderSection()
    await act(async () => {
      // The Switch is a Base UI button with no htmlFor label — click it directly.
      fireEvent.click(view.getByTestId('telemetry-usage'))
      await flush()
    })
    expect(trpcMock.set).toHaveBeenCalledWith({ usage: 'off' })
    expect(view.getByTestId('telemetry-usage').getAttribute('aria-checked')).toBe('false')
  })

  it('undoes a reporting change through telemetry.set', async () => {
    const view = await renderSection()
    await act(async () => {
      fireEvent.click(view.getByTestId('telemetry-usage'))
      await flush()
    })
    const options = trpcMock.toast.mock.calls.at(-1)?.[1]
    expect(options.action.label).toBe('Undo')
    await act(async () => {
      options.action.onClick()
      await flush()
    })
    expect(trpcMock.set).toHaveBeenLastCalledWith({ usage: 'on' })
    expect(view.getByTestId('telemetry-usage').getAttribute('aria-checked')).toBe('true')
  })

  it('toggles each tier independently', async () => {
    const view = await renderSection()
    await act(async () => {
      fireEvent.click(view.getByTestId('telemetry-crash'))
      await flush()
    })
    expect(trpcMock.set).toHaveBeenCalledWith({ crash: 'on' })
    expect(trpcMock.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ usage: expect.anything() }),
    )
  })

  it('reverts the switch when the write fails (never a false "off")', async () => {
    trpcMock.set.mockRejectedValue(new Error('disk full'))
    const view = await renderSection()
    await act(async () => {
      fireEvent.click(view.getByTestId('telemetry-usage'))
      await flush()
    })
    expect(view.getByTestId('telemetry-usage').getAttribute('aria-checked')).toBe('true')
    expect(view.getByRole('alert').textContent).toContain('disk full')
  })

  it('disables the switches and says WHY under a kill switch', async () => {
    trpcMock.state.mockResolvedValue({ ...OFF, suppressedBy: 'DO_NOT_TRACK' })
    const view = await renderSection()
    expect(view.getByTestId('telemetry-suppressed').textContent).toContain('DO_NOT_TRACK')
    expect(view.getByTestId('telemetry-usage').hasAttribute('data-disabled')).toBe(true)
    expect(view.getByTestId('telemetry-usage').getAttribute('aria-checked')).toBe('false')
  })

  it('loads the example report only inside the report takeover', async () => {
    const view = await renderReport()
    await waitFor(() =>
      expect(view.getByTestId('telemetry-report').textContent).toContain('"installAge": "1-7d"'),
    )
    expect(view.getByText(/what a report looks like/i)).toBeTruthy()
  })

  it('shows the REAL pending report once there is one', async () => {
    trpcMock.preview.mockResolvedValue({ schema: 1, sessions: { codex: 7 } })
    const view = await renderReport()
    expect(view.getByText(/next report from this workspace/i)).toBeTruthy()
    expect(view.getByTestId('telemetry-report').textContent).toContain('"codex": 7')
  })

  it('names what is never sent, and where reports go in the takeover', async () => {
    const view = await renderReport()
    expect(view.getByText(/never sent:/i).textContent).toMatch(/repo names/i)
    expect(view.getByText(/drops IP addresses/i).textContent).toContain('pulse.meetpodium.com/v1/u')
  })

  it('offers a reset only once an install id exists', async () => {
    expect((await renderReport()).queryByRole('button', { name: /reset/i })).toBeNull()
    cleanup()
    trpcMock.preview.mockClear()
    trpcMock.state.mockResolvedValue({ ...OFF, usage: 'on', installId: 'abc' })
    trpcMock.preview
      .mockResolvedValueOnce({ installId: 'abc' })
      .mockResolvedValue({ installId: 'new-id-0000-4000-8000-000000000000' })
    const view = await renderReport()
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: /reset/i }))
      await flush()
    })
    expect(trpcMock.resetId).toHaveBeenCalled()
    expect(trpcMock.preview).toHaveBeenCalledTimes(2)
    expect(view.getByTestId('telemetry-report').textContent).toContain('new-id-0000')
    expect(view.getByTestId('telemetry-report').textContent).not.toContain('abc')
  })
})

/**
 * Transcript mirroring (PDM-26): a privacy question before it is a storage one,
 * and one a deployment can take away.
 */
describe('mirror transcripts to this server', () => {
  it('is on when nobody has chosen — absent is not off', async () => {
    const view = await renderSection()
    expect(view.getByTestId('transcript-mirror').getAttribute('aria-checked')).toBe('true')
  })

  it('says what is stored on the server even with the switch off (POD-9520)', async () => {
    const view = await renderSection()
    expect(
      view.getByText(/The text of chats you run now is stored on the server either way/),
    ).toBeTruthy()
  })

  it('passes the transcript change to the existing settings writer', async () => {
    const patch = vi.fn()
    const view = await renderSection(patch)
    fireEvent.click(view.getByTestId('transcript-mirror'))
    expect(patch).toHaveBeenCalledWith({ transcripts: { mirror: false } })
  })

  it('shows what the DEPLOYMENT chose, locked, when the environment holds it', async () => {
    trpcMock.setupInfo.mockResolvedValue({ transcriptLake: 'off', transcriptLakeSource: 'env' })
    const view = await renderSection()
    const toggle = view.getByTestId('transcript-mirror')
    // Not the stored preference (which is still "on"): a disabled control that
    // is also wrong would be worse than no control at all.
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.hasAttribute('data-disabled')).toBe(true)
    expect(view.getByText(/PODIUM_TRANSCRIPT_LAKE is set in this deployment/)).toBeTruthy()
  })

  it('names config.json when that is the layer holding it', async () => {
    trpcMock.setupInfo.mockResolvedValue({ transcriptLake: 'off', transcriptLakeSource: 'file' })
    const view = await renderSection()
    expect(view.getByText(/config.json sets this for the whole deployment/)).toBeTruthy()
  })

  it('an older server that says nothing leaves the stored preference in charge', async () => {
    trpcMock.setupInfo.mockRejectedValue(new Error('No procedure found'))
    const view = await renderSection()
    const toggle = view.getByTestId('transcript-mirror')
    expect(toggle.hasAttribute('data-disabled')).toBe(false)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })
})

it('refuses the reset affordance when a file overrides the telemetry identity', async () => {
  trpcMock.state.mockResolvedValue({ ...OFF, installId: 'operator-id' })
  trpcMock.provenance.mockResolvedValue({ telemetryInstallId: { source: 'file' } })
  const section = await renderReport()
  const reset = section.getByRole('button', { name: 'Reset' }) as HTMLButtonElement
  expect(reset.disabled).toBe(true)
  expect(section.getByText(/config.json overrides/)).toBeTruthy()
  fireEvent.click(reset)
  expect(trpcMock.resetId).not.toHaveBeenCalled()
})
