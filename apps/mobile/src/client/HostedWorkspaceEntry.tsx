import type { ServerConfig } from '@podium/client-core/transport'
import { useEffect, useState } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import { AsciiWordmark } from '../components/AsciiWordmark'
import { HostedSignInButton } from '../components/HostedSignInButton'
import { PressableScale } from '../components/PressableScale'
import { color, font, monoLabel, radius, sans, space } from '../theme/theme'
import { hostedBrowserSignInUrl, mobileInvitationTarget } from './hosted-browser-sign-in'
import { LaunchReadyView } from './launch-ready'

export type Workspace = {
  id: string
  slug: string
  status?: string
  state?: { level?: string } | null
}
type Entry =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'login'; signInUrl: string }
  | { kind: 'workspaces'; signInUrl: string; rows: Workspace[] }

function isWorkspace(value: unknown): value is Workspace {
  if (!value || typeof value !== 'object') return false
  const row = value as Workspace
  return (
    typeof row.id === 'string' &&
    /^ws_[\w-]{1,253}$/.test(row.id) &&
    typeof row.slug === 'string' &&
    row.slug.length > 0
  )
}

export function availableWorkspaces(result: unknown): Workspace[] {
  if (!Array.isArray(result) || !result.every(isWorkspace))
    throw new Error('Invalid workspace list')
  return result.filter((row) => row.status !== 'deleted' && row.state?.level !== 'deleting')
}

export function WorkspaceChoices({
  rows,
  onChoose,
}: {
  rows: Workspace[]
  onChoose(id: string): void
}) {
  return (
    <>
      {rows.map((row) => (
        <PressableScale
          key={row.id}
          accessibilityRole="button"
          style={styles.button}
          accessibilityState={{ disabled: row.status === 'pending' }}
          disabled={row.status === 'pending'}
          onPress={() => onChoose(row.id)}
        >
          <Text style={styles.buttonText}>
            {row.slug}
            {row.status === 'pending' ? ' · Awaiting provisioning' : ''}
          </Text>
        </PressableScale>
      ))}
      {rows.length === 0 && <Text style={styles.body}>No workspaces yet.</Text>}
    </>
  )
}

/** Keep Expo's /mobile base and the requested screen; never route it under /w/. */
export function mobileWorkspaceUrl(current: string, workspaceId: string): string {
  const url = new URL(current)
  url.searchParams.delete('workspace')
  url.searchParams.set('workspaceId', workspaceId)
  return url.href
}

/** Hosted discovery precedes workspace auth, replica boot and Expo redirects. */
export function HostedWorkspaceEntry({ config }: { config: ServerConfig }) {
  const [entry, setEntry] = useState<Entry>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt retries failed account discovery.
  useEffect(() => {
    // Invitations belong to the existing shared screen. Keep their secret in
    // the fragment rather than embedding it in an account sign-in return query.
    const invitation = mobileInvitationTarget(window.location.href)
    if (invitation) {
      window.location.replace(invitation)
      return
    }
    const controller = new AbortController()
    const deadline = setTimeout(() => {
      controller.abort()
      setEntry({ kind: 'error' })
    }, 10_000)
    const request = (path: string, credentials: RequestCredentials) =>
      fetch(config.httpOrigin + path, {
        credentials,
        cache: 'no-store',
        signal: controller.signal,
      })
    setEntry({ kind: 'loading' })
    void (async () => {
      const options = await request('/platform/sign-in-options', 'omit')
      if (!options.ok) throw new Error('Sign-in options unavailable')
      const body = await options.json()
      const accountUrl = body?.capabilities?.accountUrl
      if (typeof accountUrl !== 'string') throw new Error('Account page unavailable')
      const signInUrl = new URL(`${accountUrl.replace(/\/$/, '')}/sign-in`).href
      // Apply the same account-page validation as the existing browser sign-in button.
      hostedBrowserSignInUrl(signInUrl, window.location.href)
      const directory = await request('/platform/workspaces', 'include')
      if (controller.signal.aborted) return
      if (directory.status === 401) {
        setEntry({ kind: 'login', signInUrl })
        return
      }
      if (!directory.ok) throw new Error('Workspace list unavailable')
      const rows = availableWorkspaces(await directory.json())
      if (controller.signal.aborted) return
      const selected = rows.find((row) => row.slug === config.workspaceSlug)
      if (selected && selected.status !== 'pending') {
        window.location.replace(mobileWorkspaceUrl(window.location.href, selected.id))
        return
      }
      setEntry({ kind: 'workspaces', signInUrl, rows })
    })()
      .catch(() => {
        if (!controller.signal.aborted) setEntry({ kind: 'error' })
      })
      .finally(() => clearTimeout(deadline))
    return () => {
      clearTimeout(deadline)
      controller.abort()
    }
  }, [config.httpOrigin, config.workspaceSlug, attempt])

  if (entry.kind === 'loading') return null
  return (
    <LaunchReadyView screen="sign-in">
      <ScrollView style={styles.root} contentContainerStyle={styles.content}>
        <View style={styles.card}>
          <AsciiWordmark color={color.text} fontSize={3.4} />
          <Text style={styles.label}>PODIUM CLOUD</Text>
          <Text accessibilityRole="header" style={styles.heading}>
            {entry.kind === 'workspaces' ? 'Your workspaces' : 'Welcome to Podium'}
          </Text>
          {entry.kind === 'error' ? (
            <>
              <Text accessibilityRole="alert" style={styles.body}>
                Could not load your account. Please try again.
              </Text>
              <PressableScale
                accessibilityRole="button"
                style={styles.button}
                onPress={() => setAttempt((value) => value + 1)}
              >
                <Text style={styles.buttonText}>Retry</Text>
              </PressableScale>
            </>
          ) : entry.kind === 'login' ? (
            <>
              <Text style={styles.body}>Sign in to choose a workspace and follow your agents.</Text>
              <HostedSignInButton signInUrl={entry.signInUrl} variant="primary" />
            </>
          ) : (
            <>
              <Text style={styles.body}>
                {config.workspaceSlug
                  ? 'Choose an available workspace for this account.'
                  : 'Choose a workspace to open on this phone.'}
              </Text>
              <WorkspaceChoices
                rows={entry.rows}
                onChoose={(id) =>
                  window.location.assign(mobileWorkspaceUrl(window.location.href, id))
                }
              />
              <PressableScale
                accessibilityRole="link"
                onPress={() => {
                  const url = new URL(entry.signInUrl)
                  url.pathname = '/account/workspaces'
                  window.location.assign(url.href)
                }}
              >
                <Text style={styles.body}>Manage workspaces</Text>
              </PressableScale>
              <HostedSignInButton
                signInUrl={entry.signInUrl}
                switchAccount
                label="Use another account"
              />
            </>
          )}
        </View>
      </ScrollView>
    </LaunchReadyView>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: color.bg },
  content: { flexGrow: 1, justifyContent: 'center', padding: space.lg },
  card: { width: '100%', maxWidth: 440, alignSelf: 'center', gap: space.lg },
  label: { ...monoLabel(), letterSpacing: 2, color: color.label },
  heading: { ...sans(600), fontSize: font.title, color: color.text },
  body: { ...sans(400), fontSize: font.body, lineHeight: 25, color: color.textDim },
  button: {
    padding: space.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.elevated,
  },
  buttonText: { ...sans(600), fontSize: font.body, color: color.text },
})
