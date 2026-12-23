import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import type { Operation } from '@podium/protocol'
import { fsyncPath } from '@podium/runtime/fsync'
import { TRPCError } from '@trpc/server'
import { transferLockHeld } from './lock'
import {
  SERVER_TRANSFER_FORMAT_VERSION,
  TRANSFER_FAILURE_CODES,
  type TransferJournalEntry,
  type TransferJournalState,
  type TransferRecord,
} from './types'

export const LEGAL_TRANSITIONS = [
  ['preparing', 'staged'],
  ['staged', 'validated'],
  ['validated', 'fence-pending'],
  ['fence-pending', 'source-fenced'],
  ['source-fenced', 'committing'],
  ['committing', 'committed'],
  ['committing', 'commit-uncertain'],
  ['commit-uncertain', 'committed'],
  ['preparing', 'aborted'],
  ['staged', 'aborted'],
  ['validated', 'aborted'],
  ['fence-pending', 'aborted'],
  ['source-fenced', 'aborted'],
] as const satisfies ReadonlyArray<readonly [TransferJournalState, TransferJournalState]>

export const canTransition = (from: TransferJournalState, to: TransferJournalState): boolean =>
  from === to || LEGAL_TRANSITIONS.some(([left, right]) => left === from && right === to)

export const isActiveTransfer = (state: TransferJournalState): boolean =>
  state === 'preparing' ||
  state === 'staged' ||
  state === 'validated' ||
  state === 'fence-pending' ||
  state === 'source-fenced' ||
  state === 'committing'

export const blocksWritableServer = (state: TransferJournalState): boolean =>
  state === 'source-fenced' ||
  state === 'committing' ||
  state === 'commit-uncertain' ||
  state === 'committed'

export const safelyRecoverableBeforeFence = (state: TransferJournalState): boolean =>
  state === 'preparing' || state === 'staged' || state === 'validated' || state === 'fence-pending'

function writeAtomic(dir: string, value: TransferJournalEntry): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = join(dir, `journal.json.tmp-${process.pid}-${Date.now()}`)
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
    renameSync(temporary, join(dir, 'journal.json'))
    renamed = true
    fsyncPath(dir)
  } finally {
    if (!renamed && existsSync(temporary)) unlinkSync(temporary)
  }
}

function parsedEntry(raw: string): TransferJournalEntry {
  const value: unknown = JSON.parse(raw)
  if (typeof value !== 'object' || value === null)
    throw new Error('transfer journal is not an object')
  const candidate = value as Partial<TransferJournalEntry>
  if (
    candidate.formatVersion !== SERVER_TRANSFER_FORMAT_VERSION ||
    typeof candidate.state !== 'string' ||
    typeof candidate.record !== 'object' ||
    candidate.record === null ||
    typeof candidate.record.transferId !== 'string' ||
    (candidate.record.bindHost !== '127.0.0.1' && candidate.record.bindHost !== '0.0.0.0') ||
    typeof candidate.createdAt !== 'string' ||
    typeof candidate.updatedAt !== 'string'
  ) {
    throw new Error('transfer journal has an unsupported version or invalid shape')
  }
  return candidate as TransferJournalEntry
}

