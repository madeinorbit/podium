import { useRequestClient } from '@podium/client-core/react'
import type { MachineId } from '@podium/model'
import { useEffect, useMemo } from 'react'
import type { Trpc } from '@/app/trpc'
import { FileMentionView } from '../search-views'
import type { AtOption } from './at-mention'

export function useFileMentions({
  query,
  root,
  machineId,
  enabled = true,
  limit = 6,
  debounceMs = 120,
}: {
  /** The text after the `@`, or null when no mention is open. */
  query: string | null
  root: string | undefined
  machineId?: MachineId | undefined
  enabled?: boolean
  limit?: number
  debounceMs?: number
}): AtOption[] {
  const trpc = useRequestClient<Trpc>()
  const view = useMemo(() => new FileMentionView(trpc), [trpc])
  useEffect(() => {
    if (!enabled || !query || !root || root === '/') {
      view.close()
      return
    }
    view.prepare()
    const timer = setTimeout(() => {
      void view.search({ root, query, limit, ...(machineId ? { machineId } : {}) })
    }, debounceMs)
    return () => {
      clearTimeout(timer)
      view.cancel()
    }
  }, [view, query, root, machineId, enabled, limit, debounceMs])
  useEffect(() => () => view.close(), [view])
  return view.options
}
