// apps/server/src/file-artifact-route.ts
import {
  type ArtifactId,
  asArtifactId,
  asIssueId,
  type IssueId,
  type WorkspaceId,
} from '@podium/model'
import { canonicalAssetType } from '@podium/protocol'
import type { Context, Hono } from 'hono'
import {
  ARTIFACT_ROOT_SEGMENT,
  artifactOwnSource,
  artifactPage,
  artifactPagePolicy,
  artifactStylesheet,
  artifactViewProblem,
  rootCandidates,
} from './artifact-view-page'
import { parseByteRange, type ResolvedByteRange, resolveByteRange } from './http-byte-range'
import type { ArtifactStream } from './modules/issues/artifact-store'
import {
  mintArtifactViewToken,
  verifyArtifactViewToken,
} from './modules/issues/artifact-view-token'
import { downloadName, isInertType, rawFileHeaders } from './raw-file-headers'
import type { ServerMode } from './server-mode'
import { artifactPathNamesBoundWorkspace, boundWorkspaceOf, routedPath } from './workspace-edge'

const MAX_RANGE_BYTES = 10 * 1024 * 1024
/** A stylesheet is rewritten whole; a larger one is sent as it is. */
const MAX_REWRITTEN_CSS_BYTES = 4 * 1024 * 1024

const ARTIFACT_VIEW_PREFIX = '/files/view/workspace/'

/** Whether the path's own token is its credential, so no member sign-in guards it. */
export const isArtifactViewPath = (request: Request): boolean =>
  routedPath(request).startsWith('/files/view/')

/** The store face the route needs (IssueArtifactStore, structurally). */
export interface ArtifactStreamReader {
  readStream(
    issueId: IssueId,
    artifactId: ArtifactId,
    relPath: string,
    range?: { offset: number; length: number },
  ): Promise<ArtifactStream | null>
}

/**
 * The artifact store of the bound workspace, built for one request (the server builds it from the
 * request's data composition, POD-8091); undefined for a workspace it has none for.
 */
export type WorkspaceArtifacts = (
  workspaceId: WorkspaceId,
  request: Request,
) => ArtifactStreamReader | undefined

/** The bound workspace's key of artifact view tokens (modules/issues/artifact-view-token.ts). */
export type ArtifactViewKey = (request: Request) => Promise<Buffer>

/** How a request is tied to a workspace (POD-6963 design 2.7). */
export interface RequestWorkspaceBinding {
  /** The workspace whose store serves the request. Never derived from the path. */
  readonly bound: (c: Context) => WorkspaceId
  /** Whether the request may name `segment` in `/files/artifact/workspace/<segment>/`. */
  readonly mayName: (c: Context, segment: string) => boolean
}

/**
 * THE EDGE'S BINDING (POD-7309): the store is the bound workspace's
 * (workspace-edge.ts), whatever the path says.
 *
 * On hosted the path segment is a selector the edge already read, so it names
 * the bound workspace by id or by a slug the edge resolved to it, or the request
 * was refused; checking it again here keeps the route closed on its own. A
 * self-hosted server reads no selector and binds its one workspace, so any
 * segment is accepted.
 */
export function edgeWorkspaceBinding(mode: ServerMode): RequestWorkspaceBinding {
  return {
    bound: (c) => boundWorkspaceOf(c.req.raw),
    mayName: (c, segment) =>
      mode === 'self-hosted' || artifactPathNamesBoundWorkspace(c.req.raw, segment),
  }
}

