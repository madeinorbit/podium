import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react'

const DisclosureContext = createContext<{
  open: ReadonlySet<string>
  setOpen: (key: string, open: boolean) => void
} | null>(null)

/** Explicit reader state survives cell recycling, scoped to this transcript. */
export function WorkRunDisclosures({
  children,
  identity,
}: {
  children: ReactNode
  identity: unknown
}) {
  const [held, setOpenKeys] = useState(() => ({ identity, open: new Set<string>() }))
  const empty = useMemo(() => ({ identity, open: new Set<string>() }), [identity])
  const open = held.identity === identity ? held.open : empty.open
  const setOpen = useCallback(
    (key: string, value: boolean) => {
      setOpenKeys((previous) => {
        const current = previous.identity === identity ? previous.open : empty.open
        if (current.has(key) === value) return previous
        const next = new Set(current)
        if (value) next.add(key)
        else next.delete(key)
        return { identity, open: next }
      })
    },
    [empty, identity],
  )
  const value = useMemo(() => ({ open, setOpen }), [open, setOpen])
  return <DisclosureContext value={value}>{children}</DisclosureContext>
}

export function useWorkRunDisclosure(key: string) {
  const context = useContext(DisclosureContext)
  const [localOpen, setLocalOpen] = useState(false)
  const open = context ? context.open.has(key) : localOpen
  const setOpen = useCallback(
    (value: boolean) => {
      if (context) context.setOpen(key, value)
      else setLocalOpen(value)
    },
    [context, key],
  )
  return [open, setOpen] as const
}
