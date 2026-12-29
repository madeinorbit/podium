/**
 * "TELL IT WHEN SOMETHING HAPPENS" (POD-9406): one section of a connection's pane. Podium sends a
 * request to the assistant's own address when a task it started finishes a turn, needs an answer
 * or fails. The key goes in and is never shown again.
 */
import { relativeTime } from '@podium/client-core/focus'
import { observer, useOpeningView } from '@podium/client-graph/react'
import type { AssistantConnectionId } from '@podium/model/browser'
import { type JSX, useCallback, useEffect, useState } from 'react'
import { useWorklistPool } from '@/app/store-worklist-pool'
import { Button } from '@/components/ui/button'
import { useAgeNow } from '@/lib/clock-hooks'
import {
  type AlertsApi,
  type ConnectionAlerts,
  ConnectionAlertsView,
} from './connection-alerts-view'
import { Row, SecretRow, Section, SwitchRow, TextRow } from './shared'

export const ConnectionAlertsSection = observer(function ConnectionAlertsSection({
  api,
  id,
  name,
}: {
  api: AlertsApi
  id: AssistantConnectionId
  name: string
}): JSX.Element | null {
  const create = useCallback(() => new ConnectionAlertsView(api, id), [api, id])
  const view = useOpeningView(useWorklistPool(), create)
  useEffect(() => {
    void view?.reload()
  }, [view])
  const alerts = view?.answer
  if (!view || (alerts && !alerts.available)) return null
  return (
    <Section
      title="Tell it when something happens"
      hint={`Podium calls ${name} when a task it started finishes a turn, needs an answer or fails, so it does not have to keep asking.`}
    >
      {alerts ? (
        <AlertRows view={view} alerts={alerts} name={name} />
      ) : (
        <p role={view.error ? 'alert' : undefined} className="settings-prose">
          {view.error ? 'Couldn’t load this setting.' : 'Loading…'}
        </p>
      )}
    </Section>
  )
})

const AlertRows = observer(function AlertRows({
  view,
  alerts,
  name,
}: {
  view: ConnectionAlertsView
  alerts: ConnectionAlerts
  name: string
}): JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const { url, hasKey, on, stopped, last } = alerts
  const test = async (): Promise<void> => {
    setError(null)
    try {
      await view.test()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }
  return (
    <>
      <TextRow
        label="Webhook address"
        description={`Where ${name} can be called: the webhook of a routine or an automation. It receives the task’s name, its link and what the agent said.`}
        placeholder="https://"
        value={url ?? ''}
        onChange={(next) => view.change({ url: next.trim() || null })}
      />
      {url !== null && (
        <>
          <SecretRow
            label="Webhook key"
            description="Sent with every call, so that only Podium can use the address. It is not shown again."
            present={hasKey}
            onSave={(key) => view.change({ key })}
            onRemove={() => view.change({ key: null })}
          />
          <SwitchRow
            label={`Tell ${name}`}
            description={stopped ?? undefined}
            value={on}
            onChange={(next) => view.change({ on: next })}
          />
          <Row
            label="Last delivery"
            description={last ? undefined : 'Nothing was sent yet.'}
            error={error}
          >
            {last && (
              <span className={last.ok ? 'settings-prose' : 'settings-prose text-destructive'}>
                {last.task ?? 'Test'}, <Ago at={last.at} />: {last.result}
              </span>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={view.testing}
              onClick={() => void test()}
            >
              {view.testing ? 'Sending…' : 'Send a test'}
            </Button>
          </Row>
        </>
      )}
    </>
  )
})

function Ago({ at }: { at: string }): JSX.Element {
  const now = useAgeNow(at)
  return <>{relativeTime(at, now)}</>
}
