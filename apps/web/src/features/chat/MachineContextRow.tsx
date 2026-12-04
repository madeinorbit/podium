import type { TranscriptItem } from '@podium/model/browser'
import type { JSX } from 'react'
import { useState } from 'react'

/** A collapsed context block the server put in front of a message (POD-7777),
 *  or a pre-POD-7777 superagent block: a quiet disclosure row that expands to
 *  the block's text. In every conversation. */
export function MachineContextRow({
  item,
  text,
  label,
  cls,
  index,
  indexed = true,
}: {
  item: TranscriptItem
  /** The block's text (without its markers). */
  text: string
  label: string
  cls: string
  index: number
  /** False when the row sits in front of the message's own row, which keeps
   *  the `data-block` search and the minimap land on. */
  indexed?: boolean
}): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className={cls} {...(indexed ? { 'data-block': index } : {})}>
      <div className="transcript-rail transcript-rail--none" aria-hidden="true" />
      <div className="transcript-body py-0.5">
        <button
          data-pressable
          type="button"
          className="machine-context-head"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          <span className="machine-context-chevron" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          <span className="machine-context-kind">Context · machine</span>
          <span className="machine-context-label">{label}</span>
          {item.ts && (
            <time className="machine-context-time" dateTime={item.ts}>
              {new Date(item.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </time>
          )}
        </button>
        {open && <pre className="machine-context-body">{text}</pre>}
      </div>
    </div>
  )
}
