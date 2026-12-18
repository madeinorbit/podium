import { createContext, useContext } from 'react'

/**
 * SWITCH THIS PANEL TO THE SESSION'S TERMINAL (POD-9065).
 *
 * The panel that hosts a chat provides it when its Chat/CLI switch is offered;
 * absent everywhere else (no terminal to switch to). A question card uses it as
 * the way out when the agent's menu cannot be answered from chat yet: the native
 * menu in the terminal always can be.
 */
export const OpenTerminalContext = createContext<(() => void) | undefined>(undefined)

export const useOpenTerminal = (): (() => void) | undefined => useContext(OpenTerminalContext)
