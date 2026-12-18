/**
 * A TEST'S LIVE DIAL WITH ITS CONNECT TOKEN (POD-9106). A machine process refuses a live dial
 * (`/client`, `/daemon`, `/machine`, `/desktop-stream/…`) without a token. A client app or
 * daemon gets one from `GET /live/where`; a test that dials a started server directly mints it
 * here with the hermetic environment's key (test-hermetic-env.ts), for the self-hosted slot and
 * workspace unless it names others. Any other URL (`/feed`, a page) comes back as it was. The
 * directory and the token check have their own tests (live-directory/*.test.ts).
 */
import { CONNECT_TOKEN_QUERY, SELF_HOSTED_SLOT } from '@podium/protocol'
import {
  connectKeysFromEnv,
  mintConnectToken,
  useOfLivePath,
} from '../live-directory/connect-token'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'

export function liveDial(
  url: string | URL,
  options: { readonly slot?: string; readonly workspaceId?: string } = {},
): string {
  const target = new URL(url)
  const use = useOfLivePath(target.pathname)
  if (use === undefined || target.searchParams.has(CONNECT_TOKEN_QUERY)) return target.toString()
  const keys = connectKeysFromEnv(process.env)
  if (keys === undefined)
    throw new Error('no PODIUM_LIVE_CONNECT_KEY: test-hermetic-env.ts sets one for every test')
  const { token } = mintConnectToken(
    keys,
    {
      workspaceId: options.workspaceId ?? SELF_HOSTED_WORKSPACE_ID,
      slot: options.slot ?? SELF_HOSTED_SLOT,
      principal: { kind: 'member', id: 'test' },
      use,
    },
    Date.now(),
  )
  target.searchParams.set(CONNECT_TOKEN_QUERY, token)
  return target.toString()
}
