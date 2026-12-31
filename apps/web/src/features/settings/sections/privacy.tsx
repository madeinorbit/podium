import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
/** Workspace-wide reporting consent and server transcript retention. */
import type { PodiumSettings } from '@podium/runtime'
import { observer } from 'mobx-react-lite'
import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useSettingsTrpc } from '@/features/settings/stable-access'
import { useSettingsFrame } from '../settings-frame'
import { settingsReceipt } from '../settings-receipt'
import { forcedNotice, useForcedSetting } from '../use-forced-setting'
import { Row, Section } from './shared'

/** Browser-safe shape; the telemetry package's main entry imports node:fs. */
interface TelemetryStateWire {
  usage: 'on' | 'off' | 'absent'
  crash: 'on' | 'off' | 'absent'
  installId?: string
  suppressedBy?: 'DO_NOT_TRACK' | 'PODIUM_TELEMETRY'
  endpoint: string
}

const TIERS = [
  {
    key: 'usage',
    name: 'Usage reports',
    description:
      'Once a day: version, OS, counts of machines and sessions, which features are used.',
  },
  {
    key: 'crash',
    name: 'Crash reports',
    description:
      'The error type and the Podium source lines it came from. No messages, no outside frames.',
  },
] as const
type Tier = (typeof TIERS)[number]['key']

export const PrivacySection = observer(function PrivacySection({
  settings,
  patch,
}: {
  settings: PodiumSettings
  patch: (p: Partial<PodiumSettings>) => void
}): JSX.Element {
  const forcedUsage = useForcedSetting('telemetryUsage')
  const forcedCrash = useForcedSetting('telemetryCrash')
  const forced = { usage: forcedUsage, crash: forcedCrash }
  const trpc = useSettingsTrpc()
  const frame = useSettingsFrame()
  const [state, setState] = useState<TelemetryStateWire | null>(null)
  const [error, setError] = useState<{ tier?: Tier; message: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    trpc.telemetry.state
      .query()
      .then((next) => {
        if (alive) setState(next)
      })
      .catch((error: unknown) => {
        if (alive) setError({ message: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      alive = false
    }
  }, [trpc])

  const writeTier = async (key: Tier, on: boolean): Promise<boolean> => {
    setError(null)
    setBusy(true)
    try {
      setState(await trpc.telemetry.set.mutate({ [key]: on ? 'on' : 'off' }))
      return true
    } catch (error) {
      setError({ tier: key, message: error instanceof Error ? error.message : String(error) })
      return false
    } finally {
      setBusy(false)
    }
  }

  const setTier = async (key: Tier, on: boolean): Promise<void> => {
    if (!state || busy || state.suppressedBy || forced[key].forced) return
    const previous = state
    const previousOn = key === 'usage' ? previous.usage !== 'off' : previous.crash === 'on'
    setState({ ...previous, [key]: on ? 'on' : 'off' })
    if (!(await writeTier(key, on))) {
      setState(previous)
      return
    }
    settingsReceipt('Saved', {
      action: { label: 'Undo', onClick: () => void writeTier(key, previousOn) },
    })
  }

  const suppressed = state?.suppressedBy

  return (
    <>
      <Section title="Reports to the Podium team">
        {!state && !error && (
          <p className="settings-prose" role="status">
            Loading…
          </p>
        )}
        {suppressed && (
          <p data-testid="telemetry-suppressed" className="settings-prose mb-3 text-warning">
            {suppressed} disables all reports from this workspace.
          </p>
        )}
        {state &&
          TIERS.map((tier) => (
            <Row
              key={tier.key}
              label={tier.name}
              description={
                <>
                  {tier.description}
                  {forced[tier.key].forced && (
                    <span className="settings-micro mt-1 block">
                      {forcedNotice(forced[tier.key])}
                    </span>
                  )}
                </>
              }
              error={error?.tier === tier.key ? error.message : undefined}
              pending={busy}
            >
              <Switch
                aria-label={tier.name}
                data-testid={`telemetry-${tier.key}`}
                checked={
                  !suppressed &&
                  (tier.key === 'usage' ? state.usage !== 'off' : state.crash === 'on')
                }
                disabled={busy || Boolean(suppressed) || forced[tier.key].forced}
                onCheckedChange={(next) => void setTier(tier.key, next === true)}
              />
            </Row>
          ))}
        {error && !error.tier && (
          <p role="alert" className="settings-prose text-destructive">
            {error.message}
          </p>
        )}
        <Row label="See exactly what is sent">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              frame.openTakeover({
                title: 'What a report contains',
                content: <ReportTakeover />,
              })
            }
          >
            Show report
          </Button>
        </Row>
      </Section>
      <Section title="Transcripts">
        <TranscriptMirrorRow settings={settings} patch={patch} />
      </Section>
    </>
  )
})

/** Request answers belong to this takeover and are dropped when it closes. */
function ReportTakeover(): JSX.Element {
  const trpc = useSettingsTrpc()
  const forcedIdentity = useForcedSetting('telemetryInstallId')
  const forcedSince = useForcedSetting('telemetrySince')
  const [state, setState] = useState<TelemetryStateWire | null>(null)
  const [preview, setPreview] = useState<unknown>(null)
  const [loadingPreview, setLoadingPreview] = useState(true)
  const [example, setExample] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    trpc.telemetry.state
      .query()
      .then((next) => {
        if (alive) setState(next)
      })
      .catch((error: unknown) => {
        if (alive) setError(error instanceof Error ? error.message : String(error))
      })
    trpc.telemetry.preview
      .query()
      .then((next) => {
        if (alive) setPreview(next)
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setLoadingPreview(false)
      })
    // The same browser-safe example the CLI prints. Keep it out of the initial chunk.
    import('@podium/telemetry/example').then((module) => {
      if (alive) setExample(module.EXAMPLE_USAGE_REPORT_DISPLAY)
    })
    return () => {
      alive = false
    }
  }, [trpc])

  const resetId = async (): Promise<void> => {
    if (busy || loadingPreview || forcedIdentity.forced || forcedSince.forced) return
    setBusy(true)
    setError(null)
    try {
      setState(await trpc.telemetry.resetId.mutate())
      // The preview includes the install id; never leave the old id on screen.
      setPreview(null)
      setPreview(await trpc.telemetry.preview.query().catch(() => null))
      toast('Install id reset')
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Section list={false}>
        <p className="settings-micro mb-2">
          {preview ? 'Next report from this workspace' : 'What a report looks like'}
        </p>
        {/* Not .settings-prose: its 62ch measure is for wrapped explanations,
            and capped this block short of the Install id card below it. */}
        <pre
          data-testid="telemetry-report"
          className="w-full overflow-x-auto rounded-[9px] border border-border bg-muted p-4 font-mono text-[12.5px] text-muted-foreground leading-[1.6]"
        >
          {preview ? JSON.stringify(preview, null, 2) : example || 'Loading…'}
        </pre>
      </Section>
      <Section>
        <Row
          label="Install id"
          description={
            <>
              <code className="settings-value mb-1 block break-all">
                {state?.installId ?? (state ? 'Created when reports are on' : 'Loading…')}
              </code>
              Random. Resetting it makes future reports look like a new install.
              {(forcedIdentity.forced || forcedSince.forced) && (
                <span className="settings-micro mt-1 block">
                  {forcedNotice(forcedIdentity.forced ? forcedIdentity : forcedSince)}
                </span>
              )}
            </>
          }
          error={error}
          pending={busy}
        >
          {state?.installId && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || loadingPreview || forcedIdentity.forced || forcedSince.forced}
              onClick={() => void resetId()}
            >
              Reset
            </Button>
          )}
        </Row>
      </Section>
      <p className="settings-micro mt-3">
        Never sent: paths, repo names, branch names, prompts, code, agent output, environment
        variables, hostnames, usernames. IP addresses are dropped at ingest and never reach
        analytics.
      </p>
      {state && (
        <p className="settings-micro mt-2">
          Reports go to <code>{state.endpoint}</code>, which drops IP addresses and forwards to
          PostHog.
        </p>
      )}
    </>
  )
}

