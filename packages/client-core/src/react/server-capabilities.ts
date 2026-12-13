import type { ClientServerCapabilities } from '@podium/model'
import { createContext, useContext } from 'react'

/** Older installations predate the public capability projection. */
export const legacyServerCapabilities: ClientServerCapabilities = {
  hosted: false,
  serverUpdates: true,
  serverTransfer: true,
  setupRoutes: true,
  hostSignIn: true,
  hostMachine: true,
}

/** A cached workspace may open before the server answers. Offer no host controls yet. */
export const offlineServerCapabilities: ClientServerCapabilities = {
  hosted: false,
  serverUpdates: false,
  serverTransfer: false,
  setupRoutes: false,
  hostSignIn: false,
  hostMachine: false,
}

export const ServerCapabilitiesContext = createContext(legacyServerCapabilities)

export function useServerCapabilities(): ClientServerCapabilities {
  return useContext(ServerCapabilitiesContext)
}
