import { observer } from '@podium/client-graph/react'
import {
  MAX_BROWSER_OPEN_TTL_MS,
  MAX_PENDING_BROWSER_OPENS,
  MAX_PENDING_BROWSER_OPENS_PER_SESSION,
  parseBrowserOpenUrl,
  SessionOpenUrlMessage,
  type SessionOpenUrlResultMessage,
} from '@podium/protocol'
import { Copy, ExternalLink, X } from 'lucide-react'
import { type JSX, useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { copyToClipboard } from '@/lib/clipboard'
import { useShellActions, useShellSessionResolver } from './shell-data'

interface PendingOpen {
  request: SessionOpenUrlMessage
  callbackUrl: string
  submitting: boolean
  error?: string
}

function requestKey(request: Pick<SessionOpenUrlMessage, 'sessionId' | 'requestId'>): string {
  return `${request.sessionId}:${request.requestId}`
}

/** Older daemons don't send `intent`; a derived callback target implies login. */
function isLogin(request: SessionOpenUrlMessage): boolean {
  return request.intent ? request.intent === 'login' : Boolean(request.callbackTarget)
}

function displayOrigin(url: string): string {
  return parseBrowserOpenUrl(url)?.origin ?? 'a browser URL'
}

/**
 * Open `url` in a new tab by clicking a synthesized anchor.
 *
 * NOT `window.open(url, '_blank', 'noopener,noreferrer')`: with `noopener` in the
 * feature string the spec REQUIRES a null return even when the tab opened, so its
 * value cannot tell a blocked popup from a successful one. Reading it as "blocked"
 * skipped the revoke below, and the still-pending request was then re-offered on
 * every reconnect for the rest of its TTL [POD-1283]. An anchor click also carries
 * the desktop shell's link shim, which diverts a `_blank` link to the OS browser.
 */
function openNewTab(url: string): void {
  const destination = parseBrowserOpenUrl(url)
  if (!destination) return
  const anchor = document.createElement('a')
  anchor.href = destination.href
  anchor.target = '_blank'
  anchor.rel = 'noopener noreferrer'
  anchor.style.display = 'none'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
}

/**
 * Confirm-first browser opening plus the persistent callback paste-back
 * affordance. The daemon remains the authority for callback validation and
 * loopback execution; this component only forwards explicit user actions.
 */
export const BrowserOpenOverlay = observer(function BrowserOpenOverlay(): JSX.Element | null {
  const { hub } = useShellActions()
  const resolveSession = useShellSessionResolver()
  const resolveSessionRef = useRef(resolveSession)
  resolveSessionRef.current = resolveSession
  const [pending, setPending] = useState<Map<string, PendingOpen>>(() => new Map())
  const expiryTimers = useRef(
    new Map<
      string,
      { sessionId: SessionOpenUrlMessage['sessionId']; timer: ReturnType<typeof setTimeout> }
    >(),
  )

  /**
   * Drop a request from this client: its toast, its card and its expiry timer.
   * Local on purpose. The server answers a dismiss only while it still holds
   * the request, so a card that waited for that answer stayed up forever after
   * an expiry it never heard about or a server restart.
   */
  const forget = useCallback((key: string): void => {
    const timer = expiryTimers.current.get(key)
    if (timer) clearTimeout(timer.timer)
    expiryTimers.current.delete(key)
    toast.dismiss(`browser-open-${key}`)
    setPending((current) => {
      if (!current.has(key)) return current
      const next = new Map(current)
      next.delete(key)
      return next
    })
  }, [])

  useEffect(() => {
    const timers = expiryTimers.current
    const dismiss = (request: SessionOpenUrlMessage): void => {
      forget(requestKey(request))
      hub.dismissOpenUrl(request.sessionId, request.requestId)
    }
    const open = (request: SessionOpenUrlMessage): void => {
      openNewTab(request.url)
      // A plain link is done once opened — revoke the daemon-side request so
      // it neither replays nor lingers. Logins stay pending for the callback.
      if (isLogin(request)) {
        toast.dismiss(`browser-open-${requestKey(request)}`)
      } else {
        forget(requestKey(request))
        hub.dismissOpenUrl(request.sessionId, request.requestId)
      }
    }
    const offOpen = hub.on('openUrl', (request) => {
      const key = requestKey(request)
      if (!SessionOpenUrlMessage.safeParse(request).success) {
        dismiss(request)
        return
      }
      // Nothing can act on an expired request; the server would refuse it.
      const remaining = Math.min(request.expiresAt - Date.now(), MAX_BROWSER_OPEN_TTL_MS)
      if (remaining <= 0) return
      if (timers.has(key)) return
      let sessionPending = 0
      for (const pending of timers.values()) {
        if (pending.sessionId === request.sessionId) sessionPending++
      }
      if (
        timers.size >= MAX_PENDING_BROWSER_OPENS ||
        sessionPending >= MAX_PENDING_BROWSER_OPENS_PER_SESSION
      ) {
        dismiss(request)
        return
      }
      // The server announces expiry only to clients in the session room, so
      // every client also drops the request on its own clock.
      timers.set(key, {
        sessionId: request.sessionId,
        timer: setTimeout(() => forget(key), remaining),
      })
      // Only login flows earn the persistent pending-login card; a plain link
      // gets the confirm toast alone.
      if (isLogin(request)) {
        setPending((current) => {
          const next = new Map(current)
          if (!next.has(key)) {
            next.set(key, { request, callbackUrl: '', submitting: false })
          }
          return next
        })
      }
      const session = resolveSessionRef.current(request.sessionId)
      const label = session?.name || session?.title || 'Agent'
      toast(`${label} wants to open ${displayOrigin(request.url)}`, {
        id: `browser-open-${key}`,
        duration: Number.POSITIVE_INFINITY,
        description: 'Review the destination before opening it in your browser.',
        // A node, not `{ label, onClick }`, so the copy icon can sit beside Open.
        // `data-button` keeps sonner's (and `.cn-toast`'s) button styling; copy
        // leaves the toast up, Open dismisses it through `open`.
        action: (
          <span className="flex shrink-0 items-center gap-1 self-center">
            <button
              data-pressable
              data-button
              data-cancel
              type="button"
              aria-label="Copy link"
              title="Copy link"
              style={{ paddingInline: 6 }}
              onClick={() => copyToClipboard(request.url, 'Link copied')}
            >
              <Copy size={13} aria-hidden="true" />
            </button>
            <button data-pressable data-button type="button" onClick={() => open(request)}>
              Open
            </button>
          </span>
        ),
        cancel: { label: 'Dismiss', onClick: () => dismiss(request) },
      })
    })
    const offResult = hub.on('openUrlResult', (result: SessionOpenUrlResultMessage) => {
      const key = requestKey(result)
      if (result.status === 'failed') {
        setPending((current) => {
          const existing = current.get(key)
          if (!existing) return current
          const next = new Map(current)
          next.set(key, {
            ...existing,
            submitting: false,
            error: result.error || 'The remote callback request failed.',
          })
          return next
        })
        return
      }
      forget(key)
      if (result.status === 'completed') toast.success('Login callback forwarded')
    })
    return () => {
      offOpen()
      offResult()
      for (const [key, timer] of timers) {
        clearTimeout(timer.timer)
        toast.dismiss(`browser-open-${key}`)
      }
      timers.clear()
    }
  }, [hub, forget])

  if (pending.size === 0) return null

  return (
    <aside
      aria-label="Pending agent browser requests"
      className="fixed right-3 bottom-3 z-[90] flex w-[min(26rem,calc(100vw-1.5rem))] flex-col gap-2"
    >
      {[...pending.entries()].map(([key, item]) => {
        const target = item.request.callbackTarget
        return (
          <section
            key={key}
            className="rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-2xl"
          >
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold">Agent login pending</div>
                <div className="mt-0.5 break-all text-xs text-muted-foreground">
                  {displayOrigin(item.request.url)}
                </div>
              </div>
              <button
                data-pressable
                type="button"
                aria-label="Dismiss pending login"
                className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={() => {
                  forget(key)
                  hub.dismissOpenUrl(item.request.sessionId, item.request.requestId)
                }}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>

            <div className="mt-3 flex gap-1.5">
              <Button
                type="button"
                size="sm"
                className="flex-1"
                onClick={() => openNewTab(item.request.url)}
              >
                <ExternalLink size={14} aria-hidden="true" />
                Open login page
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                aria-label="Copy sign-in link"
                title="Copy sign-in link"
                onClick={() => copyToClipboard(item.request.url, 'Sign-in link copied')}
              >
                <Copy size={14} aria-hidden="true" />
              </Button>
            </div>

            {target ? (
              <form
                className="mt-3 border-t border-border pt-3"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (!item.callbackUrl.trim()) return
                  setPending((current) => {
                    const next = new Map(current)
                    next.set(key, { ...item, submitting: true, error: undefined })
                    return next
                  })
                  hub.submitOpenUrlCallback(
                    item.request.sessionId,
                    item.request.requestId,
                    item.callbackUrl,
                  )
                }}
              >
                <label
                  htmlFor={`browser-callback-${key}`}
                  className="block text-xs font-medium text-foreground"
                >
                  Paste the localhost callback URL
                </label>
                <div className="mt-1 text-[11px] leading-4 text-muted-foreground">
                  After login, copy the URL from your browser when it reaches localhost:
                  {target.port}
                  {target.path}.
                </div>
                <input
                  id={`browser-callback-${key}`}
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={`http://localhost:${target.port}${target.path}?code=…`}
                  value={item.callbackUrl}
                  onChange={(event) => {
                    const callbackUrl = event.target.value
                    setPending((current) => {
                      const next = new Map(current)
                      next.set(key, { ...item, callbackUrl, error: undefined })
                      return next
                    })
                  }}
                  className="mt-2 h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
                />
                {item.error && (
                  <p role="alert" className="mt-1.5 text-xs text-destructive">
                    {item.error}
                  </p>
                )}
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  className="mt-2 w-full"
                  disabled={!item.callbackUrl.trim() || item.submitting}
                >
                  {item.submitting ? 'Forwarding…' : 'Forward callback'}
                </Button>
              </form>
            ) : (
              <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
                This request did not declare a localhost callback. You can keep it pending or
                dismiss it.
              </p>
            )}
          </section>
        )
      })}
    </aside>
  )
})
