import { flushLogsBeforeUnload, reportCrash } from '@podium/client-core/logging'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button, Text, View } from 'react-native'
import { appVersion } from '../lib/logging'
import { phonePageContext } from '../lib/phone-page-lifecycle'
import { recoverStalePhoneChunk } from '../lib/phone-stale-chunks'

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
    recoverStalePhoneChunk(error, appVersion())
  }

  render() {
    if (this.state.error)
      return (
        <View style={{ flex: 1, justifyContent: 'center', padding: 24 }}>
          <Text accessibilityRole="header">This screen couldn’t open</Text>
          <Button title="Try again" onPress={() => this.setState({ error: null })} />
        </View>
      )
    return this.props.children
  }
}
