import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  contextFromTranscript,
  declaredValue,
  discoveryRoots,
  type HarnessAccountScope,
  type HarnessTranscript,
  harnessKindForResumeKind,
  manifestFor,
  resolveWithinRoots,
  withHomeScope,
} from '@podium/harness'
import {
  fileChainSource,
  type SliceResult,
  type TranscriptAnnotationStore,
  type TranscriptSource,
  transcriptAnnotationStore,
  transcriptChainPathsFromGrammar,
  transcriptSourceFromGrammar,
  withTranscriptAnnotations,
} from '@podium/harness/store'
import { createLogger } from '@podium/logger'
import type { AgentKind, SessionId } from '@podium/model'
import { fitTranscriptPage, MACHINE_QUERY_KINDS, type TranscriptPage } from '@podium/protocol'
import {
  admitContextReadResult,
  type ContextReadResult,
  contextReadFailure,
} from '@podium/protocol/daemon'
import { stateDir } from '@podium/runtime/config'
import { withoutFullOutput } from '../chat-bodies/capture'
import { managementAccountFor, resolveManagementAccount } from '../harness-management.js'
import { QueryFailure, type QueryRunContext, registerQueryKind } from '../machine-queries/kinds'
import { sessionHomeFor } from '../session-harness-context'
import type { DaemonContext } from './context'

const log = createLogger('daemon:transcripts')

/** Retained native archive service, independent of runtime handles, bridges and
 * process inventory. Keep this boundary when removing legacy session control.
 * Ownership and server lake integration: docs/architecture/transcript-archive.md.
 * It names the account a read is for (POD-6534); the machine queries answer it. */
export type TranscriptArchiveContext = Pick<
  DaemonContext,
  'homeDir' | 'accountHome' | 'harnessRuntime'
> &
  Partial<Pick<DaemonContext, 'access' | 'homes'>>

/** What a transcript read needs to name the account (POD-6534). */
export type TranscriptAccountContext = TranscriptArchiveContext

/**
 * Resolve a session's TRUE harness for the transcript-source layer, which routes
 * on `agentKind` alone. A session's real harness can hide behind its `resume.kind`
 * — e.g. a shell that the server later reclassifies, or a kind the server didn't
 * stamp precisely — so prefer the resume kind when it names a known harness; this
 * closes the mis-route gap where an opencode/grok/codex/cursor session arrived
 * with a generic `agentKind` and got read as the wrong source (empty chat). Falls
 * back to `agentKind` when the resume kind is absent or unrecognized. The
 * mapping is the adapter registry's (each adapter declares its resumeKind) —
 * not a hand-kept switch that a new harness could silently miss.
 */
export function normalizeAgentKind(agentKind: AgentKind, resumeKind?: string): AgentKind {
  return (resumeKind !== undefined ? harnessKindForResumeKind(resumeKind) : undefined) ?? agentKind
}

const annotationStores = new Map<string, TranscriptAnnotationStore>()

/**
 * The daemon's one annotation log (POD-6258): items a driver saw live that its
 * harness does not keep. Drivers append; {@link sourceForRead} weaves them into
 * every read, whatever the harness. Per state dir, so separate instances on one
 * machine keep separate logs.
 */
export function transcriptAnnotations(): TranscriptAnnotationStore {
  const dir = join(stateDir(), 'transcript-annotations')
  let store = annotationStores.get(dir)
  if (!store) {
    store = transcriptAnnotationStore(dir)
    annotationStores.set(dir, store)
  }
  return store
}

// Build a TranscriptSource for the session named by a transcript-read request.
// The factory routes on the TRUE harness (normalizeAgentKind, since a session's
// real harness can hide behind resume.kind) and resolves the file chain / DB
// session from cwd + resume value through the harness's adapter transcript
// section — the Store takes that grammar as its parameter (POD-4471).
// Centralizes the per-read source resolution so both the on-demand read and
// the reattach re-seed share one path. Unknown kinds (including 'shell') and
// harnesses whose transcript support is declared unsupported read as an empty
// file-chain source, matching the pre-registry behavior — the session still
// runs, it just has no readable history.
export async function sourceForRead(
  ctx: TranscriptAccountContext,
  msg: {
    sessionId: SessionId
    agentKind: AgentKind
    cwd: string
    resume?: { kind: string; value: string }
    pathHint?: string
  },
): Promise<TranscriptSource> {
  const resolved = await grammarForRead(ctx, msg)
  if (!resolved) return fileChainSource([], () => [])
  const annotations = transcriptAnnotations()
  const source = await transcriptSourceFromGrammar(resolved.grammar, resolved.input)
  return withTranscriptAnnotations(source, () => annotations.read(msg.sessionId))
}

type TranscriptReadAddress = Parameters<typeof sourceForRead>[1]

/** The harness grammar and source input for a read; undefined when there is
 * nothing to read (no transcript support, or no account home to name). */
