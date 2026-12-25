import { useCommands } from '@podium/client-core/react'
import type { IssueViewModel } from '@podium/client-core/replica'
import type { IssueId } from '@podium/model'
import { issueDisplayRef } from '@podium/protocol'
import { observer } from 'mobx-react-lite'
import { useMemo, useRef, useState } from 'react'
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useTrpc } from '../client/hooks'
import { useMyCodingHarness } from '../client/my-preferences'
import type { MobileTrpc } from '../client/trpc'
import { IssueLaunchForm } from '../lib/issue-launch-draft'
import { type LaunchPlan, launchPlanCanSubmit } from '../lib/launch-configuration'
import { color, gutter } from '../theme/theme'
import { FormSheetHeader } from './compose/FormSheetHeader'
import { failureText } from './compose/failure-text'
import { insetRow } from './InsetGroup'
import { LaunchConfigurationFields } from './LaunchConfigurationFields'

const WEB = Platform.OS === 'web'

/**
 * Start an agent on an existing task: the contents of the `launch/[issueId]`
 * form sheet. UIKit presents it over the chat or task page, so what it was
 * opened from stays visible under the sheet's own dimming.
 */
export function ConfiguredIssueLaunchSheet(
  props: Parameters<typeof ConfiguredIssueLaunchSheetBody>[0],
) {
  return <ConfiguredIssueLaunchSheetBody key={props.issue?.id ?? 'closed'} {...props} />
}

const ConfiguredIssueLaunchSheetBody = observer(function ConfiguredIssueLaunchSheetBody({
  issue,
  onStarted,
  onClose,
  topInset = 0,
}: {
  issue: IssueViewModel | null
  onStarted?: () => void
  onClose: () => void
  /** Keep the transparent bar inside the measured, touchable content. The
   * screens patch skips adding a second bar height for extended content. */
  topInset?: number
}) {
  const trpc = useTrpc()
  const { startIssueSession } = useCommands<MobileTrpc>().sessions
  const codingHarness = useMyCodingHarness()
  const harnessRef = useRef(codingHarness)
  harnessRef.current = codingHarness
  const form = useMemo(
    () =>
      issue
        ? new IssueLaunchForm(
            issue,
            (patch) => trpc.issues.update.mutate({ id: issue.id, patch }),
            () => harnessRef.current,
          )
        : null,
    [issue, trpc],
  )
  const [plan, setPlan] = useState<LaunchPlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const start = async () => {
    if (!issue || !form || !launchPlanCanSubmit(plan) || busy) return
    setBusy(true)
    setError(null)
    try {
      form.patch(plan.configuration)
      await form.edits.submit()
      // One more agent, or the first when the task was never started: an
      // effect record, painted on the task at once (POD-6526).
      const { settled } = startIssueSession({ issueId: issue.id as IssueId })
      if (!(await settled)) throw new Error("Couldn't start the task")
      onClose()
      onStarted?.()
    } catch (cause) {
      setError(WEB ? failureText(cause) : cause instanceof Error ? cause.message : String(cause))
      setBusy(false)
    }
  }

  const insets = useSafeAreaInsets()
  const content = (
    <>
      <FormSheetHeader
        title={WEB ? 'Start agent' : 'Start Agent'}
        confirmLabel="Start"
        confirmAccessibilityLabel="Start agent"
        busyLabel="Starting…"
        canConfirm={launchPlanCanSubmit(plan)}
        busy={busy}
        onCancel={onClose}
        onConfirm={() => void start()}
      />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.body, { paddingTop: topInset + 8 }]}
        contentInsetAdjustmentBehavior="never"
        automaticallyAdjustContentInsets={false}
        alwaysBounceVertical={false}
      >
        {issue && form ? (
          <LaunchConfigurationFields
            header={`${issueDisplayRef(issue)} · ${issue.title}`}
            repoPath={issue.repoPath}
            value={form.configuration}
            onChange={(next) => {
              form.patch(next)
            }}
            onPlan={setPlan}
          />
        ) : null}
        {error ? (
          <Text accessibilityLiveRegion="assertive" style={insetRow.footerError}>
            {WEB ? 'Not started. ' : ''}
            {error}
          </Text>
        ) : null}
      </ScrollView>
    </>
  )
  // UIKit hosts the iOS sheet; the web route is a whole page, notch included.
  return WEB ? (
    <View style={[styles.page, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      {content}
    </View>
  ) : (
    content
  )
})

const styles = StyleSheet.create({
  // A direct ScrollView lets screens constrain the viewport to the large
  // detent when Dynamic Type makes the fitted content taller than the screen.
  scroll: { flexGrow: 0, backgroundColor: color.groupedBg },
  body: { paddingHorizontal: WEB ? gutter : 16, paddingBottom: 8 },
  page: { flex: 1, minHeight: 0, backgroundColor: color.groupedBg },
})
