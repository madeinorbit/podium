import { type InstallerChannel, installerUrls } from '@podium/runtime/installer'
import { encodeJoin } from '@podium/runtime/join'
import { wssFrom } from '@podium/runtime/setup'
import { TRPCError } from '@trpc/server'

// The machine may be a bare distro image with neither curl nor wget. Keep this
// outer bootstrap limited to fetching install.sh; install.sh itself installs the
// complete Podium/agent prerequisite set. It downloads to a file before running
// it so a failed fetch cannot become a successful empty `curl | sh` pipeline.
const BARE_LINUX_FETCH = [
  'set -eu',
  'urls="$1"',
  'shift',
  'if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then if [ "$(id -u)" = "0" ]; then elevate=""; elif command -v sudo >/dev/null 2>&1; then elevate="sudo -n"; else echo "podium: need root or passwordless sudo to install curl" >&2; exit 1; fi; if command -v apt-get >/dev/null 2>&1; then $elevate apt-get update >/dev/null; $elevate env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl >/dev/null; elif command -v apk >/dev/null 2>&1; then $elevate apk add --no-cache ca-certificates curl >/dev/null; elif command -v dnf >/dev/null 2>&1; then $elevate dnf install -y ca-certificates curl >/dev/null; elif command -v yum >/dev/null 2>&1; then $elevate yum install -y ca-certificates curl >/dev/null; elif command -v zypper >/dev/null 2>&1; then $elevate zypper --non-interactive refresh >/dev/null; $elevate zypper --non-interactive install ca-certificates curl >/dev/null; elif command -v pacman >/dev/null 2>&1; then $elevate pacman -Sy --noconfirm ca-certificates curl >/dev/null; else echo "podium: no downloader and no supported package manager" >&2; exit 1; fi; fi',
  'tmp="${TMPDIR:-/tmp}/podium-install.$$"',
  'trap "rm -f \\"$tmp\\"" EXIT HUP INT TERM',
  'fetched=; for url in $urls; do if command -v curl >/dev/null 2>&1; then if curl -fsSL --connect-timeout 5 --max-time 10 "$url" -o "$tmp"; then fetched=1; break; fi; else if wget -T 10 -qO "$tmp" "$url"; then fetched=1; break; fi; fi; done; [ -n "$fetched" ]',
  'sh "$tmp" "$@"',
].join('; ')

/**
 * Build the ready-to-paste join command for a new machine. The outer POSIX-sh
 * bootstrap installs curl when a bare supported distro has no downloader, then
 * runs install.sh from a complete temporary file.
 * The token embeds the instance's ws-ified `publicUrl` plus a freshly-minted
 * pairing code, so a single paste joins the machine to this server.
 *
 * Throws when no `publicUrl` is configured yet (setup not finished).
 */
/**
 * The channels a join command can name. `dev` is here so a server running a hand-cut dev
 * build hands out a command that installs THAT train rather than silently redirecting the
 * new machine onto edge — the paste is the whole point, and a paste you have to edit is a
 * paste that gets edited wrong.
 */
export type JoinReleaseChannel = InstallerChannel

export function buildJoinCommand(p: {
  publicUrl?: string
  pairCode: string
  workspaceId?: string
  podiumManaged?: boolean
  name?: string
  channel?: JoinReleaseChannel
  /** An immutable deployment's matching bootstrap; no public-release fallback. */
  installerUrl?: string
}): string {
  if (!p.publicUrl) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'No public URL configured yet — finish setup (networking step) first.',
    })
  }
  const token = encodeJoin({
    v: 1,
    serverUrl: wssFrom(p.publicUrl),
    pairCode: p.pairCode,
    ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}),
    ...(p.podiumManaged !== undefined ? { podiumManaged: p.podiumManaged } : {}),
    ...(p.name ? { name: p.name } : {}),
  })
  const channel = p.channel ?? 'stable'
  const mode = p.podiumManaged === false ? '--shared' : '--managed'
  return (
    "sh -c '" +
    BARE_LINUX_FETCH +
    "' sh " +
    '"' +
    (p.installerUrl ?? installerUrls(channel).join(' ')) +
    '"' +
    ' --channel ' +
    channel +
    ' --agents codex,claude-code,grok ' +
    mode +
    ' --join ' +
    token
  )
}
