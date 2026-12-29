import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { MachineId } from '@podium/model'
import { inspectConfig, resolveMode, stateDir } from './config'
import { withConfigWriteLock } from './config-write-lock'
import { fsyncPath } from './fsync'
import { readInstanceStateIdentity } from './instance'
import { createMachineCredential, machinePublicKeyWire } from './machine-credential'

export { stateDir }
export const MACHINE_STATE_FILE = 'machine.json'
const LEGACY_FILES = ['machine.id', 'daemon.json', 'supervisor.json', 'connectivity.json'] as const

export class LocalMachineIdentityConflictError extends Error {
  constructor(
    readonly expected: MachineId,
    readonly observed: MachineId,
  ) {
    super(`machine identity ${observed} conflicts with ${expected}`)
    this.name = 'LocalMachineIdentityConflictError'
  }
}

/** One persistence owner for box-bound machine state. Role adapters own only their section. */
export interface MachineState {
  version: 1
  machineId: MachineId
  daemon?: Record<string, unknown>
  supervisor?: Record<string, unknown>
  connectivity?: Record<string, unknown>
  /** Which setup the supervisor's role and credential belong to (POD-5983). */
  role?: Record<string, unknown>
  /** The bare pre-consolidation `machine.id` literal, kept verbatim like every section. */
  legacy?: { machineId: string }
  /** Exact legacy inputs committed with the replacement; cleanup can resume after a crash. */
  importedFiles: Partial<Record<(typeof LEGACY_FILES)[number], string>>
}
function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
function object(raw: string, path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`invalid machine state at ${path}`)
  return value as Record<string, unknown>
}
function digest(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}
function sync(path: string): void {
  fsyncPath(path)
}
function parseMachine(raw: string, path: string): MachineState {
  const value = object(raw, path)
  if (
    value.version !== 1 ||
    typeof value.machineId !== 'string' ||
    !value.machineId.trim() ||
    !value.importedFiles ||
    typeof value.importedFiles !== 'object'
  )
    throw new Error(`invalid machine state at ${path}`)
  return value as unknown as MachineState
}

/** Read-only: never mints identity or imports legacy state. */
export function readMachineState(dir = stateDir()): MachineState | undefined {
  const path = join(dir, MACHINE_STATE_FILE)
  const raw = readOptional(path)
  return raw === undefined ? undefined : parseMachine(raw, path)
}

