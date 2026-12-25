import {
  type AuthCapabilities,
  accountPageUrl,
  type SignInPrompt,
} from '@podium/client-core/accounts'
import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import { useEffect, useRef, useState } from 'react'
import { Linking, Platform, StyleSheet, Text, TextInput, View } from 'react-native'
import { login, logout } from '../client/auth'
import { useServerProfile } from '../client/server-profile-context'
import { AsciiWordmark } from '../components/AsciiWordmark'
import { HostedSignInButton } from '../components/HostedSignInButton'
import { KeyboardAvoidingRoot } from '../components/KeyboardAvoidingRoot'
import { PressableScale } from '../components/PressableScale'
import { WorkingMark } from '../components/WorkingMark'
import { color, font, mono, monoLabel, webTarget } from '../theme/theme'

/**
 * The web login screen (LoginGate spec 2b) ported 1:1 [POD-131]: ASCII
 * static wordmark, mono host label, fused input bar with the
 * terracotta submit square, and the mono status line underneath. The screen
 * keeps the product's ASCII identity while structural colors follow the active
 * iOS appearance before authentication just as they do after it.
 */
const C = {
  bg: color.bg,
  bar: color.surface,
  border: color.borderStrong,
  accent: color.claude,
  accentText: '#2b1208',
  success: color.successText,
  successFill: color.success,
  error: color.danger,
  errorText: color.dangerText,
  waiting: color.needsYouText,
  // Blue is what moves; the website drops the one green in the app.
  verifying: Platform.OS === 'web' ? color.workingText : '#34d399',
  text: color.text,
  textDim: color.textDim,
  textFaint: color.textFaint,
  placeholder: color.textMicro,
} as const

type LoginState = 'empty' | 'typing' | 'busy' | 'error' | 'ok'

function originHost(httpOrigin: string): string {
  try {
    return new URL(httpOrigin).host
  } catch {
    return httpOrigin
  }
}

