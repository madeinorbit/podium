import {
  askMachine,
  isMachineQueryError,
  machineQueryReasonText,
} from '@podium/client-core/machine-queries'
import type { MachineModel } from '@podium/client-graph'
import { observer } from '@podium/client-graph/react'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Row } from './sections/shared'
import { useSettingsTrpc } from './stable-access'

/** A request answer belongs to this open detail pane; inventory itself remains a report. */
export const MachineRefresh = observer(function MachineRefresh({
  machine,
}: {
  machine: MachineModel
}) {
  const trpc = useSettingsTrpc()
  const active = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => () => active.current?.abort(), [])

  return (
    <Row
      label="Installed agents and logins"
      description={
        <>
          <span>Check what this machine can run now.</span>
          {message && (
            <span
              className={failed ? 'block text-destructive' : 'block'}
              role={failed ? 'alert' : 'status'}
            >
              {message}
            </span>
          )}
        </>
      }
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => {
          const request = new AbortController()
          active.current = request
          setBusy(true)
          setMessage(null)
          setFailed(false)
          void askMachine(
            trpc,
            MACHINE_QUERY_KINDS.machineRefresh,
            machine.id,
            { what: ['inventory'] },
            { signal: request.signal },
          )
            .then(({ changed }) => {
              if (!request.signal.aborted)
                setMessage(changed ? 'The machine reported a change.' : 'Everything is up to date.')
            })
            .catch((error: unknown) => {
              if (request.signal.aborted) return
              setFailed(true)
              setMessage(
                isMachineQueryError(error)
                  ? (machineQueryReasonText(error, machine.name) ?? null)
                  : error instanceof Error
                    ? error.message
                    : String(error),
              )
            })
            .finally(() => {
              if (!request.signal.aborted) setBusy(false)
            })
        }}
      >
        {busy ? 'Checking…' : 'Check again now'}
      </Button>
    </Row>
  )
})
