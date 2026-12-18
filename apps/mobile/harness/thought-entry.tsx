// THE THOUGHT ROW (POD-9063) in the real phone transcript. Browser layout only.
// ?theme=light|dark  ?open=1 opens the first two thoughts  ?kind=cursor shows the note
// ?long=1 puts earlier turns above, so the list scrolls
// ?live=1 shows a thought being written (POD-9068): "Thinking…" with its time
import {
  buildTurnPreviewMembers,
  ThoughtDisclosure,
  TranscriptGraph,
} from '@podium/client-core/conversation'
import type { TranscriptItem } from '@podium/model'
import { createRoot } from 'react-dom/client'
import { View } from 'react-native'
import { TranscriptList } from '../src/components/TranscriptList'
import { MobileConversationPresentation } from '../src/lib/conversation-presentation'
import { shapeMobileChatRow } from '../src/lib/transcript-feed'
import { color } from '../src/theme/theme'

const params = new URLSearchParams(location.search)
const light = params.get('theme') === 'light'
document.body.style.background = light ? '#ffffff' : '#000000'
const t = (s: number) => new Date(Date.UTC(2026, 11, 17, 10, 4, s)).toISOString()
const earlier: TranscriptItem[] =
  params.get('long') === '1'
    ? Array.from({ length: 8 }, (_, n): TranscriptItem[] => [
        {
          id: `q${n}`,
          role: 'user',
          ts: t(-80 + n * 8),
          text: `Earlier question ${n + 1}: where does the guard run?`,
        },
        {
          id: `a${n}`,
          role: 'assistant',
          ts: t(-76 + n * 8),
          answer: true,
          text: `Earlier answer ${n + 1}. The guard runs in the send path, before the insert, and reads the session row it expects to find there.`,
        },
      ]).flat()
    : []
const items: TranscriptItem[] = [
  ...earlier,
  {
    id: 'ask',
    role: 'user',
    ts: t(0),
    text: 'The first send after a restart fails the guard. Fix it.',
  },
  {
    id: 'think-1',
    role: 'thinking',
    ts: t(1),
    text: 'The guard runs before the session row exists, so the first send has nothing to check against.\n\nTwo ways out: move the guard after the insert, or let the insert carry the check. The second keeps one transaction.',
    thinking: { visibility: 'full', endTs: t(13) },
  },
  {
    id: 'c1',
    role: 'tool',
    ts: t(14),
    text: '',
    toolName: 'Read',
    toolUseId: 'c1',
    toolInput: 'apps/server/src/sends.ts',
    durationMs: 400,
  },
  {
    id: 'think-2',
    role: 'thinking',
    ts: t(15),
    text: 'The insert already takes the session lock; the check fits there.',
    thinking: { visibility: 'summary', endTs: t(15.4) },
  },
  {
    id: 'c2',
    role: 'tool',
    ts: t(16),
    text: '',
    toolName: 'Bash',
    toolUseId: 'c2',
    toolInput: 'bun run test:file -- apps/server/src/sends.test.ts',
    durationMs: 9_000,
  },
  {
    id: 'think-3',
    role: 'thinking',
    ts: t(26),
    text: '',
    thinking: { visibility: 'redacted', endTs: t(29) },
  },
  {
    id: 'answer',
    role: 'assistant',
    ts: t(30),
    answer: true,
    text: 'Fixed: the insert now carries the guard, so the first send passes.',
  },
]
// A THOUGHT BEING WRITTEN (POD-9068): the turn has only its question so far;
// the thought is a preview row that began 7 s before the page opened.
const live = params.get('live') === '1'
const LIVE_ID = 'msg-live:thinking'
const liveText =
  'The guard runs before the session row exists, so the first send has nothing to check against.\n\nTwo ways out: move the guard after the insert, or let'
const preview = live
  ? {
      previewWorking: true,
      previewRows: buildTurnPreviewMembers({
        turnEpoch: 1,
        working: true,
        items: [
          {
            kind: 'thinking',
            itemId: LIVE_ID,
            text: liveText,
            startedAt: new Date(Date.now() - 7_000).toISOString(),
          },
        ],
      }),
    }
  : undefined
const askAt = items.findIndex((item) => item.id === 'ask')
const graph = new TranscriptGraph(live ? items.slice(0, askAt + 1) : items)
const presentation = new MobileConversationPresentation(
  graph,
  shapeMobileChatRow,
  (id) => graph.blockPosition(id) ?? -1,
)
const thoughts = new ThoughtDisclosure()
if (params.get('open') === '1') {
  thoughts.setOpen('think-1', true)
  thoughts.setOpen('think-2', true)
  thoughts.setOpen(LIVE_ID, true)
}
const App = () => (
  <View style={{ width: 402, height: 874, backgroundColor: color.bg, overflow: 'hidden' }}>
    <TranscriptList
      presentation={presentation}
      thoughts={thoughts}
      agentKind={params.get('kind') ?? 'claude-code'}
      moreAbove={false}
      live={live}
      preview={preview}
      transcriptQuestion={null}
      onAnswer={async () => {}}
      onQuote={() => {}}
      topInset={44}
    />
  </View>
)
const root = document.getElementById('root')
if (root) createRoot(root).render(<App />)
