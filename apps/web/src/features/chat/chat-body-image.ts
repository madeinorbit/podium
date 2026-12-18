/**
 * A STORED IMAGE'S BYTES IN THE BROWSER (POD-9064).
 *
 * An image's preview and the image itself are bodies the api role serves
 * (`/files/chat-body/<session>/<sha256>[/preview]`). An `<img src>` cannot carry the hosted
 * workspace's header, so both are fetched with {@link workspaceFetch} and shown from a blob URL.
 * A body never changes (its name is its hash), so a loaded URL is kept for the page's life, at
 * most {@link KEPT} of them; a remount shows it at once.
 *
 * A body on its way (`404 pending`) is asked for again while the view shows it. `none`: the image
 * has no preview. `lost`: it will not come.
 */
import { pendingRetryMs } from '@podium/client-core/values'
import { useEffect, useState } from 'react'
import { workspaceFetch } from '@/lib/workspace-request'

export type ChatBodyImageState =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly url: string }
  | { readonly state: 'none' }
  | { readonly state: 'lost' }

/** Loaded blob URLs kept for the page's life; the oldest is let go past this. */
const KEPT = 300
const loaded = new Map<string, string>()

/** Load one body as a blob URL. `pending` while the server has not got it yet. */
export async function loadChatBodyImage(
  url: string,
  fetcher: typeof fetch = workspaceFetch,
): Promise<ChatBodyImageState | { readonly state: 'pending' }> {
  const kept = loaded.get(url)
  if (kept) return { state: 'ready', url: kept }
  let response: Response
  try {
    response = await fetcher(url, { credentials: 'include' })
  } catch {
    return { state: 'pending' }
  }
  if (response.ok) {
    const blobUrl = URL.createObjectURL(await response.blob())
    loaded.set(url, blobUrl)
    if (loaded.size > KEPT) {
      const [oldest, oldUrl] = loaded.entries().next().value ?? []
      if (oldest !== undefined && oldUrl !== undefined) {
        loaded.delete(oldest)
        URL.revokeObjectURL(oldUrl)
      }
    }
    return { state: 'ready', url: blobUrl }
  }
  const body = (await response.json().catch(() => undefined)) as { state?: string } | undefined
  if (response.status === 404 && body?.state === 'none') return { state: 'none' }
  if (response.status === 410) return { state: 'lost' }
  return { state: 'pending' }
}

/** The blob URL of a body once loaded, asked for again while it is on its way. */
export function useChatBodyImage(
  url: string | undefined,
  fetcher?: typeof fetch,
): ChatBodyImageState {
  const [state, setState] = useState<ChatBodyImageState>(() => {
    const kept = url ? loaded.get(url) : undefined
    return kept ? { state: 'ready', url: kept } : { state: 'loading' }
  })
  useEffect(() => {
    if (!url) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const attempt = async (n: number): Promise<void> => {
      const found = await loadChatBodyImage(url, fetcher)
      if (!alive) return
      if (found.state === 'pending') {
        timer = setTimeout(() => void attempt(n + 1), pendingRetryMs(n))
        return
      }
      setState((now) =>
        now.state === found.state &&
        (now as { url?: string }).url === (found as { url?: string }).url
          ? now
          : found,
      )
    }
    void attempt(0)
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [url, fetcher])
  return state
}

/** The image itself, for the lightbox: its blob URL, or undefined when it will not come. */
export async function loadFullChatImage(
  url: string,
  fetcher?: typeof fetch,
): Promise<string | undefined> {
  for (let n = 0; n < 6; n++) {
    const found = await loadChatBodyImage(url, fetcher)
    if (found.state === 'ready') return found.url
    if (found.state !== 'pending') return undefined
    await new Promise((resolve) => setTimeout(resolve, pendingRetryMs(n)))
  }
  return undefined
}

/** A body's blob URL if it is loaded already. */
export function loadedChatBodyImage(url: string): string | undefined {
  return loaded.get(url)
}
