// LATE MESSAGES ARRIVING IN AN OPEN CHAT (POD-9195), phone web: the real conversation and the real
// transcript list; only the server is a stub. Driven by apps/web/harness/older-messages-arrival.mjs.
import { type ConversationSession, DraftStore } from '@podium/client-core/conversation'
import { setTranscriptAnchoringForTests } from '@podium/client-core/react/transcript-scroll'
import { olderMessagesNote } from '@podium/client-core/values'
import { asSessionId } from '@podium/model'
import { observable, runInAction } from 'mobx'
import { observer } from 'mobx-react-lite'
import { createRoot } from 'react-dom/client'
import { View } from 'react-native'
import { generateTranscript } from '../../web/test/chat-scroll-transcript'
import { TranscriptList } from '../src/components/TranscriptList'
import { MobileConversation } from '../src/lib/mobile-conversation'
import { color } from '../src/theme/theme'

export function installArrival(root: HTMLElement, late: number): void {
  const { items, turnStarts } = generateTranscript({
    rows: 300,
    seed: 9195,
    origin: location.origin,
  })
  if (new URLSearchParams(location.search).get('anchoring') === 'off')
    setTranscriptAnchoringForTests(false)
  let missingBelow = turnStarts.findLast((start) => start <= items.length - late) ?? 0
  const session = observable.box<ConversationSession>(
    { status: 'live', olderMessages: 'loading', homeMachineName: 'studio' },
    { deep: false },
  )
  let following = true
  const service = new MobileConversation({
    sessionId: asSessionId('late'),
    drafts: new DraftStore({
      storage: { get: () => null, set() {} },
      hub: { on: () => () => {}, sendDraftEdit() {} },
    } as never),
    readSession: () => session.get(),
    transcript: {
      source: {
        read: async (request) => {
          if (request.direction === 'after') return { items: [], hasMore: false }
          await new Promise((done) => setTimeout(done, 200))
          const end = request.anchor ? Number(request.anchor.slice(2)) : items.length
          const start = Math.max(missingBelow, end - (request.limit ?? 160))
          const page = items.slice(start, end)
          return {
            items: page,
            hasMore: start > missingBelow,
            historyState: missingBelow > 0 ? null : 'done',
            head: page[0]?.cursor,
            tail: items.at(-1)?.cursor,
          }
        },
        follow: () => ({ refollow() {}, close() {} }),
      },
    },
    sends: {
      createDeliveryId: () => 'delivery',
      deliver: async () => ({ state: 'sent' as const }),
    },
  } as ConstructorParameters<typeof MobileConversation>[0])
  service.addReader(() => !following)
  void service.start()
  const loadOlder = () => void service.transcript.loadOlder()
  const setFollowing = (next: boolean) => {
    following = next
  }
  const Page = observer(function Page() {
    const log = service.transcript
    return (
      <View style={{ height: '100vh' as never, backgroundColor: color.bg, overflow: 'hidden' }}>
        <TranscriptList
          presentation={service.presentation}
          agentKind="claude-code"
          moreAbove={log.hasMoreOlder}
          loadingOlder={log.loadingOlder}
          onLoadOlder={loadOlder}
          onFollowChange={setFollowing}
          olderMessages={olderMessagesNote(service.olderMessages, new Date())}
          live={false}
          transcriptQuestion={null}
          onAnswer={async () => {}}
        />
      </View>
    )
  })
  createRoot(root).render(<Page />)
  Object.assign(window, {
    __arrival: {
      items: () => service.transcript.ids.length,
      arrive() {
        missingBelow = 0
        runInAction(() =>
          session.set({ ...session.get(), historyState: 'done', olderMessages: undefined }),
        )
      },
    },
  })
}
