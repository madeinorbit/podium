import { flushLogsBeforeUnload, reportCrash } from '@podium/client-core/logging'
import { ErrorBoundary as RouterErrorScreen } from 'expo-router'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { phonePageContext } from '../lib/phone-page-lifecycle'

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
  }

  render() {
    if (this.state.error)
      return (
        <RouterErrorScreen
          error={this.state.error}
          retry={async () => this.setState({ error: null })}
        />
      )
    return this.props.children
  }
}
