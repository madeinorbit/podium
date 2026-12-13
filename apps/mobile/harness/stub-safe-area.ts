import { createContext } from 'react'

/** Harness-only: a fixed iPhone inset, so the dock pays a realistic home indicator. */
const insets = { top: 47, right: 0, bottom: 34, left: 0 }
export const SafeAreaInsetsContext = createContext(insets)
export function useSafeAreaInsets() {
  return insets
}
