/**
 * A LIVE DIAL AT THE BARE ORIGIN OF A HOSTED DEPLOYMENT (POD-9106; design "Direct machine
 * connections", POD-9105, section 9).
 *
 * Client apps and daemons of this release dial a live path at the base the live directory
 * answered (`/live/<slot>/…`). A dial to a bare `/client`, `/daemon` or `/machine` on the public
 * origin is an older build's: the front sends it to an api process, which holds nothing live
 * and answers with the existing "update required" refusal. A daemon reads the 426 as a wire
 * mismatch and runs its own update (`apps/daemon/src/self-update.ts`) from this server's
 * `/updates/daemon/` feed; that is the only support an old daemon gets.
 */
import { CLIENT_UPDATE_REQUIRED, LIVE_WHERE_PATH } from '@podium/protocol'
import { daemonWireSupportForMode, wireWindowRefusalBody } from '../gateway/client-upgrade'

/** The bare live paths an api process answers this way. */
const BARE_LIVE_PATHS: ReadonlySet<string> = new Set(['/client', '/daemon', '/machine'])

/** The answer to a bare live dial on a hosted api process, or undefined for any other path. */
export function bareLiveDialAnswer(
  path: string,
  daemonInstallerUrl: string | undefined,
): Response | undefined {
  if (!BARE_LIVE_PATHS.has(path)) return undefined
  if (path === '/client')
    return new Response(
      JSON.stringify({
        error: CLIENT_UPDATE_REQUIRED,
        message: `This app is older than the server: reload it. Live connections go through ${LIVE_WHERE_PATH}.`,
      }),
      { status: 426, headers: { 'content-type': 'application/json', connection: 'close' } },
    )
  const window = wireWindowRefusalBody(daemonWireSupportForMode('hosted'))
  if (daemonInstallerUrl === undefined)
    return new Response(window, {
      status: 426,
      headers: { 'content-type': 'text/plain; charset=utf-8', connection: 'close' },
    })
  return new Response(
    `Update required: install the daemon matching this server from ${daemonInstallerUrl}, then rejoin this workspace.\n${window}`,
    {
      status: 426,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        connection: 'close',
        link: `<${daemonInstallerUrl}>; rel="update"`,
      },
    },
  )
}