async function grammarForRead(
  ctx: TranscriptAccountContext,
  msg: TranscriptReadAddress,
): Promise<
  | {
      agentKind: AgentKind
      grammar: HarnessTranscript
      input: Parameters<typeof transcriptSourceFromGrammar>[1]
    }
  | undefined
> {
  const agentKind = normalizeAgentKind(msg.agentKind, msg.resume?.kind)
  const transcript = manifestFor(agentKind)?.transcript
  const grammar = transcript ? declaredValue(transcript) : undefined
  if (!grammar) return undefined
  // ACCOUNT ROOTS (POD-6534): the read names the account's home and the env
  // its child gets, so the adapter's roots rule picks the transcript folder
  // the session wrote to — never the daemon's own selectors. The settled
  // snapshot, not an inventory wave in flight: this read is on the switch path.
  const account = await resolveManagementAccount(ctx, { wait: false })
  // No home to name at all: nothing to read, never the daemon's own HOME.
  if (!account) return undefined
  const scope = inReadHome(ctx, msg.sessionId, agentKind, managementAccountFor(account, agentKind))
  return {
    agentKind,
    grammar,
    input: {
      podiumSessionId: msg.sessionId,
      cwd: msg.cwd,
      ...(msg.resume?.value ? { resumeValue: msg.resume.value } : {}),
      ...(msg.pathHint ? { pathHint: msg.pathHint } : {}),
      account: scope,
      transcriptRoot: join(stateDir(), 'transcripts'),
    },
  }
}

const TRANSCRIPT_CONTEXT_READ = { intent: 'summary', timeoutMs: 5_000 } as const

/** The session a transcript query names, with the server's fields it needs. */
function addressOf(request: {
  sessionId: SessionId
  agentKind?: AgentKind | undefined
  cwd?: string | undefined
  resume?: { kind: string; value: string } | undefined
  pathHint?: string | undefined
}): TranscriptReadAddress {
  // The server fills these from the session's row; a query without them was not asked by it.
  if (request.agentKind === undefined || request.cwd === undefined)
    throw new QueryFailure('The server did not say where the transcript is.')
  return {
    sessionId: request.sessionId,
    agentKind: request.agentKind,
    cwd: request.cwd,
    ...(request.resume ? { resume: request.resume } : {}),
    ...(request.pathHint ? { pathHint: request.pathHint } : {}),
  }
}

/**
 * The last context measurement in a stopped session's transcript (POD-7657), the
 * `transcript.context` query. A failure is a refusal in the answer, never a hang. Nothing is
 * started.
 */
export async function readTranscriptContext(
  ctx: TranscriptAccountContext,
  msg: TranscriptReadAddress,
): Promise<ContextReadResult> {
  try {
    const resolved = await grammarForRead(ctx, msg)
    if (resolved && msg.resume?.value) {
      const observation = await contextFromTranscript({
        harness: resolved.agentKind,
        nativeSessionId: msg.resume.value,
        paths: await transcriptChainPathsFromGrammar(resolved.grammar, resolved.input),
      })
      if (observation)
        return admitContextReadResult(TRANSCRIPT_CONTEXT_READ, {
          intent: 'summary',
          result: { status: 'observation', observation },
        })
    }
  } catch (err) {
    log.warn('transcript context read failed', { err, sessionId: msg.sessionId })
  }
  return contextReadFailure(
    TRANSCRIPT_CONTEXT_READ,
    'unavailable',
    'no-measurement',
    'The transcript holds no context measurement',
  )
}

/**
 * The account scope moved into the session's home, when it runs in one
 * (credential management §10): its transcripts are there. A home that cannot
 * be named any more (the session ended, the home went) reads the default
 * scope, where the server's path hint from discovery still finds the file.
 */
function inReadHome(
  ctx: TranscriptAccountContext,
  sessionId: SessionId,
  agentKind: AgentKind,
  accountScope: HarnessAccountScope,
): HarnessAccountScope {
  try {
    const home = sessionHomeFor(ctx, sessionId, agentKind)
    return home ? withHomeScope(agentKind, accountScope, home.dir) : accountScope
  } catch {
    return accountScope
  }
}

// Unified cursor-anchored read, the `transcript.read` query (POD-8163): resolve the right
// TranscriptSource and serve a page for ANY harness, opencode included (the source layer hides
// the storage difference). No anchor + 'before' = newest window; an anchor + 'before' pages
// older; 'after' pages newer. Items carry cursors that interoperate with the live deltas. A page
// over the kind's answer limit is read again with fewer items (`fitTranscriptPage`).
export async function readTranscript(
  ctx: TranscriptAccountContext,
  msg: TranscriptReadAddress & {
    anchor?: string | undefined
    direction: 'before' | 'after'
    limit: number
  },
): Promise<TranscriptPage> {
  try {
    const source = await sourceForRead(ctx, msg)
    const page = await fitTranscriptPage(async (limit) => {
      const res: SliceResult = await source.readSlice({
        ...(msg.anchor ? { anchor: msg.anchor } : {}),
        direction: msg.direction,
        limit,
        // POD-724: this on-switch read re-parses an unchanged file every switch
        // (measured p50 458ms / p90 1s). Opt into the parsed-slice cache — an
        // append changes size/mtime and misses naturally, so results stay
        // byte-identical. The parallel boot re-seed (control/session.ts) leaves
        // this off so it never retains memory.
        cached: true,
      })
      return {
        // A long output's source (POD-9059) never leaves the machine: a page keeps the preview.
        items: res.items.map(withoutFullOutput),
        ...(res.head ? { head: res.head } : {}),
        ...(res.tail ? { tail: res.tail } : {}),
        hasMore: res.hasMore,
      }
    }, msg.limit)
    return page
  } catch (err) {
    // A read failure (missing file/DB, decode error) answers an empty page, as it always has:
    // the server then serves its mirrored copy.
    log.warn('transcript read failed', { err, sessionId: msg.sessionId })
    return { items: [], hasMore: false }
  }
}

