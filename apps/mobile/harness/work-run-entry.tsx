// Frozen layout replay. Browser rendering is not native performance evidence.
import { TranscriptGraph } from '@podium/client-core/conversation'
import { observer } from 'mobx-react-lite'
import { createRoot } from 'react-dom/client'
import { Text, View } from 'react-native'
import { TranscriptList } from '../src/components/TranscriptList'
import { workRunReplay } from '../src/components/transcript-work-run.test.fixture'
import {
  MobileConversationPresentation,
  MobileTranscriptSearch,
} from '../src/lib/conversation-presentation'
import { shapeMobileChatRow } from '../src/lib/transcript-feed'
import { color } from '../src/theme/theme'

const scale = new URLSearchParams(location.search).get('scale') === '4' ? 4 : 1
const items = workRunReplay(scale)
const graph = new TranscriptGraph(items)
const presentation = new MobileConversationPresentation(
  graph,
  shapeMobileChatRow,
  (id) => graph.blockPosition(id) ?? -1,
)
const find = new MobileTranscriptSearch(presentation)
const App = observer(() => (
  <View style={{ width: 402, height: 874, backgroundColor: color.bg, overflow: 'hidden' }}>
    <View style={{ padding: 18, gap: 8 }}>
      <Text style={{ color: color.text, fontSize: 18 }}>Transcript work run</Text>
      <Text style={{ color: color.textMicro, fontSize: 12 }}>
        {40 * scale} mixed children · frozen layout replay
      </Text>
      <View style={{ flexDirection: 'row', gap: 12 }}>
        <button type="button" onClick={() => find.setQuery('git diff --check')}>
          Find calls
        </button>
        <button type="button" onClick={() => find.moveCursor(1)}>
          Next
        </button>
        <button type="button" onClick={() => find.setQuery('')}>
          Clear
        </button>
      </View>
      <Text style={{ color: color.textMicro, fontSize: 12 }}>
        {find.search.position}/{find.search.total}
      </Text>
      <Text testID="selected-child-id" style={{ display: 'none' }}>
        {graph.blockIds[find.matches.matches[find.search.position - 1] ?? -1] ?? ''}
      </Text>
    </View>
    <TranscriptList
      presentation={presentation}
      find={find}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
      onQuote={() => {}}
    />
  </View>
))
const root = document.getElementById('root')
if (root) createRoot(root).render(<App />)
