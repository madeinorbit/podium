import type { IssueViewModel } from '@podium/client-core/replica'
import type { SessionId } from '@podium/model'
import { issueDisplayRef } from '@podium/protocol'
import { useFocusEffect } from 'expo-router'
import { type ReactNode, useCallback, useState } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { issueObserver } from '../client/issue-observer'
import { Icon } from '../components/Icon'
import { ExternalLink, MoreVertical } from '../components/icons'
import { useSandboxMenu } from '../components/SandboxControls'
import { HeaderButton, Screen, type ScreenMenuItem } from '../components/Screen'
import { useRootScreenRouter } from '../navigation/use-root-screen-router'
import { TerminalControlAction, terminalControlMenuItem } from '../terminal/TerminalControlAction'
import { TerminalPane } from '../terminal/TerminalPane'
import { type TerminalControlState, terminalControlCopy } from '../terminal/terminal-control'
import { appearancePalette, color } from '../theme/theme'

/** One full-screen terminal under a navigation bar: an agent's native CLI, or
 *  the shell in its folder. */
export const ConsoleScreen = issueObserver(function ConsoleScreen({
  title,
  detail,
  issue,
  sessionId,
  onBack,
  children,
}: {
  title: string
  /** What runs here; the terminal's control state follows it in the subtitle. */
  detail: string | undefined
  issue: IssueViewModel | undefined
  /** The terminal to show. Without one the screen shows `children`. */
  sessionId: SessionId | undefined
  onBack: () => void
  children?: ReactNode
}) {
  const router = useRootScreenRouter()
  const insets = useSafeAreaInsets()
  const [active, setActive] = useState(true)
  useFocusEffect(
    useCallback(() => {
      setActive(true)
      return () => setActive(false)
    }, []),
  )

  // Published by the pane, which owns the mount. The header owns the ACTION —
  // a phone action belongs on the 44pt bar, not floating over the grid.
  const [published, setControl] = useState<TerminalControlState | null>(null)
  const control = sessionId && published?.ready ? published : null
  const controlCopy = control ? terminalControlCopy(control) : null
  const openIssue = () => {
    if (issue) router.push(`/issue/${encodeURIComponent(issue.id)}`)
  }
  const sandbox = useSandboxMenu({ sessionId })
  const menuItems: ScreenMenuItem[] = [
    ...(sandbox.item ? [sandbox.item] : []),
    ...(issue
      ? [{ label: `Open task ${issueDisplayRef(issue)}`, icon: ExternalLink, onPress: openIssue }]
      : []),
    ...(control ? [terminalControlMenuItem(control)] : []),
  ]

  return (
    <Screen
      title={title}
      subtitle={controlCopy && detail ? `${detail} · ${controlCopy.status}` : detail}
      onBack={onBack}
      backButtonDisplayMode="default"
      // UIKit owns the title, subtitle, back label and pull-down menu. There
      // is no context strip below the bar. Screen pays its measured inset
      // once, since the terminal's fixed webview cannot scroll under it.
      actions={
        Platform.OS === 'ios' && menuItems.length
          ? [{ label: 'Console actions', icon: MoreVertical, items: menuItems }]
          : undefined
      }
      right={
        Platform.OS !== 'ios' ? (
          <>
            {issue ? (
              <HeaderButton label={`Open task ${issueDisplayRef(issue)}`} onPress={openIssue}>
                <Icon as={ExternalLink} size={17} color={color.textDim} />
              </HeaderButton>
            ) : null}
            {control ? <TerminalControlAction control={control} /> : null}
          </>
        ) : undefined
      }
    >
      {sessionId ? (
        <View testID="console-ground" style={[styles.pane, { paddingBottom: insets.bottom }]}>
          {sandbox.panel && (
            <View style={{ paddingHorizontal: 20, backgroundColor: color.bg }}>
              {sandbox.panel}
            </View>
          )}
          <TerminalPane
            key={sessionId}
            sessionId={sessionId}
            active={active}
            onOpenIssue={(issueId) => router.push(`/issue/${encodeURIComponent(issueId)}`)}
            onControlState={setControl}
          />
        </View>
      ) : (
        children
      )}
    </Screen>
  )
})

const styles = StyleSheet.create({
  pane: {
    flex: 1,
    // The terminal DOM page stays dark in either system appearance. Its
    // container owns the home-indicator inset so it cannot expose white paper.
    backgroundColor: appearancePalette.dark.bg,
  },
})