export class TransferJournal {
  readonly path: string

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.path = join(dir, 'journal.json')
  }

  read(): TransferJournalEntry | undefined {
    if (!existsSync(this.path)) return undefined
    const raw = readFileSync(this.path, 'utf8')
    if (raw.trim().length === 0) throw new Error('transfer journal is empty')
    return parsedEntry(raw)
  }

  begin(record: TransferRecord): TransferJournalEntry {
    const current = this.read()
    if (current && current.state !== 'aborted') {
      throw new TRPCError({
        code: 'CONFLICT',
        message: `cannot begin transfer while journal is ${current.state}`,
      })
    }
    const timestamp = this.now().toISOString()
    const entry: TransferJournalEntry = {
      formatVersion: SERVER_TRANSFER_FORMAT_VERSION,
      state: 'preparing',
      record,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    writeAtomic(this.dir, entry)
    return entry
  }

  updateRecord(record: TransferRecord): TransferJournalEntry {
    const current = this.required()
    const next = {
      ...current,
      record,
      updatedAt: this.now().toISOString(),
    }
    writeAtomic(this.dir, next)
    return next
  }

  transition(state: TransferJournalState): TransferJournalEntry {
    const current = this.required()
    if (current.state === state) return current
    if (!canTransition(current.state, state)) {
      throw new Error(`illegal transfer journal transition: ${current.state} -> ${state}`)
    }
    const next = {
      ...current,
      state,
      updatedAt: this.now().toISOString(),
    }
    writeAtomic(this.dir, next)
    return next
  }

  abort(
    error: { code: string; message: string },
    cleanup: { result: 'cleaned' | 'pending'; detail?: string },
  ): TransferJournalEntry {
    const current = this.required()
    if (current.state === 'aborted') return current
    if (!canTransition(current.state, 'aborted')) {
      throw new Error(`cannot abort transfer from ${current.state}`)
    }
    const next = {
      ...current,
      state: 'aborted' as const,
      error,
      record: { ...current.record, phase: 'aborted' as const },
      cleanup,
      updatedAt: this.now().toISOString(),
    }
    writeAtomic(this.dir, next)
    return next
  }

  /**
   * Abort from `committing`, which no other path may do. Only for a promote the
   * target REFUSED while its stage was still `validated` (a wrong vault check
   * value, epic Task 22): the target changed nothing, so the commit never began
   * and the source may become writable again.
   */
  abortRefusedPromotion(
    error: { code: string; message: string },
    cleanup: { result: 'cleaned' | 'pending'; detail?: string },
  ): TransferJournalEntry {
    const current = this.required()
    if (current.state !== 'committing') {
      throw new Error(`cannot abort a refused promotion from ${current.state}`)
    }
    const next = {
      ...current,
      state: 'aborted' as const,
      error,
      record: { ...current.record, phase: 'aborted' as const },
      cleanup,
      updatedAt: this.now().toISOString(),
    }
    writeAtomic(this.dir, next)
    return next
  }

  commit(
    record: TransferRecord,
    cleanup?: { result: 'cleaned' | 'pending'; detail?: string },
  ): TransferJournalEntry {
    const current = this.required()
    if (current.state === 'committed') return current
    if (current.state !== 'committing') {
      throw new Error('cannot commit transfer from ' + current.state)
    }
    const next = {
      ...current,
      state: 'committed' as const,
      record: { ...record, phase: 'switching' as const, targetProof: true, sourceConnected: false },
      ...(cleanup ? { cleanup } : {}),
      updatedAt: this.now().toISOString(),
    }
    writeAtomic(this.dir, next)
    return next
  }

  /** The outcome of a later attempt at an aborted move's target cleanup (`recover()`). */
  recordAbortCleanup(cleanup: {
    result: 'cleaned' | 'pending'
    detail?: string
  }): TransferJournalEntry {
    const current = this.required()
    if (current.state !== 'aborted') {
      throw new Error(`cannot record abort cleanup from ${current.state}`)
    }
    const next = { ...current, cleanup, updatedAt: this.now().toISOString() }
    writeAtomic(this.dir, next)
    return next
  }

  /**
   * Abort from `commit-uncertain`, which no other path may do. Only when the target PROVED it
   * holds nothing of the move (a hosted import whose finish failed and was removed, POD-9041):
   * the commit did not happen, so the source may serve again.
   */
  abortUncertainAbsent(
    error: { code: string; message: string },
    cleanup: { result: 'cleaned' | 'pending'; detail?: string },
  ): TransferJournalEntry {
    const current = this.required()
    if (current.state !== 'commit-uncertain' && current.state !== 'committing') {
      throw new Error(`cannot abort an absent commit from ${current.state}`)
    }
    const next = {
      ...current,
      state: 'aborted' as const,
      error,
      record: { ...current.record, phase: 'aborted' as const },
      cleanup,
      updatedAt: this.now().toISOString(),
    }
    writeAtomic(this.dir, next)
    return next
  }

  recordCleanup(cleanup: { result: 'pending'; detail: string }): TransferJournalEntry {
    const current = this.required()
    if (current.state !== 'committed') {
      throw new Error(`cannot record transfer cleanup from ${current.state}`)
    }
    const next = {
      ...current,
      cleanup,
      updatedAt: this.now().toISOString(),
    }
    writeAtomic(this.dir, next)
    return next
  }

  commitUncertain(error: { code: string; message: string }): TransferJournalEntry {
    const current = this.required()
    if (current.state === 'commit-uncertain') return current
    if (current.state !== 'committing') {
      throw new Error(`cannot mark transfer uncertain from ${current.state}`)
    }
    const next = {
      ...current,
      state: 'commit-uncertain' as const,
      error,
      record: { ...current.record, phase: 'commit-uncertain' as const },
      updatedAt: this.now().toISOString(),
    }
    writeAtomic(this.dir, next)
    return next
  }

  resolveCommitted(
    record: TransferRecord,
    cleanup?: { result: 'cleaned' | 'pending'; detail?: string },
  ): TransferJournalEntry {
    const current = this.required()
    if (current.state === 'committed') return current
    if (current.state !== 'commit-uncertain') {
      throw new Error('cannot resolve committed transfer from ' + current.state)
    }
    const { error: _error, ...withoutError } = current
    const next = {
      ...withoutError,
      state: 'committed' as const,
      record: { ...record, phase: 'switching' as const, targetProof: true, sourceConnected: false },
      ...(cleanup ? { cleanup } : {}),
      updatedAt: this.now().toISOString(),
    }
    writeAtomic(this.dir, next)
    return next
  }

  clearReviewedOutcome(): void {
    const current = this.read()
    if (!current) return
    if (current.state !== 'aborted') {
      throw new Error(`cannot clear unreviewed transfer journal in ${current.state}`)
    }
    unlinkSync(this.path)
    fsyncPath(this.dir)
  }

  private required(): TransferJournalEntry {
    const current = this.read()
    if (!current) throw new Error('transfer journal does not exist')
    return current
  }
}
/**
 * Called before SessionStore opens its writable SQLite connection. The journal
 * is the boot recovery authority: fenced, uncertain, and committed sources may
 * never silently reopen as a server.
 */
