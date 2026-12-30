import { useRef, useState } from 'react'
import { ActivityIndicator, Platform, Text, View } from 'react-native'
import { hostedBrowserSignInUrl } from '../client/hosted-browser-sign-in'
import { hostedBuild } from '../client/hosted-build'
import { hostedSignIn } from '../client/hosted-sign-in-runtime'
import { color, font, radius, sans, space, webTarget } from '../theme/theme'
import { PressableScale } from './PressableScale'

/** The website's Geist has no real semibold unless it is named. */
const webLabel = Platform.OS === 'web' ? { ...sans(600), fontSize: font.small } : {}

export function HostedSignInButton({
  server = hostedBuild.hostedOrigins.api,
  signInUrl = hostedBuild.hostedOrigins.signIn,
  workspaceId,
  label = 'Continue with Podium Cloud',
  variant = 'claude',
  onBegin,
}: {
  server?: string
  workspaceId?: string
  signInUrl?: string
  label?: string
  /** `primary` is the screen's main action: the bisque fill every other
   *  primary button uses. `claude` keeps the original terracotta chip. */
  variant?: 'claude' | 'primary' | 'link'
  onBegin?(): void | Promise<void>
}) {
  const inFlight = useRef(false)
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <View style={{ gap: space.sm }}>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ busy, disabled: busy }}
        aria-busy={busy}
        disabled={busy}
        style={
          variant === 'primary'
            ? {
                minHeight: 50,
                flexDirection: 'row',
                gap: space.sm,
                alignItems: 'center',
                justifyContent: 'center',
                paddingHorizontal: space.lg,
                borderRadius: radius.md,
                borderCurve: 'continuous',
                backgroundColor: color.accent,
                opacity: busy ? 0.7 : 1,
              }
            : variant === 'link'
              ? { minHeight: 44, justifyContent: 'center', alignItems: 'center' }
              : { ...webTarget, padding: space.md, borderRadius: 8, backgroundColor: color.claude }
        }
        onPress={() => {
          if (Platform.OS === 'web' && !onBegin) {
            try {
              window.location.assign(hostedBrowserSignInUrl(signInUrl, window.location.href))
            } catch {
              setStatus('Could not start sign-in. Try again.')
            }
            return
          }
          const begin = async () => {
            if (Platform.OS === 'web') {
              if (inFlight.current) return
              inFlight.current = true
              setBusy(true)
              try {
                await onBegin?.()
                window.location.assign(hostedBrowserSignInUrl(signInUrl, window.location.href))
              } catch {
                setStatus('Could not start sign-in. Try again.')
              } finally {
                inFlight.current = false
                setBusy(false)
              }
              return
            }
            if (inFlight.current) return
            inFlight.current = true
            setBusy(true)
            try {
              await onBegin?.()
              await hostedSignIn.begin(server, signInUrl, workspaceId)
              setStatus('Finish signing in in your browser, then return to Podium.')
            } catch {
              setStatus('Could not start sign-in. Try again.')
            } finally {
              inFlight.current = false
              setBusy(false)
            }
          }
          void begin()
        }}
      >
        {variant === 'primary' ? (
          <>
            {busy ? <ActivityIndicator color={color.onAccent} /> : null}
            <Text style={{ color: color.onAccent, ...sans(700), fontSize: font.body }}>
              {label}
            </Text>
          </>
        ) : variant === 'link' ? (
          <Text
            style={{
              color: color.text,
              ...sans(600),
              fontSize: font.small,
              textDecorationLine: 'underline',
            }}
          >
            {label}
          </Text>
        ) : (
          <Text style={{ ...webLabel, color: color.bg }}>{label}</Text>
        )}
      </PressableScale>
      {status ? (
        <Text accessibilityRole="alert" style={{ color: color.textDim }}>
          {status}
        </Text>
      ) : null}
    </View>
  )
}
