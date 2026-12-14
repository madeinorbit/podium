import { flushLogsBeforeUnload, reportCrash } from '@podium/client-core/logging'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button, Platform, Text, View } from 'react-native'
import { appVersion } from '../lib/logging'
import { phonePageContext } from '../lib/phone-page-lifecycle'
import { recoverStalePhoneChunk } from '../lib/phone-stale-chunks'
import { color } from '../theme/theme'

export class PhoneErrorBoundary extends Component<
  { children: ReactNode },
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
    if (this.state.error)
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
    return this.props.children
  }
}
