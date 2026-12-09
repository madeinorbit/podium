/** The shipping document owner and refusal UI, with a stubbed machine query. */
import {
  askMachine,
  type MachineQueryApi,
  MachineQueryError,
  machineQueryReasonText,
} from '@podium/client-core/machine-queries'
import { observer } from '@podium/client-graph/react'
import { asMachineId } from '@podium/model/browser'
import { FILE_READ_TOO_LARGE, MACHINE_QUERY_KINDS } from '@podium/protocol'
import { createRoot } from 'react-dom/client'
import { FileReadError } from '@/features/files/FileReadError'
import { FileDocumentView } from '@/features/files/file-document-view'
import '@/index.css'
import '@/styles.css'

const tooLarge = new URLSearchParams(location.search).get('reason') === 'result-too-large'
let asks = 0
const api: MachineQueryApi = {
  machineQueries: {
    ask: {
      query: async () =>
        ++asks === 1
          ? {
              ok: false,
              reason: tooLarge ? 'result-too-large' : 'machine-offline',
              message: tooLarge ? FILE_READ_TOO_LARGE : 'offline',
            }
          : {
              ok: true,
              answer: {
                ok: true,
                path: '/workspace/notes.md',
                content: 'File loaded after retry.',
              },
            },
    },
  },
}
const doc = new FileDocumentView(
  { kind: 'worktree', root: '/workspace', machineId: asMachineId('laptop') },
  '/workspace/notes.md',
  {
    readFileScoped: async () => {
      try {
        return await askMachine(api, MACHINE_QUERY_KINDS.fileRead, 'laptop', {
          root: '/workspace',
          path: '/workspace/notes.md',
        })
      } catch (error) {
        if (!(error instanceof MachineQueryError)) throw error
        throw new MachineQueryError(
          error.reason,
          machineQueryReasonText(error, 'laptop', { tooLarge: FILE_READ_TOO_LARGE }) ??
            error.message,
        )
      }
    },
    writeFileScoped: async () => ({ ok: false }),
  },
  { success: () => {}, error: () => {} },
)
const Viewer = observer(function Viewer() {
  return (
    <main className="m-8 flex h-80 flex-col overflow-hidden rounded-lg border border-border bg-card text-card-foreground shadow-sm">
      <header className="border-b border-border px-4 py-3 text-sm font-medium">
        notes.md{' '}
        <span className="ml-3 text-xs font-normal text-muted-foreground">laptop · /workspace</span>
      </header>
      {doc.status === 'error' ? (
        <FileReadError doc={doc} />
      ) : (
        <p className="p-4 text-sm">{doc.status === 'loading' ? 'Loading…' : doc.content}</p>
      )}
    </main>
  )
})
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.add('dark')
createRoot(document.getElementById('root')!).render(<Viewer />)
void doc.open()
