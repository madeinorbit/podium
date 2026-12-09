import { observer } from '@podium/client-graph/react'
import { Button } from '@/components/ui/button'
import type { FileDocumentView } from './file-document-view'

/** Every text preview shows the same refusal and repeats the read on request. */
export const FileReadError = observer(function FileReadError({ doc }: { doc: FileDocumentView }) {
  return (
    <div role="alert" className="space-y-3 p-4 text-sm text-muted-foreground">
      <p>{doc.message}</p>
      <Button variant="outline" size="sm" onClick={doc.reload}>
        Try again
      </Button>
    </div>
  )
})
