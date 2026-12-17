import { createContext, useCallback, useContext, useState } from 'react'
import { ThoughtDisclosure } from '../conversation/thought-disclosure'

/**
 * Where a thought line keeps its open state, and what it must do first
 * (POD-9063). The chat view provides the conversation's {@link ThoughtDisclosure}
 * so the choice outlives the row; `beforeToggle` stops following the end
 * (web `releaseFollow`, phone `retainPosition`) so the opened text grows below
 * a line that stays where the reader tapped it.
 */
export interface ThoughtHost {
  readonly thoughts: ThoughtDisclosure
  beforeToggle?(): void
}

export const ThoughtHostContext = createContext<ThoughtHost | null>(null)

/** Read inside an observer. Without a host (a bare row in a test or preview)
 *  the line keeps its own state. A find that lands on the thought opens it
 *  (`forceOpen`) without changing what the reader chose. */
export function useThoughtDisclosure(id: string, forceOpen = false) {
  const host = useContext(ThoughtHostContext)
  const [own] = useState(() => new ThoughtDisclosure())
  const thoughts = host?.thoughts ?? own
  const userOpen = thoughts.isOpen(id)
  const toggle = useCallback(() => {
    host?.beforeToggle?.()
    thoughts.toggle(id)
  }, [host, thoughts, id])
  return { userOpen, open: userOpen || forceOpen, toggle }
}