/** setup.info supplies the effective value and the deployment layer forcing it. */
function TranscriptMirrorRow({
  settings,
  patch,
}: {
  settings: PodiumSettings
  patch: (p: Partial<PodiumSettings>) => void
}): JSX.Element {
  const trpc = useSettingsTrpc()
  const [resolvedOn, setResolvedOn] = useState<boolean | null>(null)
  const [resolvedSource, setResolvedSource] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    trpc.setup.info
      .query()
      .then((info) => {
        if (!alive) return
        setResolvedOn(info.transcriptLake === 'on')
        setResolvedSource(info.transcriptLakeSource ?? null)
      })
      .catch(() => {
        // Older servers leave the stored preference in charge.
        if (!alive) return
        setResolvedOn(null)
        setResolvedSource(null)
      })
    return () => {
      alive = false
    }
  }, [trpc])

  const forcedBy =
    resolvedSource === 'env'
      ? "PODIUM_TRANSCRIPT_LAKE is set in this deployment's environment and overrides this setting."
      : resolvedSource === 'file'
        ? 'config.json sets this for the whole deployment and overrides this setting.'
        : null
  const checked = forcedBy ? (resolvedOn ?? true) : (settings.transcripts.mirror ?? true)
  const { hosted } = useServerCapabilities()
  const label = hosted
    ? 'Keep a copy of every transcript in Podium Cloud'
    : 'Keep a copy of every transcript on the server'

  return (
    <Row
      setting="transcripts.mirror"
      label={label}
      description={
        <>
          {hosted
            ? 'So a session stays searchable after the machine that ran it is gone.'
            : 'With this on, the server also keeps your older chats, whole long tool outputs and images, so you can read and search them when the machine that ran them is offline or gone. With it off, they stay on that machine: older chats open only while it is online, and chat text is not added to search. The text of chats you run now is stored on the server either way, because Podium shows them from there.'}
          {forcedBy && <span className="settings-micro mt-1 block text-warning">{forcedBy}</span>}
        </>
      }
      readOnlyValue={checked ? 'On' : 'Off'}
    >
      <Switch
        data-testid="transcript-mirror"
        aria-label={label}
        checked={checked}
        disabled={forcedBy !== null}
        onCheckedChange={(next) =>
          patch({ transcripts: { ...settings.transcripts, mirror: next } })
        }
      />
    </Row>
  )
}
