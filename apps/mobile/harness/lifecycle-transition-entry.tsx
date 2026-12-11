/**
 * PHONE LIFECYCLE TRANSITION HARNESS (POD-7680). Not shipped, not part of the app.
 *
 * The line above a session's conversation while a resume is on its way: `?scene=waiting` is a
 * resume saved while its machine is offline (it waits, with no time-out note), `?scene=timeout`
 * the note a resume with its machine online still gets after 90 s. Phone width, the app's own
 * ground, laid out by react-native-web.
 */
import { asSessionId } from '@podium/model'
import { createRoot } from 'react-dom/client'
import { StyleSheet, Text, View } from 'react-native'
import { MobileLifecycleTransition } from '../src/components/MobileLifecycleTransition'
import { color, font, sans, space } from '../src/theme/theme'

const scene = new URLSearchParams(window.location.search).get('scene') ?? 'waiting'
const noop = () => {}

function Harness() {
  return (
    <View style={styles.phone}>
      <Text style={styles.title}>Fix the login redirect</Text>
      <MobileLifecycleTransition
        sessionId={asSessionId('00000000-0000-4000-8000-000000000001')}
        transition={
          scene === 'timeout'
            ? { kind: 'resume-timeout', retryable: true }
            : { kind: 'waiting-for-machine', machine: 'build-box' }
        }
        onEndAnyway={noop}
        onResume={noop}
        onHibernate={noop}
      />
      <Text style={styles.body}>
        The session is parked. Its conversation comes back where it stopped once it runs again.
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  phone: { width: 390, paddingTop: space.lg, backgroundColor: color.bg, minHeight: 240 },
  title: {
    ...sans(600),
    color: color.text,
    fontSize: font.title,
    paddingHorizontal: space.md,
    paddingBottom: space.md,
  },
  body: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.body,
    padding: space.md,
  },
})

createRoot(document.getElementById('root') as HTMLElement).render(<Harness />)
