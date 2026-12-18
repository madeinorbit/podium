import { Check, Copy } from 'lucide-react'
import type { JSX } from 'react'
import { useEffect, useRef, useState } from 'react'

/**
 * Copy a text that has to be read first (a long output's whole body, POD-9059). The clipboard is
 * asked inside the click with a promised item where the browser offers one (Safari requires it),
 * else written once the text is in.
 */
export function ExecutionCopyButtonAsync({
  read,
  label,
}: {
  read: () => Promise<string>
  label: string
}): JSX.Element {
  const [feedback, setFeedback] = useState<'copying' | 'copied' | 'failed'>()
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(
    () => () => {
      clearTimeout(timer.current)
    },
    [],
  )
  const copy = async (): Promise<void> => {
    setFeedback('copying')
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable')
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
        const blob = read().then((text) => new Blob([text], { type: 'text/plain' }))
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
      } else {
        await navigator.clipboard.writeText(await read())
      }
      setFeedback('copied')
    } catch {
      setFeedback('failed')
    }
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setFeedback(undefined), 1800)
  }
  return (
    <span className="execution-copy">
      <button
        data-pressable
        type="button"
        className="execution-action"
        aria-label={label}
        title={label}
        disabled={feedback === 'copying'}
        onClick={() => {
          void copy()
        }}
      >
        {feedback === 'copied' ? (
          <Check size={12} aria-hidden="true" />
        ) : (
          <Copy size={12} aria-hidden="true" />
        )}
        <span>
          {feedback === 'copied'
            ? 'Copied'
            : feedback === 'failed'
              ? 'Copy failed'
              : feedback === 'copying'
                ? 'Copying…'
                : 'Copy all'}
        </span>
      </button>
      <span className="sr-only" role="status">
        {feedback === 'copied'
          ? `${label}: copied`
          : feedback === 'failed'
            ? 'Unable to copy the output.'
            : ''}
      </span>
    </span>
  )
}
