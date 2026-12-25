import { useCommands } from '@podium/client-core/react'
import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import { myPreferences } from '@podium/client-graph/per-user-records'
import type { MobxPool } from '@podium/client-graph/pool'
import type { NotificationRouting } from '@podium/model'
import { observer } from 'mobx-react-lite'
import { useState } from 'react'
import { StyleSheet, Text, TextInput, View } from 'react-native'
import { useMobilePoolProjection } from '../client/mobile-pool'
import type { MobileTrpc } from '../client/trpc'
import { InsetGroup, insetRow } from '../components/InsetGroup'
import { PressableScale } from '../components/PressableScale'
import { Toggle } from '../components/Toggle'
import { color, font, grid, leading, mono, sans } from '../theme/theme'

/** The desktop's words for the same switches (apps/web settings/sections/notifications). */
const NOTICE_KINDS = [
  ['mention', 'Mentions', 'Someone wrote your name in a task comment.'],
  [
    'concertmasterAsk',
    'Concertmaster questions',
    'A Concertmaster of yours asks you something while Podium is not on screen.',
  ],
  [
    'credentialAttention',
    'Credentials that need attention',
    'One of your credentials stopped working or is about to expire.',
  ],
  [
    'credentialShared',
    'Credentials shared with you',
    'Someone gave you use of one of their credentials.',
  ],
  [
    'harnessInstalls',
    'Harnesses Podium installed',
    'Updates of a harness on one of your machines have failed for three days.',
  ],
  [
    'serverHealth',
    'Server health',
    'Part of the server stopped keeping up and needs an admin to look.',
  ],
] as const satisfies readonly (readonly [keyof NotificationRouting['notices'], string, string])[]

const readRouting = (pool: MobxPool): NotificationRouting | undefined =>
  myPreferences(pool)?.notifications

/** A topic is a shared secret on a public service, so the offered one is random. */
export function suggestTopic(random: (bytes: Uint8Array) => Uint8Array = secureBytes): string {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789'
  const bytes = random(new Uint8Array(16))
  return `podium-${Array.from(bytes, (byte) => letters[byte % letters.length]).join('')}`
}
const secureBytes = (bytes: Uint8Array) =>
  globalThis.crypto.getRandomValues(bytes as Uint8Array<ArrayBuffer>)

/**
 * What reaches a phone while Podium is closed: the same personal choices the
 * desktop edits, one synced preference per row, so a change made offline is
 * sent later like any other.
 */
export const NotificationSettings = observer(function NotificationSettings() {
  const routing = useMobilePoolProjection(readRouting, undefined)
  const { noticeEmail } = useServerCapabilities()
  const { setPreferences } = useCommands<MobileTrpc>().preferences
  // A refused change is said by the app's error banner and the row moves back.
  const set = (values: Readonly<Record<string, unknown>>) =>
    void setPreferences(values).catch(() => {})
  if (!routing) {
    return (
      <InsetGroup>
        <View style={insetRow.row}>
          <Text style={styles.detail}>Your settings have not loaded yet.</Text>
        </View>
      </InsetGroup>
    )
  }
  return (
    <>
      <InsetGroup
        header="Push to your phone"
        footer="Podium sends through the free ntfy app: install it, then subscribe to this topic there. Anyone who knows the name can read it, so use a long one."
      >
        <TopicRow
          // A change from another client app replaces what the field shows.
          key={routing.ntfyTopic}
          topic={routing.ntfyTopic}
          onSave={(topic) => set({ 'notifications.ntfyTopic': topic })}
        />
      </InsetGroup>
      {noticeEmail ? (
        <InsetGroup header="Email" style={styles.group}>
          <SwitchRow
            label="Email me while I’m away"
            detail="Mentions, questions, credential alerts and agents that wait for you."
            value={routing.email ?? true}
            onChange={(on) => set({ 'notifications.email': on })}
          />
        </InsetGroup>
      ) : null}
      <InsetGroup
        header={noticeEmail ? 'Notice types' : 'What to push'}
        footer="Every notice still shows in the Inbox."
        style={styles.group}
      >
        {NOTICE_KINDS.map(([kind, label, detail]) => (
          <SwitchRow
            key={kind}
            label={label}
            detail={detail}
            value={routing.notices[kind]}
            onChange={(on) => set({ [`notifications.notices.${kind}`]: on })}
          />
        ))}
      </InsetGroup>
    </>
  )
})

function TopicRow({ topic, onSave }: { topic: string; onSave: (topic: string) => void }) {
  const [draft, setDraft] = useState(topic)
  const next = draft.trim()
  const changed = next !== topic
  return (
    <View style={styles.topic}>
      <TextInput
        accessibilityLabel="ntfy topic"
        style={styles.input}
        value={draft}
        onChangeText={setDraft}
        onSubmitEditing={() => changed && onSave(next)}
        placeholder="ntfy topic"
        placeholderTextColor={color.textMicro}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="done"
      />
      {changed || !draft ? (
        <PressableScale
          accessibilityRole="button"
          onPress={() => (changed ? onSave(next) : setDraft(suggestTopic()))}
          style={styles.action}
        >
          <Text style={styles.actionLabel}>
            {changed ? (next ? 'Save' : 'Turn off') : 'Suggest one'}
          </Text>
        </PressableScale>
      ) : null}
    </View>
  )
}

function SwitchRow({
  label,
  detail,
  value,
  onChange,
}: {
  label: string
  detail: string
  value: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <View style={styles.switchRow}>
      <View style={styles.text}>
        <Text style={styles.label}>{label}</Text>
        <Text style={styles.detail}>{detail}</Text>
      </View>
      <Toggle
        accessibilityLabel={label}
        accessibilityHint={detail}
        value={value}
        onValueChange={onChange}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  group: { marginTop: grid(6) },
  topic: { flexDirection: 'row', alignItems: 'center', paddingLeft: grid(3) },
  input: {
    ...mono(400),
    flex: 1,
    minWidth: 0,
    minHeight: 48,
    color: color.text,
    fontSize: font.small,
  },
  action: { minHeight: 48, justifyContent: 'center', paddingHorizontal: grid(3) },
  actionLabel: { ...sans(500), color: color.accentTint, fontSize: font.small },
  switchRow: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: grid(3),
    paddingHorizontal: grid(3),
    paddingVertical: grid(2.5),
  },
  text: { flex: 1, minWidth: 0, gap: 2 },
  label: { ...sans(400), color: color.text, fontSize: font.small, lineHeight: leading(15) },
  detail: { ...sans(400), color: color.textDim, fontSize: font.tiny, lineHeight: leading(13) },
})
