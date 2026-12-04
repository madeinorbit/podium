import type { AccountCredentials } from '@podium/client-core/accounts'
import {
  checkWireVersion,
  describeWireSkew,
  type LiveConnectionObservers,
} from '@podium/client-core/live-connection'
import { CLIENT_WIRE_VERSION, wireSchemaDigest } from '@podium/protocol'

export interface MobileVersionNotice {
  readonly message: string
  readonly update: 'app' | 'server'
}

/** Native builds cannot obtain a new bundle by reloading a page. The phone's
 * remedy reports the same handshake evidence and names which peer to update. */
export function mobileVersionObservers(options: {
  credentials: AccountCredentials
  fetchVersion: () => Promise<unknown>
  /** `null` retires the notice; `update` names which peer the person should update. */
  report: (message: string | null, update: MobileVersionNotice['update']) => void
}): Pick<LiveConnectionObservers, 'onWireSkew' | 'onReconnect'> & { dispose(): void } {
  let disposed = false
  let recoveryAttempted = false
  let wireNotice: ReturnType<typeof describeWireSkew> | null = null
  let wireFailure: string | null = null
  let serverBehind: string | null = null
  let latestCheck = 0
  // A refused reconnect re-checks every backoff step (POD-6940): an identical
  // sentence is not news, and repeating it would undo a dismissal.
  let lastReport: string | null = null
  const reportCheck = (message: string | null, update: MobileVersionNotice['update']): void => {
    if (message === lastReport) return
    lastReport = message
    options.report(message, update)
  }
  const unreadable =
    'This app build cannot read what the server is sending, so parts of it may be empty or stuck.'
  const check = async (): Promise<void> => {
    const request = ++latestCheck
    const result = await checkWireVersion(options.fetchVersion)
    if (disposed || request !== latestCheck || !result) return
    if (result.verdict === 'ok') {
      // Missing/malformed version fields are not proof that a known mismatch
      // healed. Require both peers' wire and schema before retiring its report.
      if (
        result.server.wireVersion !== CLIENT_WIRE_VERSION ||
        result.server.wireSchemaDigest !== wireSchemaDigest()
      )
        return
      serverBehind = null
      // Matching peers do not repair rows/frames already dropped by this hub.
      reportCheck(wireNotice?.message ?? null, 'app')
      return
    }
    if (result.verdict === 'client-too-new') {
      serverBehind = `Your server is running an older version of Podium than this app (wire ${result.server.wireVersion} against ${CLIENT_WIRE_VERSION}). Update your server to continue.`
      reportCheck(wireFailure ? `${wireFailure} ${serverBehind}` : serverBehind, 'server')
    } else {
      serverBehind = null
      if (wireNotice?.severe) {
        reportCheck(wireNotice.message, 'app')
        return
      }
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
      if (!wireNotice?.severe || notice.severe) {
        wireNotice = notice
        wireFailure = failure
        lastReport = serverBehind ? `${failure} ${serverBehind}` : notice.message
        options.report(lastReport, serverBehind ? 'server' : 'app')
      }
      if (skew.refusedFrames <= 0 || recoveryAttempted) return
      recoveryAttempted = true
      void check()
    },
    onReconnect: () => {
      if (!disposed) void check()
    },
    dispose: () => {
      disposed = true
      if (lastReport !== null) {
        lastReport = null
        options.report(null, 'app')
      }
    },
  }
}
