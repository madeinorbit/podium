/**
 * The chat's question card in the states a live menu passes through (POD-9065):
 * `scene=waiting` before the session's driver has reported the menu, the same
 * card once the menu is late (after MENU_WAIT_MS it offers the terminal), and
 * `scene=ready` once the reported ask gives it an id to answer by. `theme=light`
 * switches the theme.
 */
import type { TranscriptItem } from '@podium/model'
import { createRoot } from 'react-dom/client'
import { AskUserQuestionCard } from '@/features/chat/AskUserQuestionCard'
import type { ChatBlock } from '@/features/chat/chat'
import { OpenTerminalContext } from '@/features/chat/open-terminal'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
document.documentElement.setAttribute('data-theme', 'podium')
if (params.get('theme') !== 'light') document.documentElement.classList.add('dark')

const block = {
  item: {
    id: 'ask',
    cursor: 'c1',
    role: 'tool',
    text: '',
    toolName: 'AskUserQuestion',
    toolUseId: 'u1',
    toolInputJson: JSON.stringify({
      questions: [
        {
          question: 'Pick a color',
          header: 'Color',
          multiSelect: false,
          options: [
            { label: 'Red', description: 'Red' },
            { label: 'Green', description: 'Green' },
            { label: 'Blue', description: 'Blue' },
          ],
        },
      ],
    }),
  } as TranscriptItem,
} as unknown as ChatBlock

const ready = params.get('scene') === 'ready'
const root = document.getElementById('root')
if (root)
  createRoot(root).render(
    <div className="bg-background p-6 text-foreground" style={{ width: 720 }}>
      <OpenTerminalContext.Provider value={() => {}}>
        <AskUserQuestionCard
          block={block}
          cls="transcript-row"
          index={0}
          livePending
          {...(ready ? { interactionId: 'ask:harness' } : { awaitingMenu: true })}
          onAnswer={async () => {}}
        />
      </OpenTerminalContext.Provider>
    </div>,
  )