/** What a transcript-mirror read answers. */
export interface TranscriptMirrorChunk {
  data: string
  fileSize: number
  eof: boolean
  device?: string
  inode?: string
  error?: string
}

// Transcript-mirror ranged read (docs/spec/transcript-mirror.md §2.3), the
// `transcript.mirror-read` query: serve a byte range of a native transcript so the server
// can keep a verbatim lake copy. Guarded to discovery-provider roots via realpath prefix
// check — the mirror can never be used as an arbitrary file reader (spec invariant 3). Every
// read answers, an `error` one rather than a hang.
export async function readTranscriptMirror(
  ctx: TranscriptAccountContext,
  msg: { path: string; offset: number; maxBytes: number },
): Promise<TranscriptMirrorChunk> {
  const refuse = (error: string): TranscriptMirrorChunk => ({
    data: '',
    fileSize: 0,
    eof: false,
    error,
  })
  try {
    // The account's home (POD-6534), the one the transcript reads use.
    const account = await resolveManagementAccount(ctx, { wait: false })
    const real = await resolveWithinRoots(msg.path, [
      ...discoveryRoots(account?.home ?? ctx.homeDir ?? homedir()),
      // Podium's homes hold transcripts too (credential management §10).
      ...(ctx.homes?.list().map((home) => home.dir) ?? []),
    ])
    // Outside every discovery root, or vanished — never read.
    if (!real) return refuse('denied')
    const handle = await open(real, 'r')
    try {
      const stats = await handle.stat({ bigint: true })
      const fileSize = Number(stats.size)
      const identity = { device: stats.dev.toString(), inode: stats.ino.toString() }
      if (msg.offset >= fileSize) return { data: '', fileSize, eof: true, ...identity }
      const buf = Buffer.alloc(Math.min(msg.maxBytes, fileSize - msg.offset))
      const { bytesRead } = await handle.read(buf, 0, buf.length, msg.offset)
      return {
        data: buf.subarray(0, bytesRead).toString('base64'),
        fileSize,
        eof: msg.offset + bytesRead >= fileSize,
        ...identity,
      }
    } finally {
      await handle.close()
    }
  } catch (err) {
    return refuse(String(err))
  }
}

/** Stat only registry paths, with at most 16 filesystem operations in flight.
 * Only ENOENT/ENOTDIR prove absence; permissions and I/O errors leave the path
 * recorded so an uncertain answer cannot become a permanent-looking gap. */
export async function checkTranscriptPaths(
  requestedPaths: string[],
): Promise<{ missingPaths: string[] }> {
  const paths = [...new Set(requestedPaths)]
  const missingPaths: string[] = []
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(16, paths.length) }, async () => {
      while (next < paths.length) {
        const path = paths[next++]
        if (path === undefined) break
        try {
          await stat(path)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT' || code === 'ENOTDIR') missingPaths.push(path)
        }
      }
    }),
  )
  return { missingPaths }
}

/** The daemon's side of a transcript query: its accounts and homes, bound by its runner. */
function archiveOf(context: QueryRunContext): TranscriptAccountContext {
  if (!context.archive) throw new QueryFailure('This machine cannot read transcripts.')
  return context.archive
}

registerQueryKind(MACHINE_QUERY_KINDS.transcriptRead, (request, context) =>
  readTranscript(archiveOf(context), { ...addressOf(request), ...pageOf(request) }),
)

registerQueryKind(MACHINE_QUERY_KINDS.transcriptMirrorRead, (request, context) =>
  readTranscriptMirror(archiveOf(context), request),
)

registerQueryKind(MACHINE_QUERY_KINDS.transcriptContext, async (request, context) => ({
  result: await readTranscriptContext(archiveOf(context), addressOf(request)),
}))

function pageOf(request: {
  anchor?: string | undefined
  direction: 'before' | 'after'
  limit: number
}) {
  return {
    ...(request.anchor ? { anchor: request.anchor } : {}),
    direction: request.direction,
    limit: request.limit,
  }
}

registerQueryKind(MACHINE_QUERY_KINDS.transcriptPaths, (request) =>
  checkTranscriptPaths(request.paths),
)
