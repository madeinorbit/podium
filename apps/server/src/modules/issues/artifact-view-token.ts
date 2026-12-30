/**
 * THE ARTIFACT VIEW TOKEN (POD-9493): the credential in the address of an artifact page.
 *
 *     av1.<base64url of {"i":issue,"a":artifact,"e":expiry ms}>.<base64url HMAC-SHA256>
 *
 * An artifact page runs in a sandbox with an opaque origin, and often in a browser that never
 * signed in to Podium, so a cookie cannot open its files. The token stands in the PATH instead:
 * every relative address of the page (a script, a style, the next page) carries it by itself.
 *
 * It reads one immutable artifact snapshot and nothing else. The HMAC is over this file's own
 * domain string, the workspace id and the payload, under the workspace's internal token key;
 * the domain string keeps it apart from a machine's upload token under the same key.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { type ArtifactId, asArtifactId, asIssueId, type IssueId } from '@podium/model'

const DOMAIN = 'podium.artifact-view-token.v1'
const PREFIX = 'av1'

/** Tokens minted within one window are equal, so a page opened again keeps its address. */
const WINDOW_MS = 12 * 60 * 60_000
/** The longest life of a token: the rest of its window and one whole window. */
export const ARTIFACT_VIEW_TOKEN_MAX_MS = 2 * WINDOW_MS

export interface ArtifactViewClaims {
  readonly issueId: IssueId
  readonly artifactId: ArtifactId
  /** Epoch ms after which the token is refused. */
  readonly expiresAt: number
}

function sign(key: Buffer, workspaceId: string, payload: string): string {
  return createHmac('sha256', key)
    .update(`${DOMAIN}\0${workspaceId}\0${payload}`, 'utf8')
    .digest('base64url')
}

/** A token for one artifact, good for at least 12 and at most 24 hours. */
export function mintArtifactViewToken(
  key: Buffer,
  workspaceId: string,
  artifact: { issueId: IssueId; artifactId: ArtifactId },
  now: number,
): { token: string; expiresAt: number } {
  const expiresAt = (Math.floor(now / WINDOW_MS) + 2) * WINDOW_MS
  const payload = Buffer.from(
    JSON.stringify({ i: artifact.issueId, a: artifact.artifactId, e: expiresAt }),
    'utf8',
  ).toString('base64url')
  return { token: `${PREFIX}.${payload}.${sign(key, workspaceId, payload)}`, expiresAt }
}

/** What a token of `workspaceId` opens at `now`, or why it opens nothing. */
export function verifyArtifactViewToken(
  key: Buffer,
  workspaceId: string,
  token: string,
  now: number,
): { ok: true; claims: ArtifactViewClaims } | { ok: false; reason: 'invalid' | 'expired' } {
  const [prefix, payload, sig, ...rest] = token.split('.')
  if (prefix !== PREFIX || !payload || !sig || rest.length > 0)
    return { ok: false, reason: 'invalid' }
  const expected = Buffer.from(sign(key, workspaceId, payload), 'utf8')
  const given = Buffer.from(sig, 'utf8')
  if (expected.length !== given.length || !timingSafeEqual(expected, given))
    return { ok: false, reason: 'invalid' }
  // Signed by this server, so the payload is the one `mintArtifactViewToken` wrote.
  const { i, a, e } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    i: string
    a: string
    e: number
  }
  if (e <= now) return { ok: false, reason: 'expired' }
  return {
    ok: true,
    claims: { issueId: asIssueId(i), artifactId: asArtifactId(a), expiresAt: e },
  }
}
