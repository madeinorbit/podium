// WHY A CHAT STARTS HERE (POD-9195) in the real phone transcript; the scenes are the web page's.
import { TranscriptGraph } from '@podium/client-core/conversation'
import { createRoot } from 'react-dom/client'
import { View } from 'react-native'
import { items, sceneNote } from '../../web/harness/older-messages-scene'
import { EmptyTranscript } from '../src/components/EmptyTranscript'
import { TranscriptList } from '../src/components/TranscriptList'
import { MobileConversationPresentation } from '../src/lib/conversation-presentation'
import { shapeMobileChatRow } from '../src/lib/transcript-feed'
import { color } from '../src/theme/theme'
import { installArrival } from './older-messages-arrival'

const params = new URLSearchParams(location.search)
document.body.style.background = params.get('theme') === 'light' ? '#ffffff' : '#000000'
const { note, empty } = sceneNote(params)
const graph = new TranscriptGraph(empty ? [] : items)
const presentation = new MobileConversationPresentation(
  graph,
  shapeMobileChatRow,
  (id) => graph.blockPosition(id) ?? -1,
)
const root = document.getElementById('root')
if (root && params.has('late')) installArrival(root, Number(params.get('late')))
else if (root)
  createRoot(root).render(
    <View style={{ width: 402, height: 874, backgroundColor: color.bg, overflow: 'hidden' }}>
      <TranscriptList
        presentation={presentation}
        agentKind="claude-code"
        moreAbove={false}
        olderMessages={note}
        live={false}
        transcriptQuestion={null}
        onAnswer={async () => {}}
        onQuote={() => {}}
        topInset={44}
        emptyComponent={<EmptyTranscript warming={false} olderMessages={note} />}
      />
    </View>,
  )
