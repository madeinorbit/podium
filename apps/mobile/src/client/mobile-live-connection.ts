import type { AccountCredentials } from '@podium/client-core/accounts'
import {
  checkWireVersion,
  describeWireSkew,
  type LiveConnectionObservers,
} from '@podium/client-core/live-connection'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'

export interface MobileVersionNotice {
  readonly message: string
  readonly update: 'app' | 'server'
}

/** Native builds cannot obtain a new bundle by reloading a page. The phone's
 * remedy reports the same handshake evidence and names which peer to update. */
export function mobileVersionObservers(options: {
  credentials: AccountCredentials
  fetchVersion: () => Promise<unknown>
  report: (message: string, update: MobileVersionNotice['update']) => void
}): Pick<LiveConnectionObservers, 'onWireSkew' | 'onReconnect'> & { dispose(): void } {
  let disposed = false
  let recoveryAttempted = false
  let severe = false
  let serverBehind: string | null = null
  // A refused reconnect re-checks every backoff step (POD-6940): an identical
  // sentence is not news, and repeating it would undo a dismissal.
  let lastCheckReport: string | null = null
  const reportCheck = (message: string, update: MobileVersionNotice['update']): void => {
    if (message === lastCheckReport) return
    lastCheckReport = message
    options.report(message, update)
  }
  const unreadable =
    'This app build cannot read what the server is sending, so parts of it may be empty or stuck.'
  const check = async (): Promise<void> => {
    const result = await checkWireVersion(options.fetchVersion)
    if (disposed || !result) return
    if (result.verdict === 'ok') {
      serverBehind = null
      lastCheckReport = null
      return
    }
    if (result.verdict === 'client-too-new') {
      serverBehind = `Your server is running an older version of Podium than this app (wire ${result.server.wireVersion} against ${CLIENT_WIRE_VERSION}). Update your server to continue.`
      reportCheck(severe ? `${unreadable} ${serverBehind}` : serverBehind, 'server')
    } else {
      serverBehind = null
      if (severe) return
      reportCheck(
        options.credentials.delivery === 'browser'
          ? 'This app and server are running different builds. Reload to pick up the build the server is serving.'
          : 'This app and server are running different builds. Update Podium on this device to continue.',
        'app',
      )
    }
  }
  return {
    onWireSkew: (skew) => {
      if (disposed) return
      const notice = describeWireSkew(skew, options.credentials.delivery)
      const failure = notice.severe
        ? unreadable
        : `${skew.quarantined} item${skew.quarantined === 1 ? '' : 's'} from the server could not be read by this app build and are missing from these views.`
      if (!severe || notice.severe) {
        options.report(
          serverBehind ? `${failure} ${serverBehind}` : notice.message,
          serverBehind ? 'server' : 'app',
        )
        lastCheckReport = null
      }
      severe ||= notice.severe
      if (skew.refusedFrames <= 0 || recoveryAttempted) return
      recoveryAttempted = true
      void check()
    },
    onReconnect: () => {
      if (!disposed) void check()
    },
    dispose: () => {
      disposed = true
    },
  }
}
