import { flushLogsBeforeUnload, reportCrash } from '@podium/client-core/logging'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button, Platform, Text, View } from 'react-native'
import { ProblemPage } from '../components/ProblemPage'
import { appVersion } from '../lib/logging'
import { navigatePhonePage, phonePageContext } from '../lib/phone-page-lifecycle'
import { recoverStalePhoneChunk } from '../lib/phone-stale-chunks'
import { color } from '../theme/theme'

/** At the root nothing is left to navigate with, so the page itself starts over at home. */
function reloadHome() {
  navigatePhonePage('crash-home', () => window.location.assign('/mobile'))
}

export class PhoneErrorBoundary extends Component<
  {
    children: ReactNode
    /** Leave the broken screen. Around one screen the router does it; at the root a reload does. */
    onHome?: () => void
  },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportCrash(error, {
      source: 'react-error-boundary',
      componentStack: info.componentStack,
      ...phonePageContext(),
    })
    flushLogsBeforeUnload()
    if (Platform.OS === 'web') recoverStalePhoneChunk(error, appVersion())
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    if (Platform.OS === 'web') {
      return (
        <ProblemPage
          title="This screen couldn’t open"
          detail="Something in this screen failed. Your work and your agents are not affected."
          technical={error.message}
          primary={{ label: 'Try again', onPress: () => this.setState({ error: null }) }}
          secondary={{
            label: 'Go to Work',
            onPress: () => {
              if (!this.props.onHome) return reloadHome()
              this.props.onHome()
              // Work itself may be the screen that failed.
              this.setState({ error: null })
            },
          }}
        />
      )
    }
    return (
      <View style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: color.bg }}>
        <Text accessibilityRole="header" style={{ color: color.text }}>
          This screen couldn’t open
        </Text>
        <Button
          title="Try again"
          color={color.accentTint}
          onPress={() => this.setState({ error: null })}
        />
      </View>
    )
  }
}
