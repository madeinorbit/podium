import { createContext, useContext } from 'react'

/**
 * How a question card opens its session's terminal (POD-9065), the phone's
 * mirror of the web's `features/chat/open-terminal.ts`. A surface that can show
 * the session's terminal provides it; without one the card only names the
 * terminal as where the menu can be answered.
 */
export const OpenTerminalContext = createContext<(() => void) | undefined>(undefined)

export function useOpenTerminal(): (() => void) | undefined {
  return useContext(OpenTerminalContext)
}
