import { sandboxElapsed } from '@podium/client-core/cloud-place'
import type { startLine } from '@podium/client-graph/sandbox-view'
import { AlertCircle, Clock, LoaderCircle, Moon } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useClock } from '@/lib/clock-hooks'

function Elapsed({ since }: { since: string | null }) {
  const now = useClock(1000)
  const [first] = useState(now)
  const elapsed = sandboxElapsed(now, since, first)
  return (
    <span
      aria-hidden="true"
      className="min-w-[4ch] text-right font-mono text-[11px] tabular-nums text-muted-foreground"
    >
      {elapsed}s
    </span>
  )
}

export function SandboxStartLine({
  line,
  retry,
  busy,
  instead,
  putToSleep,
  cancel,
  signIn,
}: {
  line: ReturnType<typeof startLine>
  retry?: () => void
  busy?: boolean
  instead?: ReactNode
  putToSleep?: () => void
  cancel?: () => void
  signIn?: (label: string) => ReactNode
}) {
  if (!line) return null
  if (line.needsSignIn)
    return (
      <div
        role="status"
        className="flex min-h-7 flex-wrap items-center gap-2 text-xs text-foreground/80"
      >
        {signIn?.(line.label) ?? line.label}
      </div>
    )
  return (
    <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground/80 max-sm:[&>button]:min-h-9">
      <span
        role={line.failure ? 'alert' : 'status'}
        className="inline-flex min-w-0 items-center gap-1.5"
      >
        {line.failure ? (
          <AlertCircle aria-hidden="true" size={13} className="shrink-0 text-destructive" />
        ) : line.waiting ? (
          <Clock size={13} className="shrink-0" aria-hidden="true" />
        ) : line.since !== undefined ? (
          <LoaderCircle
            className="shrink-0 motion-safe:animate-spin"
            size={13}
            aria-hidden="true"
          />
        ) : (
          <Moon size={13} aria-hidden="true" />
        )}
        <span className={line.since !== undefined && !line.failure ? 'min-w-[14ch]' : undefined}>
          {line.label}
          {line.failure && <span className="text-destructive"> · {line.failure}</span>}
        </span>
      </span>
      {line.waiting ? (
        <>
          {line.offerSleep && (
            <button
              type="button"
              className="font-medium text-text-strong hover:underline"
              disabled={busy}
              onClick={putToSleep}
            >
              Put one to sleep
            </button>
          )}
          {instead}
          <button type="button" className="hover:underline" disabled={busy} onClick={cancel}>
            Cancel
          </button>
        </>
      ) : line.failure ? (
        <>
          <button
            type="button"
            className="font-medium text-text-strong hover:underline"
            disabled={busy}
            onClick={retry}
          >
            Retry
          </button>
          {instead}
        </>
      ) : (
        line.since !== undefined && <Elapsed since={line.since} />
      )}
    </div>
  )
}
