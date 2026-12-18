// The phone's question card while the driver has not reported its menu yet
// (POD-9065): ?scene=waiting (the reported menu is still missing; past the
// wait it offers the terminal) or ?scene=ready (the menu is reported).
import type { TranscriptItem } from '@podium/model'
import { createRoot } from 'react-dom/client'
import { StyleSheet, View } from 'react-native'
import { AskQuestionCard } from '../src/components/AskQuestionCard'
import { OpenTerminalContext } from '../src/components/open-terminal'
import { color } from '../src/theme/theme'

const scene = new URLSearchParams(window.location.search).get('scene') ?? 'waiting'

const item = {
  id: 'pending-ask-from-state',
  role: 'tool',
  text: '',
  toolName: 'AskUserQuestion',
  toolInputJson: JSON.stringify({
    questions: [
      {
        question: 'Which color should the probe pick?',
        header: 'Color',
        multiSelect: false,
        options: [
          { label: 'Red', description: 'Pick red' },
          { label: 'Green', description: 'Pick green' },
          { label: 'Blue', description: 'Pick blue' },
        ],
      },
    ],
  }),
} as TranscriptItem

function App() {
  return (
    <View style={styles.phone}>
      <View testID="ask-live" style={styles.band}>
        <OpenTerminalContext.Provider value={() => {}}>
          <AskQuestionCard
            item={item}
            live
            presentation="band"
            onAnswer={async () => {}}
            {...(scene === 'ready' ? { interactionId: 'ask:menu' } : { awaitingMenu: true })}
          />
        </OpenTerminalContext.Provider>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  phone: { width: 402, height: 560, backgroundColor: color.bg, overflow: 'hidden' },
  band: { position: 'absolute', left: 0, right: 0, bottom: 24 },
})

const root = document.getElementById('root')
if (root) createRoot(root).render(<App />)
