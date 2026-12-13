import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import { CUE_SOUNDS, play, SOUNDS_ENABLED_KEY } from '@podium/client-core/sound'
import type { PodiumSettings } from '@podium/runtime'
import { Info } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import { type JSX, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useSettingsDraft } from '../readers'
import { CommitInput, Row, Section, SwitchRow } from './shared'

const emailLabels = {
  mention: 'Mentions',
  'credential-attention': 'Credentials that need attention',
  'concertmaster-ask': 'Concertmaster questions',
  'agent-attention': 'Agents waiting for you',
}

export const NotificationsSection = observer(function NotificationsSection({
  settings,
  patch,
}: {
  settings: PodiumSettings
  patch: (p: Partial<PodiumSettings>) => void | Promise<void>
}): JSX.Element {
  const { noticeEmail } = useServerCapabilities()
  return (
    <>
      <Section title="On this computer">
        <BrowserNotificationsRow settings={settings} patch={patch} />
        <SoundsRow />
      </Section>
      {noticeEmail && (
        <Section title="Email">
          <SwitchRow
            setting="notifications.email"
            label="Email me while I’m away"
            description="Get mentions, Concertmaster questions, credential alerts and requests from waiting agents when no Podium window is visible."
            value={settings.notifications.email ?? true}
            onChange={(email) => patch({ notifications: { ...settings.notifications, email } })}
          />
          {settings.notifications.emailMuted?.map((kind) => (
            <Row
              key={kind}
              setting="notifications.emailMuted"
              label={emailLabels[kind]}
              description="You unsubscribed from these emails."
            >
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void patch({
                    notifications: {
                      ...settings.notifications,
                      emailMuted: settings.notifications.emailMuted?.filter(
                        (item) => item !== kind,
                      ),
                    },
                  })
                }
              >
                Resubscribe
              </Button>
            </Row>
          ))}
        </Section>
      )}
      <Section title="On your phone" hint="For when you are away from the computer.">
        <Row
          setting="notifications.ntfyTopic"
          label="ntfy topic"
          description="Push through the free ntfy app. Pick a long topic name nobody can guess."
        >
          <CommitInput
            aria-label="ntfy topic"
            className="font-mono"
            placeholder="podium-a8f3k2"
            value={settings.notifications.ntfyTopic}
            onChange={(event) =>
              void patch({
                notifications: { ...settings.notifications, ntfyTopic: event.target.value },
              })
            }
          />
        </Row>
      </Section>
      <NoticePushSection settings={settings} patch={patch} />
    </>
  )
})

const parseSounds = (raw: string | null): boolean => raw !== 'false'
const serializeSounds = (value: boolean): string => String(value)
function SoundsRow(): JSX.Element {
  const [enabled, setEnabled] = useSettingsDraft(SOUNDS_ENABLED_KEY, parseSounds, serializeSounds)
  return (
    <SwitchRow
      label="Sounds"
      device
      description="A short cue when an agent finishes, asks, or hits an error."
      value={enabled}
      onChange={(checked) => {
        setEnabled(checked)
        if (checked) play(CUE_SOUNDS.done)
      }}
    />
  )
}

function useNotificationPermission() {
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  )
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  useEffect(() => {
    const refresh = () =>
      setPermission(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])
  const grant = async () => {
    setPending(true)
    setError(null)
    try {
      setPermission(await Notification.requestPermission())
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setPending(false)
    }
  }
  return { permission, error, pending, grant }
}
/**
 * WHICH NOTICES REACH YOUR PHONE (POD-6881, spec §13). Every notice shows in
 * the tray; these choose which kinds are also pushed through ntfy above. A
 * mention, a credential that needs attention, a harness Podium installed that
 * stopped updating, a server that needs an admin and a Concertmaster's question
 * are on by default.
 */
const NOTICE_PUSH_ROWS = [
  {
    key: 'mention',
    label: 'Mentions',
    description: 'Someone wrote your name in a task comment.',
  },
  {
    key: 'credentialAttention',
    label: 'Credentials that need attention',
    description: 'One of your credentials stopped working or is about to expire.',
  },
  {
    key: 'credentialShared',
    label: 'Credentials shared with you',
    description: 'Someone gave you use of one of their credentials.',
  },
  {
    key: 'harnessInstalls',
    label: 'Harnesses Podium installed',
    description: 'Updates of a harness on one of your machines have failed for three days.',
  },
  {
    key: 'serverHealth',
    label: 'Server health',
    description: 'Part of the server stopped keeping up and needs an admin to look.',
  },
  {
    key: 'concertmasterAsk',
    label: 'Concertmaster questions',
    description: 'A Concertmaster of yours asks you something while Podium is not on screen.',
  },
] as const

const NoticePushSection = observer(function NoticePushSection({
  settings,
  patch,
}: {
  settings: PodiumSettings
  patch: (p: Partial<PodiumSettings>) => void | Promise<void>
}): JSX.Element {
  const { noticeEmail } = useServerCapabilities()
  const pushed = settings.notifications.notices
  return (
    <Section
      title={noticeEmail ? 'Notice types' : 'Notices on your phone'}
      hint={
        noticeEmail
          ? 'These switches control phone notifications and eligible emails. All notices still appear in the bell.'
          : 'Every notice shows in the bell at the top. These also send it to your phone.'
      }
    >
      {NOTICE_PUSH_ROWS.map((row) => (
        <SwitchRow
          key={row.key}
          setting={`notifications.notices.${row.key}`}
          label={row.label}
          description={row.description}
          value={pushed[row.key]}
          onChange={(on) =>
            patch({
              notifications: {
                ...settings.notifications,
                notices: { ...pushed, [row.key]: on },
              },
            })
          }
        />
      ))}
    </Section>
  )
})

const BrowserNotificationsRow = observer(function BrowserNotificationsRow({
  settings,
  patch,
}: {
  settings: PodiumSettings
  patch: (p: Partial<PodiumSettings>) => void | Promise<void>
}): JSX.Element {
  const { permission, grant, pending, error } = useNotificationPermission()
  return (
    <>
      <SwitchRow
        setting="notifications.web"
        label="Browser notifications"
        description="A system notification when an agent needs you and Podium is in the background. Applies to your account on every browser."
        value={settings.notifications.web}
        onChange={(web) => patch({ notifications: { ...settings.notifications, web } })}
      />
      {settings.notifications.web && (
        <div className="settings-list-note settings-prose">
          {/* One line, as the design has it: icon, the browser's answer, then the
              action. The button used to sit inline under a top margin, which
              dropped the sentence below the icon and left no gap before it. */}
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <Info className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              {permission === 'default'
                ? 'This browser has not been asked yet.'
                : permission === 'granted'
                  ? 'Notifications are allowed in this browser.'
                  : permission === 'denied'
                    ? 'Blocked in your browser settings — allow them there first.'
                    : 'This browser cannot show notifications.'}
            </span>
            {permission === 'default' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                disabled={pending}
                onClick={() => void grant()}
              >
                Allow notifications
              </Button>
            )}
          </div>
          {error && (
            <p className="mt-1 text-destructive" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </>
  )
})
