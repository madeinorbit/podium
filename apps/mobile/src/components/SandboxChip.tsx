import {
  type SandboxPreviewRequest,
  sandboxDeleteDescription,
  sandboxDeleteTimeout,
  sandboxElapsed,
  sandboxMoveChoices,
  sandboxMoveRefusal,
  sandboxSleepWarning,
  sizeLabel,
} from '@podium/client-core/cloud-place'
import { sessionDisplayName } from '@podium/client-core/values'
import type { SessionModel } from '@podium/client-graph/models'
import { type Sandbox, SandboxDeletion, type SandboxPower } from '@podium/client-graph/sandbox-view'
import {
  type MachineFacts,
  type MachineId,
  machineOptionLabel,
  sandboxNotices,
} from '@podium/model'
import { observer } from 'mobx-react-lite'
import { type Ref, useEffect, useImperativeHandle, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import { useClock } from '../lib/clock-hooks'
import { color, font, leading, mono, radius, sans, space } from '../theme/theme'
import { BottomSheet } from './BottomSheet'
import { Icon } from './Icon'
import { ChevronDown, Cloud, Moon, Play, RefreshCw, X } from './icons'
import { PressableScale } from './PressableScale'

export function sandboxComposerPlaceholder(
  state: SessionModel['cloudSleepState'] | 'deleted',
  fallback: string,
) {
  if (state === 'deleted') return 'Message to start a new sandbox'
  if (state === 'waking') return 'Message while it wakes…'
  return state ? 'Message to wake it' : fallback
}

type Power = 'wake' | 'sleep' | 'retry' | 'cancelStart'
export type PowerHandle = (machine: string, action: Power) => void

const powerLabels = {
  cancelStart: { label: 'Cancel start', icon: X },
  sleep: { label: 'Put to sleep', icon: Moon },
  wake: { label: 'Wake', icon: Play },
  retry: { label: 'Retry', icon: RefreshCw },
}

export function powerChoice(box: Sandbox, session?: SessionModel) {
  const progress = box.progress(session)
  const action: Power = progress?.waiting
    ? 'cancelStart'
    : progress?.failure || box.state === 'Failed'
      ? 'retry'
      : box.state === 'Asleep'
        ? 'wake'
        : 'sleep'
  return {
    action,
    ...powerLabels[action],
    disabled: action === 'sleep' && box.state !== 'Running',
    progress,
  }
}

function Elapsed({ since }: { since: string | null }) {
  const now = useClock(1000)
  const [first] = useState(now)
  const elapsed = sandboxElapsed(now, since, first)
  return <Text style={styles.time}>{elapsed}s</Text>
}

function Link({
  label,
  disabled,
  danger,
  onPress,
}: {
  label: string
  disabled?: boolean
  danger?: boolean
  onPress: () => void
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={styles.link}
    >
      <Text style={[styles.action, danger && styles.danger, disabled && styles.disabled]}>
        {label}
      </Text>
    </PressableScale>
  )
}

/** The chip and the header action enter the same sleep confirmation and
 * report a refusal beside the sandbox that was asked to change. */
export const SandboxChip = observer(function SandboxChip({
  box,
  session,
  trigger,
  power,
  preview,
  signIn,
  move,
  machines,
}: {
  box: Sandbox
  session?: SessionModel
  trigger?: Ref<PowerHandle>
  preview: SandboxPreviewRequest
  power: (action: SandboxPower, sleepTarget?: MachineId) => Promise<void>
  signIn?: () => Promise<void>
  move?: (machine: MachineFacts) => Promise<void>
  machines: () => readonly MachineFacts[]
}) {
  const [sheet, setSheet] = useState<'details' | 'sleep' | 'move' | 'choose' | 'delete'>()
  const [sleepId, setSleepId] = useState<MachineId>()
  const sleeper = sleepId ? box.sleepChoices.find((item) => item.machine.id === sleepId) : box
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const choice = powerChoice(box, session)
  const run = async (send: () => Promise<void>) => {
    if (busy) return
    setSheet(undefined)
    setBusy(true)
    setError('')
    try {
      await send()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }
  const act = () => {
    if (busy || choice.disabled) return
    if (choice.action === 'sleep' && box.interruptedBySleep.length) {
      setSleepId(undefined)
      setSheet('sleep')
    } else void run(() => power(choice.action))
  }
  useImperativeHandle(trigger, () => (machine, action) => {
    // Menus snapshot their entries when opened. A seat can move meanwhile.
    if (machine === box.machine.id && action === choice.action) act()
  })
  const cloud = box.machine.cloud
  if (!cloud) return null
  const label = ['Cloud', box.state, box.sharingLabel].filter(Boolean).join(' · ')
  if (box.state === 'Deleted')
    return (
      <View style={styles.saved} accessibilityLiveRegion="polite">
        <View style={styles.progress}>
          <Icon as={Cloud} color={color.textDim} size={16} />
          <Text style={styles.label}>{label}</Text>
        </View>
        <Text style={styles.detail}>{box.workNotice}</Text>
      </View>
    )
  const line = choice.progress
  const moveRefused = session && sandboxMoveRefusal(session)
  const title =
    sheet === 'choose'
      ? 'Put one to sleep'
      : sheet === 'sleep'
        ? sleepId && sleeper
          ? `Put ${sleeper.machine.name} to sleep?`
          : 'Put sandbox to sleep?'
        : sheet === 'move'
          ? 'Move to a machine'
          : box.machine.name
  return (
    <View style={styles.wrap}>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint="Sandbox actions"
        style={styles.target}
        disabled={busy}
        onPress={() => setSheet('details')}
      >
        <View style={styles.chip}>
          <Icon
            as={Cloud}
            color={box.state === 'Failed' ? color.danger : color.textDim}
            size={16}
          />
          <Text style={[styles.label, box.state === 'Failed' && styles.error]}>{label}</Text>
          {busy ? (
            <ActivityIndicator size="small" color={color.textDim} />
          ) : (
            <Icon as={ChevronDown} size={14} color={color.textDim} />
          )}
        </View>
      </PressableScale>
      {box.workNotice && <Text style={styles.detail}>{box.workNotice}</Text>}
      {box.saveFailure && (
        <Text accessibilityRole="alert" style={[styles.detail, styles.warning]}>
          {box.saveFailure}
        </Text>
      )}
      {line &&
        (line.needsSignIn && signIn ? (
          <Link label={line.label} disabled={busy} onPress={() => void run(signIn)} />
        ) : (
          <View style={styles.progress} accessibilityLiveRegion="polite">
            {line.since !== undefined && !line.failure ? (
              <ActivityIndicator size="small" color={color.working} />
            ) : null}
            <Text style={styles.detail}>
              {line.label}
              {line.failure && <Text style={styles.error}> · {line.failure}</Text>}
            </Text>
            {line.since !== undefined && !line.failure && <Elapsed since={line.since} />}
          </View>
        ))}
      {line?.failure || line?.waiting ? (
        <View style={styles.actions}>
          {line.offerSleep && (
            <Link label="Put one to sleep" disabled={busy} onPress={() => setSheet('choose')} />
          )}
          {line.failure && <Link label="Retry" disabled={busy} onPress={act} />}
          {move && (
            <Link
              label="Run on a machine instead"
              disabled={busy}
              onPress={() => setSheet('move')}
            />
          )}
          {line.waiting && <Link label="Cancel" disabled={busy} onPress={act} />}
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={[styles.detail, styles.error]}>
          {error}
        </Text>
      ) : null}
      {sheet === 'delete' && (
        <DeleteSheet
          key={box.deleteKey}
          box={box}
          preview={preview}
          onClose={() => setSheet(undefined)}
          confirm={(action) => void run(() => power(action))}
        />
      )}
      {sheet && sheet !== 'delete' && (
        <BottomSheet
          visible
          scrollable
          onClose={() => setSheet(undefined)}
          accessibilityLabel={title}
          head={
            <View style={styles.head}>
              <Text style={styles.title}>{title}</Text>
              <Link
                label={sheet === 'details' ? 'Done' : 'Cancel'}
                onPress={() => setSheet(undefined)}
              />
            </View>
          }
        >
          <View style={styles.body}>
            {sheet === 'move' && session && move ? (
              <MoveChoices
                session={session}
                machines={machines()}
                move={(m) => void run(() => move(m))}
              />
            ) : sheet === 'choose' ? (
              <>
                <Text style={styles.detail}>
                  {box.sleepChoices.length
                    ? 'Choose a sandbox to free a place. Its work stays on disk.'
                    : 'You have no awake sandboxes to put to sleep. Your start will continue when a place opens.'}
                </Text>
                {box.sleepChoices.map((item) => {
                  const working = item.interruptedBySleep.length > 0
                  return (
                    <Link
                      key={item.machine.id}
                      label={`${item.tasks[0]?.title || item.machine.name} · ${working ? 'Working' : 'Idle'}`}
                      disabled={busy || !line?.waiting}
                      onPress={() => {
                        if (working) {
                          setSleepId(item.machine.id)
                          setSheet('sleep')
                        } else void run(() => power('sleep', item.machine.id))
                      }}
                    />
                  )
                })}
              </>
            ) : sheet === 'sleep' ? (
              <>
                <Text style={styles.detail}>
                  {sleeper ? sandboxSleepWarning : 'Sandbox no longer available'}
                </Text>
                {sleeper?.interruptedBySleep.map((agent) => (
                  <Text key={agent.id} style={styles.detail}>
                    {agent.agentKind === 'shell' ? 'Open terminal' : 'Working'} ·{' '}
                    {sessionDisplayName(agent)}
                  </Text>
                ))}
                <Link
                  label="Put to sleep"
                  disabled={busy || sleeper?.state !== 'Running' || (!!sleepId && !line?.waiting)}
                  onPress={() => void run(() => power('sleep', sleepId))}
                />
              </>
            ) : (
              <>
                <Text style={styles.detail}>
                  {[label, sizeLabel[cloud.size], box.providerName].filter(Boolean).join(' · ')}
                </Text>
                {sandboxNotices(cloud, Date.now()).map((notice) => (
                  <Text key={notice} style={styles.detail}>
                    {notice}
                  </Text>
                ))}
                <Link label={choice.label} disabled={busy || choice.disabled} onPress={act} />
                {move && session && (
                  <Link
                    label="Move to a machine"
                    disabled={busy || !!session.handingOffTo || !!moveRefused}
                    onPress={() => setSheet('move')}
                  />
                )}
                {move && moveRefused && <Text style={styles.detail}>{moveRefused}</Text>}
                {box.shared && (
                  <>
                    {box.tasks.map((task) => (
                      <Text style={styles.detail} key={task.id}>
                        Task · {task.title}
                      </Text>
                    ))}
                    {box.agents.map((agent) => (
                      <Text style={styles.detail} key={agent.id}>
                        {agent.agentKind === 'shell' ? 'Terminal' : 'Agent'} ·{' '}
                        {sessionDisplayName(agent)}
                      </Text>
                    ))}
                  </>
                )}
                {cloud.powerDesired !== 'deleted' && (
                  <Link
                    label="Delete sandbox"
                    danger
                    disabled={busy}
                    onPress={() => setSheet('delete')}
                  />
                )}
              </>
            )}
          </View>
        </BottomSheet>
      )}
    </View>
  )
})

const DeleteSheet = observer(function DeleteSheet({
  box,
  preview,
  onClose,
  confirm,
}: {
  box: Sandbox
  preview: SandboxPreviewRequest
  onClose: () => void
  confirm: (action: SandboxPower) => void
}) {
  const [view] = useState(() => new SandboxDeletion(box, preview))
  useEffect(() => view.open(), [view])
  const action = view.confirmation
  const work = view.preview?.work
  return (
    <BottomSheet
      visible
      scrollable
      onClose={onClose}
      accessibilityLabel={view.title}
      head={
        <View style={styles.head}>
          <Text style={styles.title}>{view.title}</Text>
          <Link label="Cancel" onPress={onClose} />
        </View>
      }
    >
      <View style={styles.body}>
        <Text style={styles.detail}>{sandboxDeleteDescription}</Text>
        {!!view.tasks.length && (
          <Text style={styles.detail}>{view.tasks.map((task) => `Task · ${task}`).join('\n')}</Text>
        )}
        {!!view.agents.length && (
          <Text style={styles.detail}>
            {view.agents.map((agent) => `Agent · ${agent}`).join('\n')}
          </Text>
        )}
        {view.preview === undefined ? (
          <Text style={styles.detail}>Checking unpushed work…</Text>
        ) : (
          <>
            {!!work?.length && (
              <View style={styles.work}>
                <Text style={styles.label}>{view.workLabel}</Text>
                <Text style={styles.detail}>{work.join('\n')}</Text>
              </View>
            )}
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.summary, view.discarding && styles.danger]}
            >
              {view.summary}
            </Text>
            {view.showTimeout && (
              <Text style={[styles.detail, styles.warning]}>{sandboxDeleteTimeout}</Text>
            )}
          </>
        )}
        {action && <Link label={view.confirmLabel} danger onPress={() => confirm(action)} />}
        {view.discarding ? (
          <Link label="Back" onPress={() => view.back()} />
        ) : (
          view.canDiscard && (
            <View style={styles.alternative}>
              <Text style={styles.detail}>The last save failed.</Text>
              <Link label="Delete without saving…" danger onPress={() => view.reviewLoss()} />
            </View>
          )
        )}
      </View>
    </BottomSheet>
  )
})

