import '@/test-support/mock-core-store-handle'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileBrowserModal } from './FileBrowserModal'

afterEach(() => cleanup())

const listDir = vi.fn()
const openFileInWorktree = vi.fn()
vi.mock('@/app/store', () => {
  const useStore = () => ({ listDir, openFileInWorktree })
  // The selector-store hook reads slices off the same store shape.
  return {
    useStore,
    readFixture: (sel: (s: unknown) => unknown) => sel(useStore() as never),
  }
})
vi.mock('@/lib/hooks/use-is-mobile', () => ({ useIsMobile: () => false }))

describe('FileBrowserModal', () => {
  it('disables Up at the root', async () => {
    listDir.mockResolvedValue({ ok: true, path: '/w', entries: [{ name: 'src', isDir: true }] })
    render(<FileBrowserModal root="/w" title="files" onClose={vi.fn()} />)
    await screen.findByText('src')
    expect((screen.getByLabelText('Up') as HTMLButtonElement).disabled).toBe(true)
  })

  it('lists entries, navigates into a dir, opens a file', async () => {
    listDir.mockImplementation(async ({ path }: { path?: string }) =>
      path && path.endsWith('/src')
        ? { ok: true, path, entries: [{ name: 'index.ts', isDir: false }] }
        : {
            ok: true,
            path: '/w',
            entries: [
              { name: 'src', isDir: true },
              { name: 'a.md', isDir: false },
            ],
          },
    )
    const onClose = vi.fn()
    render(<FileBrowserModal root="/w" title="files" onClose={onClose} />)

    await screen.findByText('src')
    fireEvent.click(screen.getByText('src'))
    await screen.findByText('index.ts')
    fireEvent.click(screen.getByText('index.ts'))

    await waitFor(() =>
      expect(openFileInWorktree).toHaveBeenCalledWith({
        machineId: undefined,
        root: '/w',
        path: '/w/src/index.ts',
      }),
    )
    expect(onClose).toHaveBeenCalled()
  })
})

it('navigates Windows directories and opens files with native paths', async () => {
  const root = 'C:\\repo'
  listDir.mockReset()
  openFileInWorktree.mockReset()
  listDir.mockImplementation(async ({ path }: { path: string }) => ({
    ok: true,
    path,
    entries: path === root ? [{ name: 'src', isDir: true }] : [{ name: 'x.ts', isDir: false }],
  }))
  render(<FileBrowserModal root={root} title="files" onClose={vi.fn()} />)
  fireEvent.click(await screen.findByText('src'))
  fireEvent.click(await screen.findByText('x.ts'))
  expect(openFileInWorktree).toHaveBeenCalledWith({
    machineId: undefined,
    root,
    path: 'C:\\repo\\src\\x.ts',
  })
  fireEvent.click(screen.getByLabelText('Up'))
  await screen.findByText('src')
  expect((screen.getByLabelText('Up') as HTMLButtonElement).disabled).toBe(true)
})

it('Try again repeats the failed subfolder rather than reopening its parent', async () => {
  listDir.mockReset()
  listDir.mockResolvedValueOnce({ ok: true, path: '/w', entries: [{ name: 'src', isDir: true }] })
  listDir.mockRejectedValueOnce(new Error('laptop is offline. Start Podium on it and try again.'))
  listDir.mockResolvedValueOnce({
    ok: true,
    path: '/w/src',
    entries: [{ name: 'index.ts', isDir: false }],
  })
  render(<FileBrowserModal root="/w" title="files" onClose={vi.fn()} />)
  fireEvent.click(await screen.findByText('src'))
  await screen.findByText('laptop is offline. Start Podium on it and try again.')
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await screen.findByText('index.ts')
  expect(listDir).toHaveBeenLastCalledWith({ root: '/w', path: '/w/src', machineId: undefined })
})
