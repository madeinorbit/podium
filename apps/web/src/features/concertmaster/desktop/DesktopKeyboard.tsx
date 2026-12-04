/** The phone's native keyboard commits text through the person's input gate. */
import { type JSX, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'

export function DesktopKeyboard({
  onText,
  onKey,
}: {
  readonly onText: (text: string) => void
  readonly onKey: (key: string) => void
}): JSX.Element {
  const field = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const [text, setText] = useState('')
  const commit = (value: string) => {
    let chunk = ''
    for (const char of value) {
      if (chunk.length + char.length > 4000) {
        onText(chunk)
        chunk = ''
      }
      chunk += char
    }
    if (chunk) onText(chunk)
    setText('')
    if (field.current) field.current.value = ''
  }
  return (
    <div
      className="flex flex-wrap items-center gap-1 [@media(pointer:coarse)]:[&_button]:min-h-10"
      data-testid="concertmaster-desktop-keyboard"
    >
      <Button size="xs" variant="outline" onClick={() => field.current?.focus()}>
        Keyboard
      </Button>
      {['Escape', 'Tab', 'Enter', 'Backspace'].map((key) => (
        <Button key={key} size="xs" variant="ghost" onClick={() => onKey(key)}>
          {key === 'Escape' ? 'Esc' : key === 'Backspace' ? '⌫' : key}
        </Button>
      ))}
      <textarea
        ref={field}
        aria-label="Type into the desktop"
        className="sr-only text-base"
        value={text}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        rows={1}
        onCompositionStart={() => {
          composing.current = true
        }}
        onCompositionEnd={(event) => {
          composing.current = false
          commit(event.currentTarget.value)
        }}
        onChange={(event) => {
          setText(event.currentTarget.value)
          if (!composing.current) commit(event.currentTarget.value)
        }}
        onPaste={(event) => {
          event.stopPropagation()
          event.preventDefault()
          commit(event.clipboardData.getData('text/plain'))
        }}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (!composing.current && ['Escape', 'Tab', 'Enter', 'Backspace'].includes(event.key)) {
            event.preventDefault()
            onKey(event.key)
          }
        }}
        onKeyUp={(event) => event.stopPropagation()}
        onBeforeInput={(event) => {
          if (composing.current) return
          const type = (event.nativeEvent as InputEvent).inputType
          if (
            type === 'deleteContentBackward' ||
            type === 'insertParagraph' ||
            type === 'insertLineBreak'
          ) {
            event.preventDefault()
            onKey(type === 'deleteContentBackward' ? 'Backspace' : 'Enter')
          }
        }}
      />
    </div>
  )
}
