import { MachineQueryError, machineQueryReasonText } from '@podium/client-core/machine-queries'
import { observer } from '@podium/client-graph/react'
import { FILE_READ_TOO_LARGE } from '@podium/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FileReadError } from './FileReadError'
import { FileDocumentView } from './file-document-view'

afterEach(cleanup)

it.each([
  'machine-offline',
  'result-too-large',
] as const)('shows %s with Try again, and loads after retry', async (reason) => {
  const refusal = new MachineQueryError(reason, '')
  const read = vi
    .fn()
    .mockRejectedValueOnce(
      new MachineQueryError(
        reason,
        machineQueryReasonText(refusal, 'laptop', { tooLarge: FILE_READ_TOO_LARGE })!,
      ),
    )
    .mockResolvedValue({ ok: true, content: 'opened after retry', path: '/repo/a' })
  const doc = new FileDocumentView(
    { kind: 'worktree', root: '/repo' },
    '/repo/a',
    { readFileScoped: read, writeFileScoped: vi.fn() },
    { success: vi.fn(), error: vi.fn() },
  )
  const Viewer = observer(() =>
    doc.status === 'error' ? <FileReadError doc={doc} /> : <p>{doc.content}</p>,
  )
  render(<Viewer />)
  await act(() => doc.open())
  expect(screen.getByRole('alert').textContent).toContain(
    reason === 'machine-offline'
      ? 'laptop is offline. Start Podium on it and try again.'
      : FILE_READ_TOO_LARGE,
  )
  expect(read).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(screen.getByText('opened after retry')).toBeTruthy())
  expect(read).toHaveBeenCalledTimes(2)
  doc.close()
})