function MoveChoices({
  session,
  machines,
  move,
}: {
  session: SessionModel
  machines: readonly MachineFacts[]
  move: (machine: MachineFacts) => void
}) {
  const choices = sandboxMoveChoices(machines, session.agentKind)
  return (
    <>
      <Text style={styles.detail}>Where should {sessionDisplayName(session)} run?</Text>
      {choices.map((choice) => (
        <Link
          key={choice.machine.id}
          label={machineOptionLabel(choice)}
          disabled={!!choice.rejection}
          onPress={() => move(choice.machine)}
        />
      ))}
      {!choices.length && <Text style={styles.detail}>Pair a machine to run this agent.</Text>}
    </>
  )
}

const styles = StyleSheet.create({
  saved: { paddingBottom: space.xs },
  wrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.sm,
    backgroundColor: color.bg,
  },
  target: { minHeight: 44, maxWidth: '100%', justifyContent: 'center' },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: color.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    paddingHorizontal: space.sm,
    paddingVertical: 6,
    borderRadius: radius.card,
  },
  label: { ...sans(500), fontSize: font.tiny, color: color.body, flexShrink: 1 },
  time: { ...mono(400), fontSize: font.tiny, color: color.textDim },
  progress: { maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 32 },
  detail: {
    ...sans(400),
    fontSize: font.tiny,
    color: color.textDim,
    lineHeight: leading(font.tiny),
    flexShrink: 1,
  },
  warning: { color: color.needsYouText, width: '100%', paddingBottom: space.sm },
  danger: { color: color.dangerText },
  summary: {
    ...sans(400),
    fontSize: font.small,
    lineHeight: leading(font.small),
    color: color.body,
  },
  work: {
    backgroundColor: color.surface,
    gap: space.xs,
    padding: space.sm,
    borderRadius: radius.card,
  },
  alternative: {
    paddingTop: space.sm,
    borderTopColor: color.border,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  error: { color: color.danger },
  actions: { maxWidth: '100%', flexDirection: 'row', flexWrap: 'wrap', columnGap: space.lg },
  link: { maxWidth: '100%', minHeight: 44, justifyContent: 'center' },
  action: { ...sans(600), fontSize: font.small, color: color.accentTint },
  disabled: { color: color.textFaint },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.sm,
    paddingHorizontal: space.lg,
  },
  title: { ...sans(600), fontSize: font.body, color: color.text, flexShrink: 1 },
  body: { paddingHorizontal: space.lg, paddingBottom: space.lg, gap: space.sm },
})
