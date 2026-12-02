/**
 * THE THREE FACTS THE COMPOSITION ROOT OWNS AND THE STORE CANNOT (POD-332).
 *
 * When `MobileClientValue` was deleted, every field on it moved to the shared
 * store, a published slice, or a hub read — except these three, and they are
 * here rather than in a general-purpose adapter BECAUSE they are not store
 * state:
 *
 *  - `error` is the latest error the operator is owed: the store's FATAL error
 *    (`StoreProvider`'s `onFatalError`), every engine `notices.error` — a
 *    message not sent because its session was deleted (POD-4660), a change the
 *    server refused — and the credential checks. It is a message the provider
 *    is handed, not a field it can read back off a snapshot. It is shown ONCE,
 *    by the banner the composition root mounts over every route (POD-4662),
 *    and carries its own dismissal for the same reason `notice` does.
 *  - `notice` reports storage degradation (ADR 6 D4.4's never-silent
 *    posture): a degraded SQLite store, a legacy migration that could not carry
 *    queued work across, a discarded cursor. It carries its own dismissal so a
 *    warning acknowledged on one tab stays gone on the others. All three are
 *    produced while the replica is being ASSEMBLED — before a store exists at all.
 *    Live compatibility reports share its surface, with a separate lifetime:
 *    matching peers clear a version report without clearing storage warnings.
 *  - `eraseLocalData` erases this principal's SQLite + AsyncStorage namespace.
 *    It belongs to the assembly that opened them, and sign-out must be able to
 *    call it after the store is gone.
 *
 * It is deliberately not a place to put anything else. A field that CAN be read
 * off the store or a slice belongs there — that is the whole point of the
 * deletion this module survived, and the test in `mobile-shell.test.tsx` pins
 * the membership so a fourth field is an argued change rather than a drift.
 */
import { createContext, type ReactNode, useContext } from 'react'

/**
 * How a notice reads. `warning` is the default and the danger colour: work was
 * lost, or storage cannot be trusted. `info` is a fact the user is owed but that
 * cost them nothing — a one-time refresh after an upgrade (POD-4002).
 */
export type NoticeTone = 'warning' | 'info'

export interface MobileShell {
  /** The latest error notice, or null. Rendered over every route by the
   *  composition root's banner (`MobileShellSurface`), never per screen. */
  readonly error: { readonly message: string; dismiss(): void } | null
  /** Storage degradation, migration loss or live compatibility evidence, or null. */
  readonly notice: {
    readonly message: string
    readonly tone?: NoticeTone
    readonly source?: 'compatibility'
    dismiss(): void
  } | null
  /** Default sign-out policy: erase this principal's complete local namespace. */
  eraseLocalData(): Promise<void>
}

const ShellContext = createContext<MobileShell | null>(null)

export function MobileShellProvider({
  value,
  children,
}: {
  value: MobileShell
  children: ReactNode
}) {
  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>
}

/** The composition root's own three facts. Throws outside the provider, the
 *  same fail-loud posture `useStore` takes. */
export function useMobileShell(): MobileShell {
  const value = useContext(ShellContext)
  if (!value) throw new Error('useMobileShell must be used inside MobileClientProvider')
  return value
}
