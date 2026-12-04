import './test-support/no-message-attachments'
import {
  asSessionId,
  MESSAGE_CONTEXT_CLOSE,
  MESSAGE_CONTEXT_OPEN,
  type TranscriptItem,
} from '@podium/model'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ChatBlockView } from './ChatBlockView'

// MESSAGE CONTEXT FOLDS IN EVERY CONVERSATION (POD-7777). The server may put a
// context block in front of a message to any session; the agent's history then
// holds one user item with the block and the person's words. An ordinary
// session's view shows the words as the person's message and the block as one
// folded row; a pre-POD-7777 superagent block still folds whole.

let host: HTMLDivElement
let root: Root

function mount(text: string, collapseContext?: boolean): void {
  const item = { id: 'i1', role: 'user', text } as TranscriptItem
  act(() => {
    root.render(
      <ChatBlockView
        block={{ item }}
        index={3}
        highlighted={false}
        dimmed={false}
        sessionId={asSessionId('s1')}
        cwd="/r"
        openFile={() => {}}
        httpOrigin="http://x"
        onOpenImage={() => {}}
        askLivePending={false}
        onAnswerAsk={async () => {}}
        {...(collapseContext === undefined ? {} : { collapseContext })}
      />,
    )
  })
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  host.remove()
})

const folded = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.machine-context-head')]
const you = (): HTMLElement | null => host.querySelector('.transcript-you-body')

describe('a context block in an ordinary session', () => {
  it('shows the body as the message and the block as one folded row', () => {
    mount(
      `${MESSAGE_CONTEXT_OPEN}\nthe user is looking at POD-12\n${MESSAGE_CONTEXT_CLOSE}\n\nship the fix`,
    )
    expect(folded()).toHaveLength(1)
    expect(folded()[0]?.textContent).toContain('message context')
    expect(you()?.textContent).toContain('ship the fix')
    // Folded: the block's text is not on screen, nor are the markers.
    expect(host.textContent).not.toContain('the user is looking at POD-12')
    expect(host.textContent).not.toContain(MESSAGE_CONTEXT_OPEN)
    // The message's own row keeps the block index search and the minimap use.
    expect(host.querySelectorAll('[data-block="3"]')).toHaveLength(1)

    act(() => {
      folded()[0]?.click()
    })
    expect(host.querySelector('.machine-context-body')?.textContent).toBe(
      'the user is looking at POD-12',
    )
  })

  it('still folds an old [BTW CONTEXT] block whole, as every conversation view asks', () => {
    mount('[BTW CONTEXT] seed of an older superagent turn', true)
    expect(folded()).toHaveLength(1)
    expect(you()).toBeNull()
  })

  it('leaves a message without a block as it was', () => {
    mount('just words')
    expect(folded()).toHaveLength(0)
    expect(you()?.textContent).toContain('just words')
  })
})
