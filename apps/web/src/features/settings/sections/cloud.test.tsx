import '@podium/client-graph/synced-models'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { normalizeSettings } from '@podium/runtime'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CloudContext } from '@/features/machines/cloud-place'
import { AdminViewerContext } from '../admin-viewer'
import { SettingsFrame } from '../settings-frame'
import { CloudSection } from './cloud'

let pool: MobxPool
const submit = vi.fn(async () => ({
  outcome: 'applied',
  result: {},
  receipt: { feedId: 'f', epoch: 'e', seq: 1 },
  replayed: false,
}))
const trpc = {
  cloud: {
    settings: {
      query: async () => ({
        canSetSleepAfter: true,
        githubApp: true,
        admin: {
          providers: [
            { id: 'one', name: 'First', state: 'at-capacity', sizes: ['medium'] },
            { id: 'two', name: 'Second', state: 'connected', sizes: ['medium'] },
          ],
          limits: { perMember: 6, awakePerMember: 2, awakePerWorkspace: 5 },
        },
      }),
    },
  },
  credentials: {
    list: {
      query: async () => [
        {
          type: 'git.token',
          id: 'mine',
          access: 'owner',
          label: 'My projects',
          identity: { host: 'git.example.com' },
          status: 'ok',
        },
        {
          type: 'git.token',
          id: 'shared',
          access: 'use',
          label: 'Other projects',
          identity: { host: 'git.example.com' },
          status: 'ok',
        },
        {
          type: 'git.token',
          id: 'removed',
          access: 'owner',
          label: 'Removed token',
          status: 'revoked',
        },
      ],
    },
  },
  sync: { submit: { mutate: submit } },
}
vi.mock('@/app/store-worklist-pool', () => ({ useWorklistPool: () => pool }))
vi.mock('@/app/header-data', () => ({ usePoolMachines: () => [] }))
vi.mock('../readers', () => ({ useSettingsMachines: () => [] }))
vi.mock('../stable-access', () => ({ useSettingsTrpc: () => trpc, useSettingsClient: () => ({}) }))
vi.mock('@podium/client-core/react', async (original) => ({
  ...(await original<typeof import('@podium/client-core/react')>()),
  useRequestClient: () => trpc,
  useUi: () => ({}),
  useCommands: () => ({ sessions: {} }),
}))
vi.mock('@/features/issues/NewIssueDialog', () => ({
  NewIssueDialog: ({ initialCloud }: { initialCloud: boolean }) => (
    <p>{initialCloud ? 'Cloud selected' : 'Auto'}</p>
  ),
}))

afterEach(() => {
  cleanup()
  pool.dispose()
  vi.clearAllMocks()
})

function open(admin: boolean) {
  pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
  const viewer = { status: 'ready' as const, sections: admin ? ['machines'] : [], retry: vi.fn() }
  const patch = vi.fn()
  const remember = vi.fn()
  const openIssue = vi.fn()
  const rows = [
    { id: 'theirs', owned: false, purpose: 'sandbox' },
    { id: 'long-lived', owned: true, purpose: 'machine' },
    { id: 'deleted', owned: true, purpose: 'sandbox' },
    ...(admin ? [{ id: 'mine', owned: true, purpose: 'sandbox' }] : []),
  ]
  pool.apply({
    type: 'update',
    rows: [
      ...rows.map(({ id, owned, purpose }) => ({
        kind: 'machine' as const,
        id,
        value: {
          id,
          name: id,
          owned,
          use: 'granted',
          cloud: {
            purpose,
            size: 'medium',
            powerDesired: id === 'deleted' ? 'deleted' : 'asleep',
            powerObserved: 'asleep',
            sleepAfterMinutes: 10,
            provider: 'one',
          },
        } as never,
      })),
      {
        kind: 'issue',
        id: 'task',
        value: {
          id: 'task',
          title: 'Review invoices',
          stage: 'in_progress',
          machineId: 'mine',
        } as never,
      },
    ],
  })
  render(
    <SettingsFrame
      page="cloud"
      selectedPage
      viewer={viewer}
      onClose={vi.fn()}
      onPageChange={vi.fn()}
    >
      <AdminViewerContext.Provider value={viewer}>
        <CloudContext.Provider
          value={{
            pool,
            last: { machineId: 'laptop' },
            remember,
            capabilities: {
              enabled: true,
              sizes: ['small', 'medium'],
              providers: [
                { id: 'one', name: 'First', state: 'at-capacity', sizes: ['medium'] },
                { id: 'two', name: 'Second', state: 'connected', sizes: ['medium'] },
              ],
            },
          }}
        >
          <CloudSection settings={normalizeSettings({})} patch={patch} openIssue={openIssue} />
        </CloudContext.Provider>
      </AdminViewerContext.Provider>
    </SettingsFrame>,
  )
  return { patch, remember, openIssue }
}

it('opens a cloud task from the empty state and keeps consent with the member’s git sources', async () => {
  const { patch, remember } = open(false)
  expect(await screen.findByText(/My projects · git.example.com/)).toBeTruthy()
  expect(screen.queryByText(/Other projects|Removed token|Provider order and limits/)).toBeNull()
  expect(screen.getByText('1. First')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Reorder/ })).toBeNull()
  expect(screen.queryByRole('table')).toBeNull()
  fireEvent.click(screen.getByRole('switch', { name: /Bring my agent setup/ }))
  expect(patch).toHaveBeenCalledWith({
    sandboxes: expect.objectContaining({ bringAgentSetup: true, useMachineGitLogins: false }),
  })
  const consent = screen.getByRole('switch', { name: /Use the git logins/ })
  expect(consent.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(consent)
  expect(patch).toHaveBeenCalledWith({
    sandboxes: expect.objectContaining({ useMachineGitLogins: true }),
  })
  fireEvent.click(screen.getByRole('combobox', { name: 'Default size' }))
  const small = await screen.findByRole('option', { name: 'Small' })
  fireEvent.pointerDown(small, { pointerType: 'mouse', button: 0 })
  fireEvent.click(small)
  expect(remember).toHaveBeenCalledWith({ machineId: 'laptop', defaultSize: 'small' })
  fireEvent.click(screen.getByRole('button', { name: 'New task in the cloud' }))
  expect(screen.getByText('Cloud selected')).toBeTruthy()
})

it('saves a keyboard reorder as a workspace preference', async () => {
  const { patch } = open(true)
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Reorder Second' }), {
    key: 'ArrowUp',
  })
  expect(patch).toHaveBeenCalledWith({ sandboxProviderOrder: ['two', 'one'] })
})

it('shows admin capacity without listing others’ sandboxes and targets the selected sandbox', async () => {
  const { openIssue } = open(true)
  expect(await screen.findByText('At capacity')).toBeTruthy()
  expect(screen.getByText('Awake per member')).toBeTruthy()
  expect(screen.getAllByRole('row')).toHaveLength(2)
  fireEvent.click(screen.getByRole('button', { name: 'Review invoices' }))
  expect(openIssue).toHaveBeenCalledWith('task')
  fireEvent.click(screen.getByRole('button', { name: /Cloud · Asleep/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Wake' }))
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'cloud.wake', input: { machineId: 'mine' } }),
    ),
  )
  fireEvent.click(screen.getByRole('button', { name: /Sleep time for/ }))
  fireEvent.click(screen.getByRole('switch', { name: /Stay awake/ }))
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'cloud.setSleepAfter',
        input: { machineId: 'mine', sleepAfterMinutes: 0 },
      }),
    ),
  )
})
