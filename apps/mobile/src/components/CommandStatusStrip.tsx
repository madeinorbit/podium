import { useCommands } from '@podium/client-core/react'
import type { EffectModel, IssueModel, SessionModel } from '@podium/client-graph/models'
import { asIssueId } from '@podium/model'
import type { CommandStatusTone } from '@podium/protocol/command-status'
import { useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { issueObserver as observer } from '../client/issue-observer'
import { useMobilePool } from '../client/mobile-pool'
import type { MobileTrpc } from '../client/trpc'
import { color, font, leading, mono, radius, sans, space } from '../theme/theme'
import { PressableScale } from './PressableScale'

type CommandAction = (id: string) => Promise<unknown>

/** Phone rendering of the same command models and words the web app reads. */
export const CommandStatusStrip = observer(function CommandStatusStrip({
  about,
  onCancel,
  onDismiss,
}: {
  about: IssueModel | SessionModel
  onCancel: CommandAction
  onDismiss: CommandAction
}) {
  const [error, setError] = useState<string | null>(null)
  const run = async (action: CommandAction, id: string) => {
    setError(null)
    try {
      await action(id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }
  if (about.commandStatuses.length === 0 && error === null) return null
  return (
    <View testID="command-status-strip" accessibilityLabel="Machine commands" style={styles.strip}>
      {about.commandStatuses.map((record) => (
        <CommandStatusRow
          key={record.id}
          record={record}
          onCancel={(id) => run(onCancel, id)}
          onDismiss={(id) => run(onDismiss, id)}
        />
      ))}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  )
})

const CommandStatusRow = observer(function CommandStatusRow({
  record,
  onCancel,
  onDismiss,
}: {
  record: EffectModel
  onCancel: CommandAction
  onDismiss: CommandAction
}) {
  const statusText = record.statusText
  if (statusText === undefined) return null
  return (
    <View testID={`command-status-${record.id}`} style={styles.row}>
      <View style={styles.heading}>
        <Text style={styles.title}>{statusText.title}</Text>
        {record.commandMachineName ? (
          <Text style={styles.machine}>{record.commandMachineName}</Text>
        ) : null}
      </View>
      <Text style={[styles.line, toneStyle[statusText.tone]]}>{statusText.line}</Text>
      {statusText.detail?.map((line) => (
        <Text key={line} style={styles.detail}>
          {line}
        </Text>
      ))}
      {record.canCancel ? (
        <CommandButton label={record.cancelLabel} onPress={() => void onCancel(record.id)} />
      ) : null}
      {record.canDismiss ? (
        <CommandButton label="Dismiss" onPress={() => void onDismiss(record.id)} />
      ) : null}
    </View>
  )
})

export const RemoveWorktreeAction = observer(function RemoveWorktreeAction({
  issue,
  onRemove,
}: {
  issue: IssueModel
  onRemove: CommandAction
}) {
  const [error, setError] = useState<string | null>(null)
  if (!issue.canRemoveWorktree) return null
  return (
    <View>
      <CommandButton
        label="Remove worktree"
        disabled={issue.removingWorktree}
        onPress={() => {
          setError(null)
          void onRemove(issue.id).catch((cause) =>
            setError(cause instanceof Error ? cause.message : String(cause)),
          )
        }}
      />
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  )
})

export const IssueCommandStatus = observer(function IssueCommandStatus({
  issueId,
}: {
  issueId: string
}) {
  const pool = useMobilePool()
  const commands = useCommands<MobileTrpc>().sessions
  if (!pool) return null
  const issue = pool.issueObject(issueId)
  if (!issue.canRemoveWorktree && issue.commandStatuses.length === 0) return null
  return (
    <View key={issue.id} style={styles.issue}>
      <CommandStatusStrip
        about={issue}
        onCancel={commands.cancelEffect}
        onDismiss={commands.dismissEffect}
      />
      <RemoveWorktreeAction
        issue={issue}
        onRemove={(id) => commands.removeWorktree(asIssueId(id))}
      />
    </View>
  )
})

export const SessionCommandStatus = observer(function SessionCommandStatus({
  sessionId,
}: {
  sessionId: string
}) {
  const pool = useMobilePool()
  const commands = useCommands<MobileTrpc>().sessions
  if (!pool) return null
  return (
    <CommandStatusStrip
      about={pool.sessionObject(sessionId)}
      onCancel={commands.cancelEffect}
      onDismiss={commands.dismissEffect}
    />
  )
})

/** Why the last move failed, or what a person should know of one that ended well. */
export function MoveNotice({
  said,
  failed = false,
}: {
  said: NonNullable<SessionModel['handoffFailure']>
  failed?: boolean
}) {
  const commands = useCommands<MobileTrpc>().sessions
  const [error, setError] = useState<string>()
  const dismiss = async () => {
    try {
      await commands.dismissEffect(said.id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }
  return (
    <View style={styles.heading}>
      <Text
        accessibilityRole={failed || error ? 'alert' : undefined}
        style={[failed || error ? styles.error : styles.detail, { flex: 1 }]}
      >
        {error ?? said.message}
      </Text>
      <CommandButton label="Dismiss" onPress={() => void dismiss()} />
    </View>
  )
}

function CommandButton({
  label,
  onPress,
  disabled = false,
}: {
  label: string
  onPress: () => void
  disabled?: boolean
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </PressableScale>
  )
}

const styles = StyleSheet.create({
  issue: { gap: space.sm },
  strip: { gap: space.sm },
  row: {
    gap: space.xs,
    padding: space.md,
    borderRadius: radius.card,
    backgroundColor: color.groupedCard,
  },
  heading: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', gap: space.sm },
  title: { ...sans(600), color: color.text, fontSize: font.small, flexGrow: 1 },
  machine: { ...sans(400), color: color.textDim, fontSize: font.tiny },
  line: { ...sans(400), fontSize: font.small, lineHeight: leading(font.small) },
  detail: { ...mono(), color: color.textDim, fontSize: font.tiny, lineHeight: leading(font.tiny) },
  error: { ...sans(400), color: color.dangerText, fontSize: font.small, padding: space.sm },
  button: {
    minHeight: 44,
    alignSelf: 'flex-start',
    justifyContent: 'center',
    paddingHorizontal: space.md,
    borderRadius: radius.control,
  },
  buttonText: { ...sans(500), color: color.accentTint, fontSize: font.small },
  pressed: { backgroundColor: color.surfacePressed },
  disabled: { opacity: 0.5 },
})

const toneStyle: Record<CommandStatusTone, { color: typeof color.text }> = {
  waiting: { color: color.textDim },
  running: { color: color.text },
  success: { color: color.textDim },
  failure: { color: color.dangerText },
  neutral: { color: color.textDim },
}