export function reconcileSafeServerTransferBoot(
  stateRoot: string,
  activeOperation?: Operation | null,
): TransferJournalEntry | undefined {
  const journal = new TransferJournal(join(stateRoot, '.server-transfer'))
  const entry = journal.read()
  // A live process holds the move's lock: the move still runs there (two servers overlap for a
  // moment in an update's handover), so its journal is not this start's to judge.
  if (entry && transferLockHeld(join(stateRoot, '.server-transfer', 'source.lock'))) return entry
  if (entry?.state === 'committing') {
    return journal.commitUncertain({
      code: TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
      message: 'the source restarted after promotion may have been sent',
    })
  }
  if (!entry || !safelyRecoverableBeforeFence(entry.state)) return entry
  const details = activeOperation?.kind === 'server-move' ? activeOperation.details : undefined
  const manifestDigest = entry.record.manifest?.digest
  if (
    activeOperation &&
    details &&
    activeOperation.state !== 'done' &&
    activeOperation.state !== 'failed' &&
    activeOperation.state !== 'canceled' &&
    activeOperation.id === entry.record.operationId &&
    details.transferId === entry.record.transferId &&
    (details.targetMachineId ?? undefined) === entry.record.targetMachineId &&
    details.publicUrl === entry.record.publicUrl &&
    details.port === entry.record.port &&
    // The journal is written first: a stop in between leaves the operation without the digest.
    (details.manifestDigest === undefined || details.manifestDigest === manifestDigest)
  ) {
    return entry
  }
  return journal.abort(
    { code: 'boot-recovery', message: 'aborted stale pre-fence transfer in ' + entry.state },
    { result: 'pending', detail: 'target staging cleanup must be reconciled online' },
  )
}

export function legacyTransferInProgress(stateRoot: string): boolean {
  const root = join(stateRoot, '.server-transfer')
  const entry = new TransferJournal(root).read()
  return (
    (entry !== undefined && entry.state !== 'aborted' && entry.state !== 'committed') ||
    transferLockHeld(join(root, 'source.lock'))
  )
}

export type ServerTransferBootMode = 'writable' | 'daemon-only' | 'recovery-only'

export function serverTransferBootMode(stateRoot: string): ServerTransferBootMode {
  const entry = new TransferJournal(join(stateRoot, '.server-transfer')).read()
  if (!entry || entry.state === 'aborted') return 'writable'
  if (entry.state === 'committed') return 'daemon-only'
  if (blocksWritableServer(entry.state)) return 'recovery-only'
  return 'writable'
}

export function assertWritableServerBoot(stateRoot: string): void {
  const entry = new TransferJournal(join(stateRoot, '.server-transfer')).read()
  if (entry && blocksWritableServer(entry.state)) {
    throw new Error(`server transfer journal is ${entry.state}; refusing writable server boot`)
  }
}