/** The request path's decoded segments from `start`, joined; undefined when one is malformed. */
function memberPath(c: Context, start: number, count?: number): string | undefined {
  const segments = c.req.path
    .split('/')
    .filter(Boolean)
    .slice(start, count === undefined ? undefined : start + count)
    .map(decodeSegment)
  return segments.some((segment) => segment === undefined) ? undefined : segments.join('/')
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

/** Release a store body the route will not send. */
function discard(body: ReadableStream<Uint8Array>): void {
  void body.cancel().catch(() => {})
}

/**
 * Serve permanent-store artifact snapshots (#441):
 * GET /files/artifact/<issueId>/<artifactId>/<relpath...>. Path-style so a
 * bundle's HTML entry resolves relative src/href to sibling files. Server-local
 * read — no daemon round-trip, works with the owning machine offline. Auth
 * matches the rest of /files/* (clientAuthGuard in server.ts). Content is
 * immutable under a given artifactId (re-add mints a new id), hence the
 * immutable cache-control.
 *
 * Bytes are streamed from the bound workspace's blob store (POD-6963 design
 * 2.7, F1): a full read and a range are each one store `get`, and nothing is
 * buffered whole. A suffix range first reads one byte to learn the size.
 *
 * `?view=link` answers a member with the address the artifact is OPENED at, in the viewer's
 * frame or in any browser (POD-9493): `/files/view/workspace/<workspace>/<token>/<relpath>`, whose token
 * is its credential and which serves HTML ready to run ({@link artifactPage}).
 */
export function registerArtifactRoute(
  app: Hono,
  artifactsOf: WorkspaceArtifacts,
  binding: RequestWorkspaceBinding,
  viewKeyOf: ArtifactViewKey,
  allowedOrigins?: ReadonlySet<string>,
): void {
  const serve = async (c: Context, relStart: number): Promise<Response> => {
    const issueId = c.req.param('issueId')
    const artifactId = c.req.param('artifactId')
    if (!issueId || !artifactId) return c.text('bad request', 400)
    // Hono decodes route params; an undecodable one reaches the seam raw.
    const pathWorkspace = c.req.param('workspace')
    if (pathWorkspace !== undefined && !binding.mayName(c, pathWorkspace)) {
      return c.text('not found', 404)
    }
    const store = artifactsOf(binding.bound(c), c.req.raw)
    if (!store) return c.text('not found', 404)
    // The workspace path segment is routing metadata, not part of the bundle.
    // Keeping it before the issue/artifact ids means relative browser requests
    // inherit it when an artifact HTML entry refers to a sibling asset.
    const rel = memberPath(c, relStart)
    if (!rel) return c.text('bad request', 400)
    const artifact = { issueId: asIssueId(issueId), artifactId: asArtifactId(artifactId) }
    if (c.req.query('view') === 'link') {
      const workspaceId = binding.bound(c)
      const { token, expiresAt } = mintArtifactViewToken(
        await viewKeyOf(c.req.raw),
        workspaceId,
        artifact,
        Date.now(),
      )
      const path = rel.split('/').map(encodeURIComponent).join('/')
      return c.json(
        {
          path: `${ARTIFACT_VIEW_PREFIX}${encodeURIComponent(workspaceId)}/${token}/${path}`,
          expiresAt,
        },
        200,
        { 'cache-control': 'no-store' },
      )
    }
    return await send(c, store, artifact, rel)
  }

  /** The bytes of one member, whole or by range. `view`: for an artifact page. */
  const send = async (
    c: Context,
    store: ArtifactStreamReader,
    artifact: { issueId: IssueId; artifactId: ArtifactId },
    rel: string,
    view?: (response: { stream: ArtifactStream; ranged: boolean }) => Promise<{
      body: ReadableStream<Uint8Array>
      headers: Record<string, string>
      rewritten: boolean
    }>,
  ): Promise<Response> => {
    const requestedRange = parseByteRange(c.req.header('range'))
    if (requestedRange === 'invalid') return c.body(null, 416)
    const read = (range?: { offset: number; length: number }) =>
      store.readStream(artifact.issueId, artifact.artifactId, rel, range)

    let range: ResolvedByteRange | null = null
    let r: ArtifactStream | null
    if (requestedRange?.kind === 'suffix') {
      const probe = await read({ offset: 0, length: 1 })
      if (!probe) return c.text('not found', 404)
      discard(probe.body)
      const resolved = resolveByteRange(requestedRange, probe.size, MAX_RANGE_BYTES)
      if (resolved === 'unsatisfiable') {
        return c.body(null, 416, { 'content-range': `bytes */${probe.size}` })
      }
      range = resolved
      r = await read({ offset: range.offset, length: range.length })
    } else if (requestedRange) {
      // The store clips the range to the member, so one read serves it: its
      // length is the resolved length whenever the start is inside the member.
      r = await read({
        offset: requestedRange.start,
        length:
          requestedRange.end === undefined
            ? MAX_RANGE_BYTES
            : Math.min(requestedRange.end - requestedRange.start + 1, MAX_RANGE_BYTES),
      })
      if (!r) return c.text('not found', 404)
      const resolved = resolveByteRange(requestedRange, r.size, MAX_RANGE_BYTES)
      if (resolved === 'unsatisfiable') {
        discard(r.body)
        return c.body(null, 416, { 'content-range': `bytes */${r.size}` })
      }
      range = resolved
    } else {
      r = await read()
    }
    if (!r) return c.text('not found', 404)
    if (range && range.end >= r.size) {
      // The member changed size between the probe and the read; under an
      // immutable artifact id that is only a vanished member.
      discard(r.body)
      return c.body(null, 416, { 'content-range': `bytes */${r.size}` })
    }
    if (
      c.req.query('preview') === 'pdf' &&
      canonicalAssetType(r.contentType) !== 'application/pdf'
    ) {
      discard(r.body)
      return c.text('This file cannot be previewed as a PDF.', 415)
    }
    const viewed = await view?.({ stream: r, ranged: range !== null })
    if (viewed?.rewritten) return c.body(viewed.body, 200, viewed.headers)
    const responseHeaders = {
      ...(viewed?.headers ??
        rawFileHeaders({
          contentType: r.contentType,
          cacheControl: 'private, max-age=31536000, immutable',
          download: downloadName(c.req.query('download'), rel),
          allowedOrigins,
        })),
      'accept-ranges': 'bytes',
      ...(range
        ? {
            'content-range': `bytes ${range.offset}-${range.end}/${r.size}`,
            'content-length': String(range.length),
          }
        : { 'content-length': String(r.size) }),
    }
    return c.body(r.body, range ? 206 : 200, responseHeaders)
  }

  /** One file of an artifact page: `/files/view/workspace/<workspace>/<token>/<path>`. */
  const serveView = async (c: Context): Promise<Response> => {
    const workspace = c.req.param('workspace') ?? ''
    const token = c.req.param('token') ?? ''
    const problem = (status: 404 | 410) =>
      c.html(artifactViewProblem(status === 410 ? 'expired' : 'missing'), status, {
        'cache-control': 'no-store',
        'content-security-policy': 'sandbox',
        'access-control-allow-origin': '*',
      })
    const workspaceId = binding.bound(c)
    // The token is signed for the workspace by id; only that spelling is ever minted.
    if (workspace !== workspaceId) return problem(404)
    const checked = verifyArtifactViewToken(
      await viewKeyOf(c.req.raw),
      workspaceId,
      token,
      Date.now(),
    )
    if (!checked.ok) return problem(checked.reason === 'expired' ? 410 : 404)
    const store = artifactsOf(workspaceId, c.req.raw)
    if (!store) return problem(404)
    const base = `${ARTIFACT_VIEW_PREFIX}${encodeURIComponent(workspaceId)}/${token}/`
    const ownSource = artifactOwnSource(c.req.header('host'), base)
    let rel = memberPath(c, 5)
    if (rel === undefined) return problem(404)
    // A folder is its index page, as on any web server.
    const folderAsked = rel === '' || c.req.path.endsWith('/')
    if (folderAsked) rel = rel ? `${rel}/index.html` : 'index.html'
    // A root-absolute address of a page: `_root/-<folder of the page>/<address>`.
    let folder: string | undefined
    let candidates = [rel]
    const [first, from, ...rest] = rel.split('/')
    if (first === ARTIFACT_ROOT_SEGMENT && from?.startsWith('-')) {
      const page = memberPath(c, 6, 1)
      if (page === undefined) return problem(404)
      folder = page.slice(1)
      candidates = rootCandidates(folder, rest.join('/'))
    }
    for (const member of candidates) {
      const response = await send(c, store, checked.claims, member, async ({ stream, ranged }) => {
        const type = canonicalAssetType(stream.contentType)
        const own = folder ?? member.split('/').slice(0, -1).join('/')
        const headers: Record<string, string> = {
          'content-type': type ?? 'application/octet-stream',
          'x-content-type-options': 'nosniff',
          ...(isInertType(type)
            ? {}
            : { 'content-security-policy': artifactPagePolicy(ownSource) }),
          // The address is the credential, and the page's opaque origin sends `Origin: null`.
          'access-control-allow-origin': '*',
          'referrer-policy': 'strict-origin',
          'cache-control': 'private, max-age=86400',
        }
        if (!ranged && type === 'text/html; charset=utf-8')
          return {
            body: artifactPage(stream.body, base, own, ownSource),
            headers: { ...headers, 'cache-control': 'private, no-cache' },
            rewritten: true,
          }
        if (
          !ranged &&
          type === 'text/css; charset=utf-8' &&
          stream.size <= MAX_REWRITTEN_CSS_BYTES
        ) {
          const css = artifactStylesheet(await new Response(stream.body).text(), base, own)
          return { body: new Response(css).body ?? stream.body, headers, rewritten: true }
        }
        return { body: stream.body, headers, rewritten: false }
      })
      if (response.status !== 404) return response
    }
    return problem(404)
  }

  // This path form is deliberately a prefix rather than a query parameter:
  // relative URLs inside an opened artifact HTML document retain the workspace
  // identity automatically. The workspace edge reads the same segment as a
  // workspace selector before this local route or authentication can run;
  // `binding.mayName` decides whether this server answers for it.
  app.get('/files/view/workspace/:workspace/:token/*', serveView)
  app.get('/files/artifact/workspace/:workspace/:issueId/:artifactId/*', (c) => serve(c, 6))
  app.get('/files/artifact/:issueId/:artifactId/*', (c) => serve(c, 4))
}
