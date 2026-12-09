import { searchMachineFiles } from '@podium/client-core/file-search'
// Frozen legacy owner for the before/after fixture proof; never imported by product code.

import { useRequestClient } from '@podium/client-core/react'
import type { MachineId } from '@podium/model'
import { useEffect, useRef, useState } from 'react'
import type { AtOption } from '../../lib/at-mention/at-mention'
import { fileMentions } from '../../lib/at-mention/mention-sources'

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
  const trpc = useRequestClient<import('@/app/trpc').Trpc>()
  const [options, setOptions] = useState<AtOption[]>([])
  const seq = useRef(0)

  useEffect(() => {
    // A bare `@` offers no files. With nothing typed there is no such thing as a
    // relevant path — the shallowest six files in a repository are `LICENSE` and
    // friends, which is noise sitting on top of the issues, which ARE meaningful
    // unqueried (the ones touched most recently). One character in, files earn
    // their place.
    const active = enabled && !!query && !!root && root !== '/'
    if (!active) {
      setOptions([])
      return
    }
    const mySeq = ++seq.current
    const timer = setTimeout(() => {
      searchMachineFiles(trpc, { root, query, limit, ...(machineId ? { machineId } : {}) })
        .then((result) => {
          if (seq.current === mySeq) setOptions(fileMentions(result.paths))
        })
        // A picker is a convenience: a checkout that cannot be read (offline
        // machine, not a git repository) offers no file rows and says nothing.
        // The issue rows beside them are unaffected.
        .catch(() => {
          if (seq.current === mySeq) setOptions([])
        })
    }, debounceMs)
    return () => clearTimeout(timer)
  }, [trpc, query, root, machineId, enabled, limit, debounceMs])

  return options
}
