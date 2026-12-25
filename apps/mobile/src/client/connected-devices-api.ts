import { DeviceSignInsResponse, type DeviceSignInView } from '@podium/protocol'
import { fetchMobileTransport } from './trpc'

/** End one of the caller's other sign-ins; the server closes its connection. */
export async function revokeConnectedDevice(
  httpOrigin: string,
  bearer: string | null,
  id: string,
  fetcher: typeof fetchMobileTransport = fetchMobileTransport,
): Promise<void> {
  const response = await fetcher(
    `${httpOrigin.replace(/\/+$/, '')}/auth/client-sessions/revoke`,
    {
      method: 'POST',
      cache: 'no-store',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    },
    bearer,
  )
  if (!response.ok) throw new Error(`device sign-out failed: ${response.status}`)
}

/**
 * Read the existing per-user device inventory. The server returns public
 * session metadata only; credentials and token hashes never leave it.
 */
export async function readConnectedDevices(
  httpOrigin: string,
  bearer: string | null,
  fetcher: typeof fetchMobileTransport = fetchMobileTransport,
): Promise<DeviceSignInView[]> {
  const response = await fetcher(
    `${httpOrigin.replace(/\/+$/, '')}/auth/client-sessions`,
    { cache: 'no-store', headers: { accept: 'application/json' } },
    bearer,
  )
  if (!response.ok) throw new Error(`device inventory failed: ${response.status}`)
  return DeviceSignInsResponse.parse(await response.json()).signIns
}
