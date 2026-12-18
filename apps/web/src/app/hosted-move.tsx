import {
  type HostedMove,
  MOVE_COPY,
  type MoveText,
  moveTextFor,
} from '@podium/client-core/accounts'
import type { ClientPrincipal } from '@podium/client-core/principal'
import { useCallback, useEffect, useRef, useState } from 'react'
import { type NativeDesktopBridge, nativeDesktopBridge } from '@/lib/nativeDesktop'
import origins from '../../../mobile/hosted-origins.json'

export interface WebMove {
  notice: HostedMove
  text: MoveText
  erase: () => Promise<void>
}

const key = 'podium.move-text'
const ready = 'podium.move-ready'
const received = 'podium.move-received'

// Transfer only to the window opened by the link and only at the advertised
// destination. No text goes into a URL, a request, or the sign-in flow.
export function receiveBrowserMove() {
  const source = new URLSearchParams(location.hash.slice(1)).get('podium-move')
  if (!source || !window.opener) return
  try {
    if (new URL(source).origin !== source || source === 'null') return
  } catch {
    return
  }
  const opener: Window = window.opener
  history.replaceState(null, '', location.pathname + location.search)
  const receive = (event: MessageEvent) => {
    if (event.source !== opener || event.origin !== source || event.data?.type !== key) return
    window.removeEventListener('message', receive)
    sessionStorage.setItem(key, JSON.stringify(event.data.text))
    opener.postMessage(received, event.origin)
    window.opener = null
    window.dispatchEvent(new Event(received))
  }
  window.addEventListener('message', receive)
  // This is a fixed ready signal, never an identity or any content.
  opener.postMessage(ready, source)
}

export function followBrowserMove(move: WebMove) {
  const { movedTo, workspaceId } = move.notice
  const target = new URL(movedTo === origins.api ? origins.app : movedTo)
  target.searchParams.set('workspaceId', workspaceId)
  target.hash = 'podium-move=' + encodeURIComponent(move.notice.source)
  const child = window.open(target.href, '_blank')
  if (!child) throw new Error('Allow the new tab and try again.')
  return new Promise<void>((resolve, reject) => {
    const stop = () => {
      window.removeEventListener('message', answer)
      clearTimeout(timer)
    }
    const timer = setTimeout(() => {
      stop()
      reject(new Error('Could not open Podium Cloud.'))
    }, 30000)
    let sent = false
    const answer = (event: MessageEvent) => {
      if (event.source !== child || event.origin !== target.origin) return
      if (event.data === ready && !sent) {
        sent = true
        child.postMessage({ type: key, text: move.text }, target.origin)
      }
      if (sent && event.data === received) {
        stop()
        move.erase().then(resolve, reject)
      }
    }
    window.addEventListener('message', answer)
  })
}

