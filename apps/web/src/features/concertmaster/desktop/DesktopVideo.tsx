/** Media only: the parent surface keeps Podium's pointer/keyboard authority. */
import { type JSX, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'

export function DesktopVideo({
  url,
  onConnectionChange,
  onFallback,
}: {
  readonly url: string
  readonly onConnectionChange: (live: boolean) => void
  readonly onFallback?: () => void
}): JSX.Element {
  const iframe = useRef<HTMLIFrameElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<'connecting' | 'live' | 'reconnecting' | 'failed'>(
    'connecting',
  )
  useEffect(() => {
    let deadline: ReturnType<typeof setTimeout> | undefined
    let live = false
    const expire = () => {
      onConnectionChange(false)
      if (attempt >= 4) setState('failed')
      else {
        setState('reconnecting')
        setAttempt((value) => value + 1)
      }
    }
    const awaitFrame = () => {
      clearTimeout(deadline)
      deadline = setTimeout(expire, 12_000)
    }
    const messages = (event: MessageEvent) => {
      if (event.source !== iframe.current?.contentWindow || event.origin !== new URL(url).origin)
        return
      if (event.data?.type !== 'podium-desktop-stream' || typeof event.data.live !== 'boolean')
        return
      live = event.data.live
      onConnectionChange(live)
      if (live) {
        clearTimeout(deadline)
        setState('live')
      } else {
        setState('reconnecting')
        awaitFrame()
      }
    }
    onConnectionChange(false)
    awaitFrame()
    window.addEventListener('message', messages)
    return () => {
      clearTimeout(deadline)
      window.removeEventListener('message', messages)
      if (live) onConnectionChange(false)
    }
  }, [url, attempt, onConnectionChange])
  return (
    <>
      {state !== 'failed' && (
        <iframe
          key={`${url}:${attempt}`}
          ref={iframe}
          src={url}
          title="Live Concertmaster desktop"
          tabIndex={-1}
          sandbox="allow-scripts allow-same-origin"
          allow="autoplay"
          referrerPolicy="no-referrer"
          className="pointer-events-none absolute inset-0 size-full border-0"
          data-testid="concertmaster-desktop-video"
        />
      )}
      {state !== 'live' && (
        <div
          className="absolute inset-0 grid place-items-center bg-[#111827]/75 text-[12px] text-white/85"
          role="status"
          aria-live="polite"
        >
          {state === 'failed' ? (
            <div className="flex items-center gap-2">
              Connection interrupted
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setState('connecting')
                  setAttempt(0)
                }}
              >
                Retry
              </Button>
              {onFallback && (
                <Button size="xs" variant="outline" onClick={onFallback}>
                  Use standard stream
                </Button>
              )}
            </div>
          ) : state === 'connecting' ? (
            'Connecting…'
          ) : (
            'Reconnecting…'
          )}
        </div>
      )}
    </>
  )
}
