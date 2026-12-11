/** Real phone components over shared models, served with vite.command-status.config.ts. */
import { createRoot } from 'react-dom/client'
import { StyleSheet, Text, View } from 'react-native'
import { CommandStatusStrip, RemoveWorktreeAction } from '../src/components/CommandStatusStrip'
import { color, font, sans, space } from '../src/theme/theme'
import { type CommandScene, commandStates, commandStatusFixture } from './command-status-fixture'

const params = new URLSearchParams(location.search)
const requested = params.get('state')
const state: CommandScene = commandStates.find((item) => item === requested) ?? 'offline'
const target = params.get('target') === 'session' ? 'session' : 'issue'
const fixture = commandStatusFixture(state, target)

function App() {
  return (
    <View style={styles.phone} testID="phone-command-scene">
      <View style={styles.bar}>
        <Text style={styles.back}>‹ Back</Text>
        <Text style={styles.meta}>{target === 'issue' ? 'POD-42' : 'Session'}</Text>
      </View>
      <View style={styles.content}>
        <Text style={styles.title}>
          {target === 'issue' ? 'Search index' : 'Search index agent'}
        </Text>
        <Text style={styles.meta}>
          {target === 'issue' ? 'Closed · Worktree retained' : 'Codex · build-box'}
        </Text>
        <CommandStatusStrip
          about={target === 'issue' ? fixture.issue : fixture.session}
          onCancel={async () => fixture.setState('cancelling')}
          onDismiss={async () => fixture.setState('idle')}
        />
        {target === 'issue' ? (
          <RemoveWorktreeAction
            issue={fixture.issue}
            onRemove={async () => fixture.setState('queued')}
          />
        ) : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  phone: { minHeight: 760, backgroundColor: color.bg },
  bar: {
    height: 100,
    paddingHorizontal: space.lg,
    paddingTop: 40,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  back: { ...sans(400), color: color.accentTint, fontSize: font.body },
  content: { padding: space.lg, gap: space.lg },
  title: { ...sans(600), fontSize: 26, color: color.text },
  meta: { ...sans(400), fontSize: font.small, color: color.textDim },
})

const root = document.getElementById('root')
if (!root) throw new Error('Missing harness root')
createRoot(root).render(<App />)