export function HostedMoveNotice({
  move,
  desktop = nativeDesktopBridge(),
}: {
  move: WebMove
  desktop?: NativeDesktopBridge
}) {
  const { notice, text } = move
  const [phase, setPhase] = useState<'ready' | 'opening' | 'failed' | 'opened'>('ready')
  const started = useRef(false)
  const follow = useCallback(async () => {
    if (started.current) return
    started.current = true
    setPhase('opening')
    try {
      if (desktop) {
        if (!desktop.confirmCloudMove || desktop.hostedOrigins?.api !== notice.movedTo)
          throw new Error()
        // The native prompt is the sole confirmation. Rust re-reads the notice
        // itself, checks the cookie and saves the text before we erase anything.
        if (!(await desktop.confirmCloudMove(notice, text))) {
          started.current = false
          setPhase('ready')
          return
        }
        await move.erase()
        await desktop.finishCloudMove?.()
      } else await followBrowserMove(move)
      setPhase('opened')
    } catch {
      started.current = false
      setPhase('failed')
    }
  }, [desktop, move, notice, text])
  useEffect(() => {
    if (desktop) void follow()
  }, [desktop, follow])
  return (
    <main
      style={{
        background: '#16171a',
        minHeight: '100dvh',
        display: 'grid',
        placeItems: 'center',
        color: '#f5f4f1',
        fontFamily: 'system-ui,sans-serif',
        padding: 24,
        boxSizing: 'border-box',
      }}
    >
      <section style={{ width: 'min(100%, 440px)', textAlign: 'center' }}>
        <div style={{ fontWeight: 700, fontSize: 15, color: '#ffe4c4', letterSpacing: 2 }}>
          PODIUM
        </div>
        <h1
          style={{
            fontSize: 32,
            lineHeight: 1.15,
            letterSpacing: '-0.8px',
            fontWeight: 600,
            margin: '26px 0 16px',
          }}
        >
          {MOVE_COPY.title}
        </h1>
        <p style={{ color: '#babac1', marginBottom: 8, overflowWrap: 'anywhere' }}>
          {notice.source}
        </p>
        {desktop ? (
          <strong style={{ overflowWrap: 'anywhere' }}>{notice.movedTo}</strong>
        ) : (
          <a
            href={notice.movedTo}
            style={{
              color: '#ffe4c4',
              fontSize: 19,
              overflowWrap: 'anywhere',
              textDecoration: 'underline',
              textUnderlineOffset: 4,
            }}
            onClick={(e) => {
              e.preventDefault()
              void follow()
            }}
          >
            {notice.movedTo}
          </a>
        )}
        <p
          style={{
            maxWidth: 360,
            margin: '24px auto',
            color: '#bbbcc3',
            fontSize: 15,
            lineHeight: 1.55,
          }}
        >
          {phase === 'opened'
            ? 'Continue in Podium Cloud. You can close this tab.'
            : MOVE_COPY.text}
        </p>
        {desktop && (
          <button
            type="button"
            disabled={phase === 'opening'}
            onClick={() => void follow()}
            style={{
              background: '#ffe4c4',
              color: '#221c15',
              fontSize: 16,
              fontWeight: 600,
              padding: '14px 28px',
              border: 0,
              borderRadius: 12,
            }}
          >
            {MOVE_COPY.confirm}
          </button>
        )}
        {phase === 'failed' && <p role="alert">Could not finish the move. Try again.</p>}
      </section>
    </main>
  )
}

export function SavedMoveText({ principal }: { principal: ClientPrincipal }) {
  const [text, setText] = useState<MoveText>()
  useEffect(() => {
    let live = true
    const load = async () => {
      const saved =
        (await nativeDesktopBridge()?.readCloudMoveText?.()) ??
        JSON.parse(sessionStorage.getItem(key) ?? 'null')
      if (live) setText(moveTextFor(saved, principal))
    }
    const read = () => {
      void load().catch(() => {})
    }
    read()
    window.addEventListener(received, read)
    return () => {
      live = false
      window.removeEventListener(received, read)
    }
  }, [principal])
  if (!text || !moveTextFor(text, principal) || !(text.drafts.length + text.queued.length))
    return null
  return (
    <aside
      role="dialog"
      aria-label="Saved composer text"
      style={{
        position: 'fixed',
        bottom: 20,
        right: 20,
        padding: 24,
        borderRadius: 14,
        background: '#25262a',
        color: 'white',
        zIndex: 10000,
        maxHeight: '70vh',
        overflow: 'auto',
        width: 'min(380px,90vw)',
      }}
    >
      <h2>Saved composer text</h2>
      <p>Copy anything you still need. Check the conversation before sending again.</p>
      {[...text.drafts, ...text.queued].map((value, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: immutable snapshot, repeated identical messages allowed
        <label key={index}>
          {index < text.drafts.length ? 'Draft' : 'Queued message'}
          <textarea
            style={{ width: '100%' }}
            readOnly
            value={value}
            onFocus={(event) => event.target.select()}
          />
        </label>
      ))}
      <button
        type="button"
        onClick={() => {
          sessionStorage.removeItem(key)
          void nativeDesktopBridge()?.clearCloudMoveText?.()
          setText(undefined)
        }}
      >
        Discard saved text
      </button>
    </aside>
  )
}
