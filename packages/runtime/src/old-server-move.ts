// LEGACY(remove-after: 2027-06): reads the server move record that Podium 0.4.0 wrote (format 1); removing it ends direct updates from 0.4.0 on a server that ever started a move.
/**
 * A SERVER MOVE FROM BEFORE THE UPDATE (POD-9229).
 *
 * Podium 0.4.0 wrote `.server-transfer/journal.json` in format 1. The server reads format 2 only,
 * so one canceled move kept an updated server from starting. This reads the old record once, at a
 * server's start, before the database opens. What 0.4.0 wrote decides what is safe:
 *
 *  - `aborted`, `committed`: the move is over. The record is written again in today's format, and
 *    its state means what it always did: a retired server still refuses to start.
 *  - anything up to `source-fenced`: 0.4.0 made `committing` durable BEFORE it asked the new
 *    computer to take over, so here it never asked. The move ends as aborted and this server goes
 *    on. It cannot be resumed: the new computer holds a copy only 0.4.0 can finish.
 *  - `committing`, `commit-uncertain`: the new computer may be the server. Nothing is touched,
 *    the database neither; the person is told (`serveUndecidedMove`) and `podium move-recover`
 *    ends it (`settleOldServerMove`).
 *
 * A 0.4.0 process still running a move cannot be overtaken by this: it reads the record before
 * every step and refuses the new format, so it can never reach its commit.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { LIVE_WHERE_PATH, SERVER_TRANSFER_FORMAT_VERSION } from '@podium/protocol'
import { z } from 'zod'
import { loadConfig } from './config'
import { fsyncPath } from './fsync'
import { INSTALLATION_META_KEY } from './installation-identity'
import {
  answerOldPage,
  asksForPage,
  escapeHtml,
  type MovedNoticeServer,
  serveNotice,
} from './moved-notice'
import { fetchVersionIdentity } from './server-follow'
import { openDatabase } from './sqlite'
import { applySourceDemotion, finalizeTargetServerPromotion } from './transfer-lifecycle'

const OldJournal = z
  .object({
    formatVersion: z.literal(1),
    state: z.enum([
      'preparing',
      'staged',
      'validated',
      'fence-pending',
      'source-fenced',
      'committing',
      'commit-uncertain',
      'committed',
      'aborted',
    ]),
    record: z
      .object({
        transferId: z.string(),
        publicUrl: z.string(),
        bindHost: z.enum(['127.0.0.1', '0.0.0.0']),
        packageDir: z.string(),
      })
      .passthrough(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .passthrough()
type OldJournal = z.infer<typeof OldJournal>

/** A move whose outcome only the new computer, or the person, can tell. */
export interface UndecidedMove {
  transferId: string
  /** The address of the computer that may be the server now. */
  newUrl: string
  /** When the move stopped. */
  stoppedAt: string
}

const journalPath = (stateRoot: string): string =>
  join(stateRoot, '.server-transfer', 'journal.json')

function readOldJournal(stateRoot: string): OldJournal | undefined {
  const path = journalPath(stateRoot)
  if (!existsSync(path)) return undefined
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // Unreadable in any format: the journal's own reader refuses it.
    return undefined
  }
  if ((value as { formatVersion?: unknown } | null)?.formatVersion !== 1) return undefined
  return OldJournal.parse(value)
}

function writeJournal(stateRoot: string, value: Record<string, unknown>): void {
  writeDurable(journalPath(stateRoot), { ...value, formatVersion: SERVER_TRANSFER_FORMAT_VERSION })
}