export function LoginScreen({
  httpOrigin,
  capabilities,
  prompt,
  repairNeeded = false,
  notice,
  onAuthed,
  onChangeServer,
}: {
  httpOrigin: string
  capabilities: AuthCapabilities
  prompt: SignInPrompt
  repairNeeded?: boolean
  /** Why the server ended this phone's previous sign-in (POD-6910). */
  notice?: string | undefined
  onAuthed: (bearer: string | null) => void | Promise<void>
  onChangeServer?: (() => void) | undefined
}) {
  const { hosted, setupRoutes } = useServerCapabilities()
  const { profile } = useServerProfile()
  const [email, setEmail] = useState('')
  const passwordInput = useRef<TextInput>(null)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [savingCredential, setSavingCredential] = useState(false)
  const [ok, setOk] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submitInFlight = useRef(false)
  const active = useRef(true)

  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])

  const submit = async () => {
    if (!password || submitInFlight.current || ok || !capabilities.passwordSignIn) return
    submitInFlight.current = true
    setBusy(true)
    setError(null)
    try {
      const result = await login(
        httpOrigin,
        password,
        {
          id: profile.id,
          name: profile.name,
        },
        email,
        profile.workspaceId,
      ).catch(() => ({
        ok: false as const,
        error: "couldn't reach the server — try again",
      }))
      // Leaving sign-in must not install a late response over the selected
      // server's credential. Only revoke the new token from this attempt.
      if (!active.current) {
        if (result.ok && result.bearer) {
          await logout(httpOrigin, result.bearer, profile.workspaceId).catch(() => {})
        }
        return
      }
      if (!result.ok) {
        setError(result.error.startsWith('✗') ? result.error : `✗ ${result.error}`)
        return
      }
      try {
        setSavingCredential(true)
        await onAuthed(result.bearer)
        setOk(true)
      } catch (cause) {
        const revoked = result.bearer
          ? await logout(httpOrigin, result.bearer, profile.workspaceId)
              .then(() => true)
              .catch(() => false)
          : true
        const detail = cause instanceof Error ? cause.message : String(cause)
        setError(
          revoked
            ? `✗ Could not save this session: ${detail}`
            : `✗ Session storage and remote revocation failed. Revoke this phone from Settings → Account: ${detail}`,
        )
      }
    } finally {
      setSavingCredential(false)
      setBusy(false)
      submitInFlight.current = false
    }
  }

  const state: LoginState = ok
    ? 'ok'
    : busy
      ? 'busy'
      : error
        ? 'error'
        : password
          ? 'typing'
          : 'empty'
  const statColor =
    state === 'ok'
      ? C.success
      : state === 'error'
        ? C.errorText
        : state === 'busy'
          ? C.verifying
          : state === 'typing'
            ? C.textDim
            : C.waiting
  const statText =
    state === 'ok'
      ? '✓ signed in — welcome back'
      : state === 'error'
        ? (error ?? '')
        : state === 'busy'
          ? 'verifying…'
          : state === 'typing'
            ? 'press ⏎ to sign in'
            : prompt === 'password'
              ? 'waiting on you — enter your password'
              : 'waiting on you — enter your email and password'
  const btnGlyph = state === 'ok' ? '✓' : '→'

  return (
    <KeyboardAvoidingRoot
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      automaticOffset
    >
      <AsciiWordmark color={ok ? C.success : C.text} fontSize={3.9} />
      <Text style={styles.host}>
        {`Sign in to ${hosted ? 'Podium Cloud' : originHost(httpOrigin)}`.toUpperCase()}
      </Text>
      {notice && !ok && (
        <Text accessibilityRole="alert" style={[styles.status, { color: C.textDim }]}>
          {notice}
        </Text>
      )}
      {repairNeeded && (
        <Text accessibilityRole="alert" style={[styles.status, { color: C.textDim }]}>
          {hosted
            ? 'Pair this phone again.'
            : 'This phone needs to pair again after the server upgrade.'}{' '}
          On a signed-in computer, open Settings → Account to create a new pairing code.
        </Text>
      )}
      {capabilities.passwordSignIn && (
        <>
          {prompt === 'email-password' && (
            <View style={[styles.form, error ? styles.formError : null]}>
              <TextInput
                accessibilityLabel="Email"
                style={styles.input}
                value={email}
                onChangeText={(value) => {
                  setEmail(value)
                  if (error) setError(null)
                }}
                placeholder="Email"
                placeholderTextColor={C.placeholder}
                keyboardType="email-address"
                autoComplete="email"
                textContentType="username"
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="next"
                onSubmitEditing={() => passwordInput.current?.focus()}
              />
            </View>
          )}
          <View style={[styles.form, error ? styles.formError : null]}>
            <TextInput
              ref={passwordInput}
              accessibilityLabel="Password"
              style={styles.input}
              value={password}
              onChangeText={(v) => {
                setPassword(v)
                if (error) setError(null)
              }}
              placeholder="Password"
              placeholderTextColor={C.placeholder}
              secureTextEntry
              {...(Platform.OS === 'web' ? { autoComplete: 'current-password' as const } : {})}
              autoCapitalize="none"
              autoCorrect={false}
              onSubmitEditing={() => void submit()}
            />
            <PressableScale
              accessibilityRole="button"
              accessibilityLabel="Log in"
              disabled={(!password && !ok) || busy}
              onPress={() => void submit()}
              style={[
                styles.submit,
                ok ? { backgroundColor: C.successFill } : null,
                { opacity: (password && !busy) || ok ? 1 : 0.45 },
              ]}
            >
              {state === 'busy' ? (
                <WorkingMark size={16} tint={C.accentText} label={null} />
              ) : (
                <Text style={styles.submitGlyph}>{btnGlyph}</Text>
              )}
            </PressableScale>
          </View>
          <View style={styles.statusRow} accessibilityRole={error ? 'alert' : undefined}>
            {state !== 'busy' ? (
              <View style={[styles.dot, { backgroundColor: statColor }]} />
            ) : null}
            <Text style={[styles.status, { color: statColor }]}>{statText}</Text>
          </View>
        </>
      )}
      {!ok && capabilities.passwordReset === 'admin-link' && (
        <Text style={styles.status}>
          {prompt === 'password' && setupRoutes
            ? 'Forgot it? Run podium setup on the machine that runs Podium.'
            : 'Forgot your password? Ask an admin for a reset link.'}
        </Text>
      )}
      {!ok && capabilities.accountUrl && (
        <>
          {prompt === 'email-password' &&
            capabilities.providers.map((provider) => (
              <HostedSignInButton
                key={provider}
                server={httpOrigin}
                signInUrl={accountPageUrl(capabilities, 'sign-in')}
                workspaceId={profile.workspaceId}
                label={`Continue with ${provider === 'google' ? 'Google' : 'GitHub'}`}
              />
            ))}
          {capabilities.passwordReset === 'mail' && (
            <Text
              accessibilityRole="link"
              style={[styles.status, styles.link]}
              onPress={() => {
                const url = accountPageUrl(capabilities, 'forgot-password')
                if (url) void Linking.openURL(url)
              }}
            >
              Forgot password?
            </Text>
          )}
          {capabilities.selfSignUp && (
            <Text
              accessibilityRole="link"
              style={[styles.status, styles.link]}
              onPress={() => {
                const url = accountPageUrl(capabilities, 'sign-up')
                if (url) void Linking.openURL(url)
              }}
            >
              Create account
            </Text>
          )}
        </>
      )}
      {!ok && onChangeServer ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={hosted ? 'Change connection' : 'Change server'}
          disabled={savingCredential}
          onPress={() => {
            active.current = false
            onChangeServer()
          }}
          style={styles.changeServer}
        >
          <Text style={styles.changeServerText}>
            {hosted ? 'Change connection' : 'Change server'}
          </Text>
        </PressableScale>
      ) : null}
    </KeyboardAvoidingRoot>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: C.bg,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 20,
    padding: 24,
  },
  host: {
    ...monoLabel(),
    letterSpacing: 1.4,
    color: C.textFaint,
  },
  form: {
    width: '100%',
    maxWidth: 520,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 13,
    backgroundColor: C.bar,
    paddingVertical: 6,
    paddingRight: 6,
    paddingLeft: 18,
  },
  formError: {
    borderColor: C.error,
  },
  input: {
    flex: 1,
    minWidth: 0,
    ...mono(400),
    fontSize: font.body,
    letterSpacing: 1,
    color: C.text,
    paddingVertical: 8,
  },
  submit: {
    width: 42,
    height: 42,
    borderRadius: 9,
    backgroundColor: C.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  submitGlyph: {
    ...mono(600),
    color: C.accentText,
    fontSize: 16,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    minHeight: 20,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 99,
  },
  status: {
    ...mono(400),
    color: C.textDim,
    fontSize: font.tiny,
  },
  link: Platform.OS === 'web' ? { ...webTarget, lineHeight: 44, color: color.accentTint } : {},
  changeServer: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  changeServerText: {
    ...mono(500),
    color: C.text,
    fontSize: font.small,
  },
})
