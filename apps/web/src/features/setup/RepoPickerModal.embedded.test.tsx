import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { FOLDER_TRUST_NOTICE } from './folder-trust-notice'
import { RepoPickerModal } from './RepoPickerModal'

const trpc = vi.hoisted(() => ({}))

vi.mock('@/features/settings/stable-access', () => ({ useSettingsTrpc: () => trpc }))
vi.mock('./GitHubProjectIntake', () => ({ GitHubProjectIntake: () => null }))

afterEach(cleanup)

test('the embedded picker shares the pane and returns without a dialog', () => {
  const onClose = vi.fn()
  render(<RepoPickerModal embedded onClose={onClose} onPick={vi.fn()} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('heading', { name: 'Add a repository' })).toBeTruthy()
  const picker = screen.getByRole('region', { name: 'Repository picker' })
  expect(document.activeElement).toBe(picker)
  fireEvent.keyDown(picker, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledExactlyOnceWith()
})

test('the repository path field says the added folder is trusted', () => {
  render(<RepoPickerModal embedded onClose={vi.fn()} onPick={vi.fn()} />)
  expect(
    screen.getByRole('textbox', { name: /^Repo path on /, description: FOLDER_TRUST_NOTICE }),
  ).toBeTruthy()
})

const LAPTOP = {
  id: 'laptop',
  name: 'laptop',
  hostname: 'laptop',
  online: true,
  serviceAssignment: { server: false, agentExecution: true },
  availability: { epoch: 'boot-1', server: false, daemon: true, supervisor: true },
}
const ASLEEP = {
  ...LAPTOP,
  online: false,
  availability: { ...LAPTOP.availability, daemon: false, supervisor: false },
}
const LISTING = { path: '/home/ada', homePath: '/home/ada', parentPath: '/home', entries: [] }

/** Folder browsing is the `dir.browse` machine query (POD-8022). */
function askingWith(...answers: unknown[]) {
  const query = vi.fn(async () => answers.shift() ?? { ok: true, answer: LISTING })
  Object.assign(trpc, { machineQueries: { ask: { query } } })
  return query
}

const picker = (machine: unknown) => (
  <RepoPickerModal
    embedded
    onClose={vi.fn()}
    onPick={vi.fn()}
    machines={[machine as never]}
    selectedMachineId={LAPTOP.id as never}
  />
)

test('the picker asks again by itself when the machine record turns online', async () => {
  const query = askingWith()
  const view = render(picker(ASLEEP))
  await screen.findByText(/folders can't be browsed right now/)
  expect(query).not.toHaveBeenCalled()
  view.rerender(picker(LAPTOP))
  await vi.waitFor(() =>
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ machineId: 'laptop', kind: 'dir.browse' }),
      expect.anything(),
    ),
  )
})

test('a refusal shows its sentence with Try again, which asks again', async () => {
  const query = askingWith({ ok: false, reason: 'timeout', message: 'no answer in 20 s' })
  render(picker(LAPTOP))
  const retry = await screen.findByRole('button', { name: 'Try again' })
  expect(screen.getByText(/laptop did not answer in time/)).toBeTruthy()
  fireEvent.click(retry)
  await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
})
