import type { ProjectHookReport } from '@podium/protocol/daemon'
import { AlertCircle } from 'lucide-react'

export function ProjectLog({
  setup,
  resume,
}: {
  setup: ProjectHookReport
  resume?: ProjectHookReport | undefined
}) {
  if (!setup.ran && !resume?.ran) return null
  const failure = setup.failed ? 'Setup failed' : resume?.failed ? 'Resume failed' : undefined
  return (
    <details className="min-w-0 text-xs text-muted-foreground">
      <summary className="w-fit cursor-pointer hover:text-foreground">
        {failure && (
          <span className="mr-2 inline-flex items-center gap-1 align-middle text-destructive">
            <AlertCircle aria-hidden size={13} />
            {failure}
          </span>
        )}
        <span className="underline underline-offset-2">{failure ? 'View log' : 'Sandbox log'}</span>
      </summary>
      {(
        [
          ['Setup', setup],
          ['Resume', resume],
        ] as const
      ).map(
        ([label, entry]) =>
          entry?.ran && (
            <div key={label} className="my-2 rounded-md border border-border p-3">
              <div className="mb-1 font-medium text-foreground">
                {label}
                {entry.failed && ' failed'}
              </div>
              {entry.logPath && <p className="mb-2 break-all font-mono">{entry.logPath}</p>}
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-foreground">
                {entry.log}
              </pre>
            </div>
          ),
      )}
    </details>
  )
}
