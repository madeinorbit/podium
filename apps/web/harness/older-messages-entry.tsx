// WHY A CHAT STARTS HERE (POD-9195), through the shipping feed.
// /harness/older-messages.html?why=loading|machine-offline|machine-gone|lost|app-offline
//   &empty=1  a stopped session with no message   &theme=light
import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider } from '@podium/client-core/react'
import { buildChatRows, pairToolResults } from '@podium/client-core/values'
import { asSessionId, asUserId } from '@podium/model/browser'
import { createRoot } from 'react-dom/client'
import { attachWorklistPool } from '@/app/store-worklist-pool'
import { TranscriptFeed } from '@/features/chat/TranscriptFeed'
import { createSidebarFixture } from '../test/sidebar-fixture'
import { items, sceneNote } from './older-messages-scene'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle('dark', params.get('theme') !== 'light')
const { note, empty } = sceneNote(params)
const blocks = pairToolResults(empty ? [] : items)
const rows = buildChatRows(blocks).map((row, index) => ({ row, index }))
const noop = () => {}

const root = document.getElementById('root')
if (!root) throw new Error('Missing older-messages harness root')
const fixture = createSidebarFixture(0, 0, true)
createRoot(root).render(
  <StoreProvider
    principal={asClientPrincipal(asUserId('operator'))}
    config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
    api={fixture.api}
    createReplicaFn={() => fixture.replica}
    networkEnabled={false}
    onFatalError={(message) => {
      throw new Error(message)
    }}
    attachRuntime={(owner) =>
      attachWorklistPool(owner, (error) => {
        throw error
      })
    }
  >
    <main style={{ height: '100vh', display: 'flex', background: 'var(--chat-face)' }}>
      <TranscriptFeed
        rows={rows}
        blocks={blocks}
        blockCount={blocks.length}
        setScrollerRef={noop}
        setContentRef={noop}
        onScroll={noop}
        onPointerUp={noop}
        compact={false}
        phase={empty ? 'empty' : 'ready'}
        olderMessages={note}
        markdownHtml={new Map()}
        search={{
          matches: [],
          activeRow: undefined,
          activeMatch: undefined,
          position: 0,
          total: 0,
          filtering: false,
        }}
        moreAbove={false}
        loadingOlder={false}
        loadOlder={noop}
        sessionId={asSessionId('older-messages-harness')}
        cwd="/home/person/src/reports"
        session={{ agentKind: 'claude-code', status: 'exited' } as never}
        httpOrigin="http://offline.invalid"
        openFile={noop}
        onOpenImage={noop}
        onAnswerAsk={async () => {}}
        livePendingAskIndex={-1}
        pendingAskBlock={null}
        lastAnswerBlockIndex={blocks.length - 1}
        collapseContext={false}
        stickyEnabled={false}
        isOperatorPromptRow={(row) => row.kind === 'block' && row.block.item.role === 'user'}
        onRetractQueued={async () => {}}
        attribution={{} as never}
        onQuote={noop}
      />
    </main>
  </StoreProvider>,
)
