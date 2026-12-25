import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import { type ReplicaFailure, replicaBootCopy } from '@podium/client-core/replica-assembly'
import { httpsRequiredRefusal } from '@podium/protocol'
import { Linking, Platform, StyleSheet, Text, View } from 'react-native'
import type { MobileVersionNotice } from '../client/mobile-live-connection'
import { refreshToServedBuild } from '../lib/served-build'
import { color, font, mono, monoLabel, radius, sans, space, webTarget } from '../theme/theme'
import { PressableScale } from './PressableScale'

/**
 * WHAT THE APP SHOWS WHEN IT CANNOT START (POD-712).
 *
 * Before this screen existed, every way the mobile boot could fail rendered the
 * SAME thing as the boot still running: `LiveProvider` returned `null`, so the
 * one `LaunchBoundary` above it kept `BootSplash` mounted and the app sat on the
 * wordmark forever. A thrown auth status, a storage engine that never opens, a
 * rejected replica migration — all of them were indistinguishable from a slow
 * network, and none of them reached `shell.error`, because that is only rendered
 * by the shell's banner, which sits under a store a failed boot never opens.
 *
 * The distinction this screen draws is between a boot that FAILED and one that
 * is merely SLOW, because the honest message differs:
 *
 *  - `kind: 'failed'` — the boot threw. It is over; retrying is the only move.
 *  - `kind: 'stalled'` — the watchdog fired but the boot is still running and may
 *    still succeed on its own. Saying "failed" here would be a lie on a slow
 *    phone, so it says what is true (this is taking longer than it should) and
 *    offers the same retry without claiming the first attempt is dead.
 *  - `kind: 'version-mismatch'` — the handshake named which peer needs updating.
 *    Show its notice before the workspace can open, with the platform's remedy.
 */
export function BootTroubleScreen(
  props:
    | {
        kind: 'failed' | 'stalled'
        detail: string | null
        cause?: ReplicaFailure | undefined
        onRetry: () => void
      }
    | { kind: 'version-mismatch'; notice: MobileVersionNotice; onRetry: () => void },
) {
  const { hosted } = useServerCapabilities()
  if (props.kind === 'version-mismatch') {
    const cloudMismatch = hosted && props.notice.update === 'server'
    const reload = props.notice.update === 'app' && Platform.OS === 'web'
    return (
      <View style={styles.root}>
        <Text style={styles.label}>{cloudMismatch ? 'PODIUM CLOUD' : 'UPDATE REQUIRED'}</Text>
        <Text style={styles.headline}>
          {cloudMismatch
            ? 'Workspace temporarily unavailable'
            : props.notice.update === 'server'
              ? 'Your server is behind this app. Update your server to continue.'
              : 'This app needs an update to continue.'}
        </Text>
        <Text style={styles.body}>
          {cloudMismatch
            ? 'Please try connecting to Podium Cloud again later.'
            : props.notice.message}
        </Text>
        <PressableScale
          onPress={reload ? refreshToServedBuild : props.onRetry}
          style={styles.button}
          accessibilityRole="button"
        >
          <Text style={styles.buttonText}>{reload ? 'Reload' : 'Retry'}</Text>
        </PressableScale>
      </View>
    )
  }
  const { kind, detail, cause, onRetry } = props
  const copy = replicaBootCopy(
    kind === 'stalled' ? { kind: 'boot-stalled' } : (cause ?? { kind: 'unknown' }),
  )
  const guidance =
    cause?.kind === 'auth-insecure' ? (cause.guidance ?? httpsRequiredRefusal()) : undefined
  return (
    <View style={styles.root}>
      <Text style={styles.label}>{copy.label}</Text>
      <Text style={styles.headline}>{copy.headline}</Text>
      <Text style={styles.body}>{copy.body}</Text>
      {guidance ? (
        <>
          {guidance.httpsUrl && (
            <Text style={styles.body} selectable>
              {guidance.httpsUrl}
            </Text>
          )}
          <PressableScale
            onPress={() => {
              void Linking.openURL(guidance.docsUrl)
            }}
            style={styles.button}
            accessibilityRole="link"
          >
            <Text style={styles.buttonText}>HTTPS setup instructions</Text>
          </PressableScale>
        </>
      ) : null}
      {detail && !guidance ? (
        <Text style={styles.detail} numberOfLines={4}>
          {detail}
        </Text>
      ) : null}
      <PressableScale onPress={onRetry} style={styles.button} accessibilityRole="button">
        <Text style={styles.buttonText}>Retry</Text>
      </PressableScale>
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: color.bg,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space.lg,
    gap: space.sm,
  },
  label: {
    ...monoLabel(),
    letterSpacing: 2,
    color: color.label,
  },
  headline: {
    ...sans(600),
    fontSize: font.body,
    color: color.text,
    textAlign: 'center',
  },
  body: {
    ...sans(400),
    fontSize: font.small,
    color: color.textDim,
    textAlign: 'center',
  },
  detail: {
    ...mono(400),
    fontSize: font.micro,
    color: color.textFaint,
    textAlign: 'center',
  },
  button: {
    ...webTarget,
    marginTop: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.elevated,
  },
  buttonText: {
    ...sans(600),
    fontSize: font.small,
    color: color.text,
  },
})