function writeDurable(path: string, value: Record<string, unknown>): void {
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`
  let renamed = false
  try {
    const handle = openSync(temporary, 'wx', 0o600)
    try {
      const bytes = Buffer.from(`${JSON.stringify(value)}\n`)
      let offset = 0
      while (offset < bytes.length) offset += writeSync(handle, bytes, offset)
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
    renameSync(temporary, path)
    renamed = true
    fsyncPath(dirname(path))
  } finally {
    if (!renamed && existsSync(temporary)) unlinkSync(temporary)
  }
}

const mayHaveMoved = ({ state }: OldJournal): boolean =>
  state === 'committing' || state === 'commit-uncertain'

/** 0.4.0 named the copy it made under the fence `final`; the cleanup knows it as `package`. */
function packageAsToday(record: OldJournal['record']): OldJournal['record'] {
  if (basename(record.packageDir) !== 'final') return record
  const packageDir = join(dirname(record.packageDir), 'package')
  try {
    if (!existsSync(packageDir)) renameSync(record.packageDir, packageDir)
  } catch {
    // A copy that is gone or cannot be renamed only takes space: no reason to keep a server down.
  }
  return { ...record, packageDir }
}

function writeAborted(
  stateRoot: string,
  old: OldJournal,
  error: { code: string; message: string },
): void {
  writeJournal(stateRoot, {
    ...old,
    state: 'aborted',
    record: { ...packageAsToday(old.record), phase: 'aborted' },
    error,
    cleanup: { result: 'pending', detail: 'target staging cleanup must be reconciled online' },
    updatedAt: new Date().toISOString(),
  })
}

/**
 * Bring an old record into today's format. The move that cannot be decided here, whose record
 * stays as it is; undefined when the server may read its journal as always.
 */
export function convertOldServerMove(stateRoot: string): UndecidedMove | undefined {
  const old = readOldJournal(stateRoot)
  if (!old) return undefined
  if (mayHaveMoved(old)) {
    const { transferId, publicUrl } = old.record
    return { transferId, newUrl: publicUrl, stoppedAt: old.updatedAt }
  }
  if (old.state === 'committed') writeJournal(stateRoot, old)
  else if (old.state === 'aborted')
    writeJournal(stateRoot, { ...old, record: packageAsToday(old.record) })
  else
    writeAborted(stateRoot, old, {
      code: 'boot-recovery',
      message:
        'Podium was updated before the move was finished. Nothing was moved; start the move again.',
    })
  return undefined
}

/** Refuses the start of a server while an old move is undecided. */
export class UndecidedMoveError extends Error {
  constructor(readonly move: UndecidedMove) {
    super(
      `a move of this server to ${move.newUrl} stopped halfway before Podium was updated, so this server stays paused; run: podium move-recover`,
    )
    this.name = 'UndecidedMoveError'
  }
}

export type SettledMove = { outcome: 'moved' | 'stays-here' | 'ask' | 'refused'; message: string }

function ownInstallationId(stateRoot: string): string | undefined {
  try {
    const db = openDatabase(join(stateRoot, 'podium.db'), { readOnly: true })
    try {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(INSTALLATION_META_KEY) as
        | { value: string }
        | undefined
      const id = row && (JSON.parse(row.value) as { installationId?: unknown }).installationId
      return typeof id === 'string' ? id : undefined
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

/**
 * END AN UNDECIDED MOVE. A server at the new address that names THIS installation proves that the
 * move worked: 0.4.0 let the new computer serve only once it had taken over. This computer then
 * becomes one of its machines. No answer proves nothing: the server goes on here only when the
 * person says so, and never while the new one answers.
 */
export async function settleOldServerMove(
  stateRoot: string,
  options: { stayHere: boolean; askTimeoutMs?: number },
): Promise<SettledMove | undefined> {
  const old = readOldJournal(stateRoot)
  if (!old || !mayHaveMoved(old)) return undefined
  const { publicUrl: newUrl, transferId } = old.record
  const there = await fetchVersionIdentity({
    serverUrl: newUrl,
    timeoutMs: options.askTimeoutMs ?? 10_000,
  })
  const own = ownInstallationId(stateRoot)
  // 0.4.0 made this computer a machine of the new server only after that one had proven itself.
  const alreadyLeft = loadConfig().mode === 'daemon'
  if (alreadyLeft || (there && own !== undefined && there.installationId === own)) {
    if (options.stayHere) {
      return {
        outcome: 'refused',
        message: `Your workspace is already served at ${newUrl}. Two servers must not run from the same workspace, so this one does not start. Run \`podium move-recover\` to finish the move.`,
      }
    }
    applySourceDemotion({ transferId, serverUrl: newUrl })
    const { error: _uncertain, ...record } = old
    writeJournal(stateRoot, {
      ...record,
      state: 'committed',
      record: { ...old.record, phase: 'switching', targetProof: true, sourceConnected: false },
      updatedAt: new Date().toISOString(),
    })
    return {
      outcome: 'moved',
      message: `The move worked: your workspace is served at ${newUrl}. This computer is now one of its machines.\nRestart Podium here: podium restart\nIf another machine does not come back, run there: podium set-server ${newUrl}`,
    }
  }
  if (there && own === undefined) {
    return {
      outcome: 'refused',
      message: `A Podium server answers at ${newUrl}, but this computer's database could not be read to tell whether it is yours. Nothing was changed.`,
    }
  }
  if (!options.stayHere) {
    return {
      outcome: 'ask',
      message: `Your workspace is not served at ${newUrl} now, so it is unknown whether the move worked. Nothing was changed.\n- Start Podium on that computer and run \`podium move-recover\` here again.\n- Or keep the server here: first make sure Podium does not run on that computer again, because two servers would each change their own copy of your workspace. Then run: podium move-recover --stay-here`,
    }
  }
  writeAborted(stateRoot, old, {
    code: 'operator-recovery',
    message: 'The move was given up. The server stays on this computer.',
  })
  return {
    outcome: 'stays-here',
    message: `The server stays on this computer. Nothing was lost here.\nRestart Podium: podium restart`,
  }
}