/** Verify replacement bytes before any legacy input is removed. */
function finishImport(dir: string, state: MachineState): void {
  let removed = false
  for (const name of LEGACY_FILES) {
    const expected = state.importedFiles[name]
    if (expected === undefined) continue
    const path = join(dir, name)
    const raw = readOptional(path)
    if (raw === undefined) continue
    if (digest(raw) !== expected)
      throw new Error(`legacy machine state changed during migration: ${path}`)
    try {
      unlinkSync(path)
      removed = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  if (removed) sync(dir)
}

/** Atomic publish: wx staging + hard-link prevents a cold-start loser overwriting the winner. */
function persist(dir: string, state: MachineState, exclusive: boolean): void {
  const path = join(dir, MACHINE_STATE_FILE)
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  let failure: { error: unknown } | undefined
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    sync(temporary)
    if (exclusive) linkSync(temporary, path)
    else renameSync(temporary, path)
    sync(dir)
  } catch (error) {
    failure = { error }
  }
  try {
    unlinkSync(temporary)
  } catch (error) {
    // Cleanup must not hide the publication failure that explains the state.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure ??= { error }
  }
  if (failure) throw failure.error
}

/** One-time file import, not database reconciliation or owner inference. */
export function loadMachineState(
  dir = stateDir(),
  expectedId?: MachineId,
  allowCreate = true,
): MachineState {
  const read = () => loadMachineStateOwned(dir, expectedId, allowCreate)
  // Reuse the root's existing configuration lock for an unaccepted import.
  // Every candidate writer joins it; the old release never writes machine.json.
  return readInstanceStateIdentity(dir)?.version === 1
    ? withConfigWriteLock(join(dir, 'config.json'), read)
    : read()
}

function loadMachineStateOwned(
  dir: string,
  expectedId: MachineId | undefined,
  allowCreate: boolean,
): MachineState {
  mkdirSync(dir, { recursive: true })
  const unaccepted = readInstanceStateIdentity(dir)?.version === 1
  let current = readMachineState(dir)
  const changed =
    unaccepted &&
    current !== undefined &&
    LEGACY_FILES.some((name) => {
      const bytes = readOptional(join(dir, name))
      return (bytes === undefined ? undefined : digest(bytes)) !== current?.importedFiles[name]
    })
  if (changed && !LEGACY_FILES.some((name) => readOptional(join(dir, name)) !== undefined)) {
    throw new Error('legacy machine inputs are missing before admission; refusing a new identity')
  }
  if (!current || changed) {
    const importedFiles: MachineState['importedFiles'] = {}
    const sections: Partial<Pick<MachineState, 'daemon' | 'supervisor' | 'connectivity'>> = {}
    // The root identity is the one a credential authenticates: the supervisor's row
    // when the box is supervised, else the daemon's own credential row. `machine.id`
    // is the bare pre-consolidation id file and the weakest witness: a re-paired box
    // keeps a stale one (one install: machine.id from an earlier pairing, daemon.json the
    // live row), and a supervised box keeps a dead daemon.json (another install). Disagreement
    // is ordinary, never a refusal; every section is kept verbatim.
    //
    // A daemon.json WITHOUT a token is not a credential row and outranks nothing
    // (POD-5931). A 0.1.0 all-in-one wrote one (machineId + updatePubkey) while its
    // local daemon authenticated as `machine.id` with the same-host secret; taking the
    // daemon.json id there renamed the host away from the row its repos and sessions
    // live on, and the host could never be adopted onto a machine key.
    let legacy: MachineState['legacy']
    const legacyIds: Partial<Record<'supervisor.json' | 'machine.id' | 'daemon.json', string>> = {}
    let daemonHasToken = false
    for (const name of LEGACY_FILES) {
      const raw = readOptional(join(dir, name))
      if (raw === undefined) continue
      importedFiles[name] = digest(raw)
      if (name === 'machine.id') {
        if (!raw.trim()) throw new Error('empty legacy machine identity')
        legacyIds['machine.id'] = raw.trim()
        legacy = { machineId: raw.trim() }
      } else {
        const data = object(raw, join(dir, name))
        const section = name.slice(0, -5) as 'daemon' | 'supervisor' | 'connectivity'
        sections[section] = data
        if (section !== 'connectivity') {
          if (typeof data.machineId !== 'string' || !data.machineId.trim())
            throw new Error(`invalid legacy identity in ${name}`)
          legacyIds[section === 'daemon' ? 'daemon.json' : 'supervisor.json'] = data.machineId
          if (section === 'daemon')
            daemonHasToken = typeof data.token === 'string' && data.token !== ''
        }
      }
    }
    const legacyId =
      legacyIds['supervisor.json'] ??
      (daemonHasToken ? legacyIds['daemon.json'] : undefined) ??
      legacyIds['machine.id'] ??
      legacyIds['daemon.json']
    if (legacyId === undefined && !expectedId && !allowCreate)
      throw new Error('machine identity is missing')
    const machineId = (legacyId ?? expectedId ?? randomUUID()) as MachineId
    if (expectedId !== undefined && machineId !== expectedId)
      throw new LocalMachineIdentityConflictError(expectedId, machineId)
    const candidate: MachineState = {
      version: 1,
      machineId,
      ...sections,
      ...(legacy ? { legacy } : {}),
      importedFiles,
    }
    // A RELEASE-0.1.0 HOST NEEDS A MACHINE KEY (POD-5931). Its own daemon logged in with
    // the same-host bootstrap secret, which is no longer a machine credential, and an
    // upgrade never runs setup. This import runs once, on the new release's first start,
    // so it is where the host asks to have its existing row re-keyed: it stages the same
    // setup request setup would, and the server's setup-enrollment step at boot moves the
    // legacy row onto that key. Nothing else at boot exists for the migration.
    const host = legacyHostEnrollment(dir, machineId, legacy, sections)
    if (host) candidate.supervisor = host
    // Refusal/rollback can leave an unaccepted candidate beside newer legacy
    // inputs. The legacy bytes remain authoritative until UUID admission; the
    // same owner atomically refreshes its candidate and exact input receipts.
    for (const name of LEGACY_FILES) {
      const bytes = readOptional(join(dir, name))
      if ((bytes === undefined ? undefined : digest(bytes)) !== importedFiles[name])
        throw new Error('legacy machine state changed during migration')
    }
    let published = false
    try {
      persist(dir, candidate, !changed)
      published = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    current = readMachineState(dir)
    if (!current) throw new Error('machine state publication failed')
    if (published && !isDeepStrictEqual(current, candidate))
      throw new Error('machine state verification failed')
    // A winner may have imported a different snapshot. Never delete inputs on that basis.
    for (const [name, hash] of Object.entries(importedFiles)) {
      if (current.importedFiles[name as keyof typeof importedFiles] !== hash)
        throw new Error('concurrent machine migration input changed')
    }
  }
  if (expectedId !== undefined && current.machineId !== expectedId)
    throw new LocalMachineIdentityConflictError(expectedId, current.machineId)
  if (!unaccepted) finishImport(dir, current)
  return current
}

/** All role writers merge through this owner, preserving unrelated sections and import receipts. */
export function updateMachineState(
  dir: string,
  change: (state: MachineState) => void,
  expectedId?: MachineId,
): MachineState {
  const write = () => {
    const state = loadMachineState(dir, expectedId)
    const id = state.machineId
    change(state)
    if (state.machineId !== id) throw new Error('machine identity is immutable')
    persist(dir, state, false)
    return state
  }
  return readInstanceStateIdentity(dir)?.version === 1
    ? withConfigWriteLock(join(dir, 'config.json'), write)
    : write()
}

/**
 * Give this machine the id its server made for it (a cloud machine's enrollment,
 * docs/design/cloud-machines.md 5.1), before anything authenticated as another. The caller checks
 * that no credential names the present id; the sections that name it go with it. The one place a
 * machine id changes: {@link updateMachineState} refuses to.
 */
export function replaceUnusedMachineId(dir: string, machineId: MachineId): void {
  const write = () => {
    const current = loadMachineState(dir, readMachineState(dir) ? undefined : machineId)
    if (current.machineId === machineId) return
    persist(dir, { version: 1, machineId, importedFiles: current.importedFiles }, false)
  }
  if (readInstanceStateIdentity(dir)?.version === 1)
    withConfigWriteLock(join(dir, 'config.json'), write)
  else write()
}

/**
 * The setup request for a legacy server host's own row, or nothing. Only a host whose
 * identity is its bare `machine.id` (no supervisor, no daemon token) and that runs the
 * server — all-in-one, or a hub — qualifies; a joined machine keeps its token.
 */
function legacyHostEnrollment(
  dir: string,
  machineId: MachineId,
  legacy: MachineState['legacy'],
  sections: Partial<Pick<MachineState, 'daemon' | 'supervisor'>>,
): MachineState['supervisor'] | undefined {
  if (!legacy || legacy.machineId !== machineId || sections.supervisor) return undefined
  if (typeof sections.daemon?.token === 'string') return undefined
  const inspection = inspectConfig(join(dir, 'config.json'))
  if (inspection.state !== 'ok') return undefined
  const mode = resolveMode(inspection.config, process.env)
  if (mode !== 'all-in-one' && mode !== 'server') return undefined
  const key = createMachineCredential(dir)
  return {
    machineId,
    setupEnrollment: {
      requestId: randomUUID(),
      machineId,
      publicKey: machinePublicKeyWire(key),
      agentExecution: mode === 'all-in-one',
      preauthorized: false,
    },
  }
}

export function readOrCreateLocalMachineId(dir: string = stateDir()): MachineId {
  return loadMachineState(dir).machineId
}

/** Transitional box-bound maintenance token. S7 machine.key remains a separate keypair.
 * POD-4197 owns replacement of the remaining maintenance consumers; never migrate this
 * bearer onto machine.key or regenerate it as part of the state-file consolidation.
 */
export function readOrCreateDaemonSecret(dir: string = stateDir()): string {
  const path = join(dir, 'daemon.secret')
  try {
    const existing = readFileSync(path, 'utf8').trim()
    if (existing) return existing
  } catch {
    // not created yet — fall through and create it
  }
  const secret = randomBytes(32).toString('hex')
  mkdirSync(dir, { recursive: true })
  try {
    // `wx`: fail if the file already exists, so a server/daemon startup race can't have
    // one clobber the other's secret — the loser re-reads the winner's value.
    writeFileSync(path, secret, { mode: 0o600, flag: 'wx' })
    return secret
  } catch {
    return readFileSync(path, 'utf8').trim()
  }
}