/**
 * THE NEW COMPUTER OF A MOVE WHOSE SOURCE NEVER SAID GOODBYE. 0.4.0 kept the new server's daemon on
 * the old server until that one acknowledged the move. A source that stopped in between never
 * does, and agents could not run on the new server's own computer. Its stage says `promoted`: it
 * serves, and no version lets the source write again after that (`settleOldServerMove` asks here
 * first). So the promotion is final. True when it was finished now: the config changed.
 */
export function finishOldPromotion(stateRoot: string): boolean {
  const config = loadConfig()
  if (config.mode !== 'server' || !config.serverUrl) return false
  const transfers = join(stateRoot, '.server-transfer')
  if (!existsSync(transfers)) return false
  // Only the newest stage speaks for this computer, as in `targetTransferRecovery`.
  const newest = readdirSync(transfers)
    .map((name) => join(transfers, name, 'state.json'))
    .filter((path) => existsSync(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
  if (!newest) return false
  let stage: Record<string, unknown>
  try {
    stage = JSON.parse(readFileSync(newest, 'utf8'))
  } catch {
    return false
  }
  if (
    stage.version !== 1 ||
    stage.state !== 'promoted' ||
    !stage.servingProof ||
    stage.acknowledged === true ||
    stage.publicUrl !== config.publicUrl
  )
    return false
  finalizeTargetServerPromotion()
  writeDurable(newest, { ...stage, acknowledged: true })
  return true
}

/** The answer to one request at the address of a server that waits for its old move. */
export function undecidedMoveResponse(
  move: UndecidedMove,
  request: Request,
  appVersion: string,
): Response {
  const headers = { 'cache-control': 'no-store' }
  const { pathname } = new URL(request.url)
  const forOldPage = answerOldPage(pathname, { status: 503, build: 'paused' })
  if (forOldPage) return forOldPage
  // This process is up and does all it can: its supervisor must not stop it every 90 seconds.
  if (pathname === '/health') return new Response('ok', { headers })
  if (pathname === '/version')
    return Response.json({ appVersion, waitsForMoveDecision: true }, { headers })
  const message = new UndecidedMoveError(move).message
  if (pathname !== LIVE_WHERE_PATH && asksForPage(pathname, request)) {
    const url = escapeHtml(move.newUrl)
    const href = /^https?:\/\//.test(move.newUrl) ? url : '#'
    const code = (text: string) => `<code style="white-space:nowrap">${text}</code>`
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Podium is paused</title>` +
        `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"></head>` +
        `<body style="font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5">` +
        `<h1 style="font-size:1.25rem">This server is paused: a move did not finish</h1>` +
        `<p>The server was moving to <a href="${href}">${url}</a> when it stopped. Podium does not know whether the new server took over. Your data on the old server is unchanged.</p>` +
        `<p><b>Open <a href="${href}">${url}</a>.</b></p>` +
        `<ul><li>If your workspace opens there, the move worked. Keep working there. To connect the old server’s computer to it, run ${code('podium move-recover')} there.</li>` +
        `<li>If it does not open, run ${code('podium move-recover')} on the old server’s computer. It tells you how to keep the server there.</li></ul>` +
        `</body></html>`,
      { status: 503, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } },
    )
  }
  return Response.json({ error: 'server_not_ready', message }, { status: 503, headers })
}

/** Say at this server's address what it waits for, in place of the server. */
export function serveUndecidedMove(
  move: UndecidedMove,
  at: { hostname: string; port: number; appVersion: string },
): MovedNoticeServer {
  return serveNotice(at, (request) => undecidedMoveResponse(move, request, at.appVersion), {
    status: '503 Service Unavailable',
    body: { error: 'server_not_ready', message: new UndecidedMoveError(move).message },
  })
}
