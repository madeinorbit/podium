/**
 * THE VAULT KEY MOVES WITH THE SERVER (credential management design §7, "Moving
 * the server"; epic Task 22, acceptance 1 and 3).
 *
 * Two state directories with real files, two vault key files, one process: the
 * source is a real store with a credential sealed in its vault, driven by the
 * real transfer service and the server move's own legs and transport (POD-8122);
 * the target is the real daemon transfer handlers on their own state directory
 * and key file, with the production import of the workspace package and its
 * installation section (POD-9043): the source's database is never copied. Two more
 * machines answer the endpoint legs with the real daemon endpoint handlers, and
 * each ends connected to the new server. Only the sockets are replaced, by links
 * that parse every control message and every answer the way the wire does.
 *
 * After the move the credential opens on the target, the target's `vault_key`
 * row names its own key file, that file is 0600, and the source's key file is
 * gone. The source journal, the target's stage and state files and every log
 * record are searched for the data key in raw, hex and base64 form; the same
 * search first finds a canary planted in each of those places.
 */
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalBlobStorage } from '@podium/blob-store/local'
import { addSink, createLogger, type LogRecord } from '@podium/logger'
import { asMachineId, firstAdminMemberId, primeFirstAdminMember, type UserId } from '@podium/model'
import { wireSchemaDigest } from '@podium/protocol'
import { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import { saveConfig } from '@podium/runtime/config'
import { readWrappedInstallDataKey } from '@podium/runtime/install-vault'
import { openDatabase } from '@podium/runtime/sqlite'
import { fileKeyProvider, readWrappedDataKey } from '@podium/runtime/vault-key'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { DaemonContext } from '../../apps/daemon/src/control/context'
import { serverEndpointHandlers } from '../../apps/daemon/src/control/server-endpoint'
import type { ServerTransferCrashPoint } from '../../apps/daemon/src/server-transfer'
import { sealCredentialSecret, withSecret } from '../../apps/server/src/modules/credentials/vault'
import { TransferJournal } from '../../apps/server/src/modules/server-transfer/journal'
import { serverMoveLegs } from '../../apps/server/src/modules/server-transfer/legs'
import { ServerTransferService } from '../../apps/server/src/modules/server-transfer/service'
import { importServerMove } from '../../apps/server/src/modules/server-transfer/target-import'
import {
  SERVER_MOVE_STEPS,
  SERVER_TRANSFER_CONFIRMATION,
  type ServerMoveStep,
  type ServerTransferInput,
} from '../../apps/server/src/modules/server-transfer/types'
import { exportWorkspace } from '../../apps/server/src/modules/workspace-package/exporter'
import { buildSchemaLevel } from '../../apps/server/src/modules/workspace-package/format'
import { SessionStore } from '../../apps/server/src/store'
import { seedRows } from '../../apps/server/src/test-support/seed-rows'

const SOURCE = asMachineId('source-machine')
const TARGET = asMachineId('target-machine')
/** Two more machines of the workspace: each is told where the server went. */
const OTHERS = [asMachineId('machine-one'), asMachineId('machine-two')]
const PUBLIC_URL = 'https://podium.example.com'
// Obviously fake.
const SECRET = 'FAKE-sk-server-transfer-0001'

let base = ''
const bases: string[] = []
let sourceRoot = ''
let targetRoot = ''
let sourceKeyPath = ''
let targetKeyPath = ''
const previousEnv = {
  state: process.env.PODIUM_STATE_DIR,
  keyFile: process.env.PODIUM_VAULT_KEY_FILE,
}
const records: LogRecord[] = []
let removeSink: () => void = () => {}

/** `key` raw, in hex (both cases) and in base64 (standard and url-safe). */
function encodings(key: Buffer): Buffer[] {
  return [
    key,
    Buffer.from(key.toString('hex')),
    Buffer.from(key.toString('hex').toUpperCase()),
    Buffer.from(key.toString('base64')),
    Buffer.from(key.toString('base64url')),
  ]
}

/** Every file under `dir` whose bytes hold `key` in any encoding. */
function filesHolding(dir: string, key: Buffer): string[] {
  const needles = encodings(key)
  const found: string[] = []
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    if (needles.some((needle) => readFileSync(path).includes(needle))) found.push(path)
  }
  return found
}

function logsHolding(key: Buffer): number {
  const needles = encodings(key).map((needle) => needle.toString('latin1'))
  return records.filter((record) => {
    const text = JSON.stringify(record)
    return needles.some((needle) => text.includes(needle))
  }).length
}

/** One of the other machines' daemons, as far as the endpoint legs reach it. */
interface EndpointDaemon {
  serverUrl: string
  quiescedTransferId: string | undefined
  /** The URL it committed to and has not yet connected to. */
  committedTo: string | undefined
  /** The server its link is on: the source until it activates the committed URL. */
  connectedTo: string
  commits: number
}

/**
 * The source's links to every machine: each control message, parsed as the wire parses it,
 * goes to the target's real transfer handlers or to another machine's real endpoint handlers;
 * each answer, parsed the same way, comes back to the legs as the gateway would route it.
 */
function inProcessLinks(
  handlers: typeof import('../../apps/daemon/src/server-transfer').serverTransferHandlers,
  options: {
    /** This machine's first commit answer is lost, and it stays on the link until released. */
    loseCommitAnswerOf?: string
    /** The target's process dies here, once, while it becomes the server. */
    crashTargetAt?: ServerTransferCrashPoint
  } = {},
) {
  let targetCrashed = false
  let lostCommitAnswer = false
  let heldActivation: (() => void) | undefined
  const linked = new Set([SOURCE, TARGET, ...OTHERS])
  const daemons = new Map<string, EndpointDaemon>(
    OTHERS.map((id) => [
      id,
      {
        serverUrl: 'wss://source.example.com',
        quiescedTransferId: undefined,
        committedTo: undefined,
        connectedTo: 'source',
        commits: 0,
      },
    ]),
  )
  const answer = (machineId: typeof TARGET, reply: DaemonMessage) => {
    const parsed = DaemonMessage.parse(reply)
    if (parsed.type !== 'serverTransferResult' && parsed.type !== 'serverEndpointResult') return
    if (
      machineId === options.loseCommitAnswerOf &&
      parsed.type === 'serverEndpointResult' &&
      parsed.operation === 'commit' &&
      !lostCommitAnswer
    ) {
      lostCommitAnswer = true
      return
    }
    queueMicrotask(() => legs.onResult(machineId, parsed))
  }
  const endpointContext = (machineId: typeof TARGET, daemon: EndpointDaemon) =>
    ({
      machineId,
      send: (reply: DaemonMessage) => answer(machineId, reply),
      probeServerTransferCandidate: async () => {},
      quiesceServerEndpoint: (transferId: string) => {
        daemon.quiescedTransferId = transferId
      },
      // As the daemon's connection does: never once committed.
      resumeServerEndpoint: () => {
        if (daemon.committedTo) return
        daemon.quiescedTransferId = undefined
      },
      committedServerEndpoint: () => daemon.committedTo,
      prepareServerEndpointCommit: async (transferId: string, publicUrl: string) => {
        daemon.commits += 1
        if (daemon.quiescedTransferId !== transferId)
          throw new Error('endpoint commit does not own this daemon quiesce')
        daemon.serverUrl = publicUrl
        daemon.committedTo = publicUrl
        return publicUrl
      },
      // The daemon closes its link to the source and connects to the committed URL.
      activateServerEndpoint: (transferId: string) => {
        const activate = () => {
          if (daemon.quiescedTransferId !== transferId) return
          linked.delete(machineId)
          legs.linkClosed(machineId)
          daemon.connectedTo = daemon.serverUrl
          daemon.committedTo = undefined
        }
        if (machineId === options.loseCommitAnswerOf && !heldActivation) heldActivation = activate
        else activate()
      },
    }) as unknown as DaemonContext
  const targetContext = {
    machineId: TARGET,
    // The production import: a fresh candidate database from the package, its
    // installation section, and the server bit moved in it (POD-9043).
    importServerMove,
    restartAfterTransfer: async (expected: unknown) => expected,
    retireAfterTransfer: () => {},
    serverTransferCrashPoint: (point: ServerTransferCrashPoint) => {
      if (targetCrashed || point !== options.crashTargetAt) return
      targetCrashed = true
      throw new Error(`the target died at ${point}`)
    },
    send: (reply: DaemonMessage) => answer(TARGET, reply),
  } as unknown as DaemonContext
  const legs = serverMoveLegs({
    send: (machineId, frame) => {
      const message = ControlMessage.parse(frame)
      if (machineId === TARGET) {
        const handler = handlers[message.type as keyof typeof handlers]
        if (!handler) throw new Error(`no target handler for ${message.type}`)
        handler(targetContext, message as never)
        return
      }
      const daemon = daemons.get(machineId)
      const handler = serverEndpointHandlers[message.type as keyof typeof serverEndpointHandlers]
      if (!daemon || !handler) throw new Error(`no handler on ${machineId} for ${message.type}`)
      handler(endpointContext(machineId, daemon), message as never)
    },
    linked: (machineId) => linked.has(machineId),
    sourceMachineId: () => SOURCE,
    // A lost answer is learned at the commit's limit; the test need not wait 20 s for it.
    ...(options.loseCommitAnswerOf ? { timeoutMs: { commit: 500 } } : {}),
  })
  /** The held daemon closes its link to the source at last and connects to the new server. */
  const releaseActivation = () => heldActivation?.()
  return { legs, linked, daemons, releaseActivation }
}

/** Fresh source and target state directories and key files for one move. */
function useFreshMachines(): void {
  base = mkdtempSync(join(tmpdir(), 'podium-transfer-vault-'))
  sourceRoot = join(base, 'source-state')
  targetRoot = join(base, 'target-state')
  sourceKeyPath = join(base, 'source-config', 'podium', 'vault-source.key')
  targetKeyPath = join(base, 'target-config', 'podium', 'vault-target.key')
  bases.push(base)
  // The daemon reads its state directory and key file the way it does in production.
  process.env.PODIUM_STATE_DIR = targetRoot
  process.env.PODIUM_VAULT_KEY_FILE = targetKeyPath
  // The target is a paired daemon: only one can become the server.
  saveConfig({ mode: 'daemon', serverUrl: 'wss://source.example.com' })
}

/** The source store, serving, with the target enrolled in it. */
async function openSource(): Promise<{ source: SessionStore; owner: UserId }> {
  const source = await SessionStore.open(
    join(sourceRoot, 'podium.db'),
    { id: SOURCE },
    {
      vaultKeyFile: sourceKeyPath,
    },
  )
  primeFirstAdminMember(await firstAdminMemberId(source))
  const owner = await firstAdminMemberId(source)
  // The enrolments are setup, not the write under test. The store opens as a
  // server does, capturing changes from the end of the boot, but no registry
  // drains them into a machine-record commit here, so the machine rows are
  // seeded below the commit layer. The capture stays on for the move itself.
  await seedRows(source, async () => {
    await source.machines.upsertMachine({
      id: SOURCE,
      name: 'source',
      hostname: 'source',
      tokenHash: 'source-token-hash',
      ownerUserId: owner,
      assignment: { server: true, agentExecution: true },
    })
    await source.machines.upsertMachine({
      id: TARGET,
      name: 'target',
      hostname: 'target',
      tokenHash: 'target-token-hash',
      ownerUserId: owner,
      assignment: { server: false, agentExecution: true },
    })
  })
  // Production's writer seals the install secrets at boot (POD-8454), creating the
  // install vault's own data key; the move hands both vaults' keys over.
  await source.database.sealInstallSecrets()
  return { source, owner }
}

/** Move the server from `source` to the target daemon through the real service. */
async function moveServer(source: SessionStore, options: { loseCommitAnswerOf?: string } = {}) {
  const { serverTransferHandlers } = await import('../../apps/daemon/src/server-transfer')
  const links = inProcessLinks(serverTransferHandlers, options)
  const service = serviceFor(source, links)
  const outcome = await service.transfer(MOVE_INPUT, { reauthorize: () => {} })
  return Object.assign(outcome, {
    daemons: links.daemons,
    service,
    releaseActivation: links.releaseActivation,
  })
}

const MOVE_INPUT: ServerTransferInput = {
  target: { kind: 'machine', machineId: TARGET },
  publicUrl: PUBLIC_URL,
  bindHost: '0.0.0.0',
  confirmation: SERVER_TRANSFER_CONFIRMATION,
}

/**
 * The source's move service over `links`, as installation-services.ts builds it. A second one
 * over the same state folder and links is the source's process after a crash: the target and
 * the other machines kept running.
 */
function serviceFor(source: SessionStore, links: ReturnType<typeof inProcessLinks>) {
  // The self-hosted workspace's files sit in its state folder (`file-storage.ts`).
  const files = new LocalBlobStorage({ stateDir: sourceRoot }).forWorkspace(source.workspaceId)
  const target = () => ({
    exists: true,
    online: true,
    runsDaemon: true,
    capable: true,
    linkedHere: true,
    vaultKeyHandover: true,
  })
  return new ServerTransferService({
    stateRoot: sourceRoot,
    sourceInstanceId: 'source-instance',
    hostMachine: { id: SOURCE },
    sourceApplicationVersion: 'test',
    sourceSchemaVersion: () => source.schemaVersionForTransfer(),
    sourceWireSchemaDigest: wireSchemaDigest(),
    rpc: links.legs.rpc,
    endpointHandoff: {
      ...links.legs.endpoints,
      registeredMachineIds: async () => [SOURCE, TARGET, ...OTHERS],
      linkedHereIds: () => [...links.linked],
      probeCandidate: async () => {},
      prepareClientRelocations: async () => {},
      cancelClientRelocations: async () => {},
      relocateClients: () => {},
    },
    targetState: target,
    targetStateResolver: () => target,
    targetLinkKind: () => 'encrypted',
    // The same two-vault adapter installation-services.ts supplies: the install's
    // secrets have their own data key (POD-8454), which the transfer also hands over.
    vault: {
      state: () => source.vault.state(),
      loadedStatus: () => source.vault.loadedStatus(),
      exportDataKey: () => source.vault.exportDataKey(),
      exportInstallDataKey: () => source.database.installSecrets.installVault.exportDataKey(),
    },
    localPromotedTransfer: () => undefined,
    sourceHealthy: () => source.checkpointForTransfer(),
    checkpoint: () => source.checkpointForTransfer(),
    // The same package adapter installation-services.ts supplies.
    machinePackage: {
      schemaLevel: () => buildSchemaLevel(),
      files,
      exportPackage: async (writer) =>
        await exportWorkspace({
          database: source.database,
          workspaceId: source.workspaceId,
          files,
          vault: { exportDataKey: () => source.vault.exportDataKey() },
          installation: {
            exportInstallDataKey: () => source.database.installSecrets.installVault.exportDataKey(),
          },
          writer,
        }),
      validatePollMs: 50,
    },
    // The export reads a fenced workspace, as the running server fences it.
    fence: async () => await source.beginTransferFence(),
    releaseFence: async () => await source.endTransferFence(),
    demoteSource: () => {},
    acknowledgementTimeoutMs: 5_000,
  })
}

/** Each other machine was committed once and now connects to the new server. */
function expectOthersOnTheNewServer(daemons: ReadonlyMap<string, EndpointDaemon>): void {
  expect([...daemons.keys()]).toEqual(OTHERS)
  for (const daemon of daemons.values()) {
    expect(daemon).toMatchObject({ serverUrl: PUBLIC_URL, connectedTo: PUBLIC_URL, commits: 1 })
  }
}

describe('server transfer moves the vault key', () => {
  beforeAll(() => {
    removeSink = addSink({ name: 'transfer-vault-test', write: (record) => records.push(record) })
  })

  afterAll(() => {
    removeSink()
    if (previousEnv.state === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = previousEnv.state
    if (previousEnv.keyFile === undefined) delete process.env.PODIUM_VAULT_KEY_FILE
    else process.env.PODIUM_VAULT_KEY_FILE = previousEnv.keyFile
    for (const dir of bases) rmSync(dir, { recursive: true, force: true })
  })

  it('opens the source credential on the target and leaves no copy of the data key', async () => {
    useFreshMachines()
    // The source: a real store, a credential sealed in its vault.
    const { source, owner } = await openSource()
    const credential = await source.credentials.insert({
      ownerUserId: owner,
      label: 'Moved key',
      type: 'anthropic.api-key',
    })
    expect(await sealCredentialSecret(source, credential, SECRET, 0)).toBe(1)
    const dataKey = source.vault.exportDataKey()
    if (!dataKey) throw new Error('the source vault has no data key')
    const sourceInstallVault = source.database.installSecrets.installVault
    const installDataKey = sourceInstallVault.exportDataKey()
    if (!installDataKey) throw new Error('the source install vault has no data key')
    expect(sourceInstallVault.state()).toBe('ready')
    const sourceIdentity = await source.database.installationIdentity()
    expect(statSync(sourceKeyPath).isFile()).toBe(true)

    const outcome = await moveServer(source)
    expect(outcome, JSON.stringify(outcome.error)).toMatchObject({ ok: true, state: 'committed' })
    expectOthersOnTheNewServer(outcome.daemons)
    await source.close()

    // Acceptance 1: the credential opens on the target, under the target's own key file.
    expect(existsSync(sourceKeyPath)).toBe(false)
    expect(statSync(targetKeyPath).mode & 0o777).toBe(0o600)
    const targetProvider = await fileKeyProvider(targetKeyPath)
    const installed = openDatabase(join(targetRoot, 'podium.db'), { readOnly: true })
    try {
      const row = readWrappedDataKey(installed)
      expect(row?.keyId).toBe(targetProvider.keyId)
      expect(
        (installed.prepare('SELECT count(*) AS n FROM vault_key').get() as { n: number }).n,
      ).toBe(1)
      const installRow = readWrappedInstallDataKey(installed)
      expect(installRow).not.toBeNull()
      if (!installRow) throw new Error('the target has no wrapped install data key')
      expect(installRow.keyId).toBe(targetProvider.keyId)
      expect(
        (installed.prepare('SELECT count(*) AS n FROM install_vault_key').get() as { n: number }).n,
      ).toBe(1)
      const unwrappedInstall = await targetProvider.unwrap(installRow.wrapped)
      try {
        expect(unwrappedInstall.equals(installDataKey)).toBe(true)
      } finally {
        unwrappedInstall.fill(0)
      }
    } finally {
      installed.close()
    }
    const target = await SessionStore.open(
      join(targetRoot, 'podium.db'),
      { id: TARGET },
      {
        vaultKeyFile: targetKeyPath,
      },
    )
    try {
      expect(target.vault.state()).toBe('ready')
      expect(target.database.installSecrets.installVault.state()).toBe('ready')
      expect(await target.database.installationIdentity()).toEqual({
        ...sourceIdentity,
        generation: sourceIdentity.generation + 1,
      })
      expect(
        await withSecret(target, credential.id, async (secret) => secret.toString('utf8')),
      ).toBe(SECRET)
      // The promotion moved the server bit to the target.
      expect((await target.machines.getMachine(SOURCE))?.serviceAssignment?.server).toBe(false)
      expect((await target.machines.getMachine(TARGET))?.serviceAssignment?.server).toBe(true)
    } finally {
      await target.close()
    }

    // Acceptance 3: the search finds a canary in each place it looks...
    const canary = Buffer.alloc(32, 0x3c)
    const places = {
      sourceJournal: join(sourceRoot, '.server-transfer'),
      targetStage: join(targetRoot, '.server-transfer'),
      targetState: targetRoot,
    }
    for (const [name, dir] of Object.entries(places)) {
      const planted = join(dir, `canary-${name}-${randomUUID()}.txt`)
      writeFileSync(planted, `canary ${canary.toString('base64')}\n`)
      expect(filesHolding(dir, canary)).toContain(planted)
      rmSync(planted)
    }
    createLogger('test:canary').warn('canary', { value: canary.toString('hex') })
    expect(logsHolding(canary)).toBe(1)
    expect(records.length).toBeGreaterThan(1)

    // ...and neither the workspace nor the install data key in any of them.
    for (const dir of Object.values(places)) {
      expect(filesHolding(dir, dataKey)).toEqual([])
      expect(filesHolding(dir, installDataKey)).toEqual([])
    }
    expect(logsHolding(dataKey)).toBe(0)
    expect(logsHolding(installDataKey)).toBe(0)
    dataKey.fill(0)
    installDataKey.fill(0)
  }, 120_000)

  it('moves an empty workspace vault; the target makes its own data key at its first seal', async () => {
    useFreshMachines()
    const { source, owner } = await openSource()
    expect(source.vault.state()).toBe('empty')
    expect(source.database.installSecrets.installVault.state()).toBe('ready')
    const sourceIdentity = await source.database.installationIdentity()

    const outcome = await moveServer(source)
    expect(outcome, JSON.stringify(outcome.error)).toMatchObject({ ok: true, state: 'committed' })
    expectOthersOnTheNewServer(outcome.daemons)
    await source.close()
    // The install vault's key moved, so the target has its own outside key file;
    // the workspace vault is still empty until its first seal.
    expect(statSync(targetKeyPath).mode & 0o777).toBe(0o600)
    const targetProvider = await fileKeyProvider(targetKeyPath)

    const target = await SessionStore.open(
      join(targetRoot, 'podium.db'),
      { id: TARGET },
      {
        vaultKeyFile: targetKeyPath,
      },
    )
    try {
      expect(target.vault.state()).toBe('empty')
      expect(target.database.installSecrets.installVault.state()).toBe('ready')
      expect(await target.database.installationIdentity()).toEqual({
        ...sourceIdentity,
        generation: sourceIdentity.generation + 1,
      })
      const credential = await target.credentials.insert({
        ownerUserId: owner,
        label: 'Added after the move',
        type: 'openai.api-key',
      })
      expect(await sealCredentialSecret(target, credential, `${SECRET}-new`, 0)).toBe(1)
      expect(target.vault.state()).toBe('ready')
      expect(statSync(targetKeyPath).mode & 0o777).toBe(0o600)
      expect((await target.vault.status()).keyId).toBe(targetProvider.keyId)
      expect(
        await withSecret(target, credential.id, async (secret) => secret.toString('utf8')),
      ).toBe(`${SECRET}-new`)
    } finally {
      await target.close()
    }
  }, 120_000)

  it('a daemon that committed, lost its answer and is still on the link is not resumed: it left', async () => {
    useFreshMachines()
    const { source } = await openSource()
    const [lost, other] = OTHERS

    const outcome = await moveServer(source, { loseCommitAnswerOf: lost })
    expect(outcome).toMatchObject({ ok: false, state: 'commit-uncertain' })
    // The daemon wrote the new URL; its link to the source has not closed yet.
    expect(outcome.daemons.get(lost)).toMatchObject({
      serverUrl: PUBLIC_URL,
      committedTo: PUBLIC_URL,
      connectedTo: 'source',
      commits: 1,
    })

    // The recovery asks it to resume. It answers "already committed" and stays committed.
    await expect(outcome.service.recover()).resolves.toEqual({ outcome: 'resolved-committed' })
    expect(outcome.service.status()?.record).toMatchObject({
      endpointCommitSentMachineIds: [],
      endpointCommittedMachineIds: [other],
      endpointLeftMachineIds: [lost],
    })
    expect(outcome.daemons.get(lost)?.quiescedTransferId).toBeDefined()

    outcome.releaseActivation()
    // One commit each, never a second; both now on the new server.
    expectOthersOnTheNewServer(outcome.daemons)
    await source.close()
  }, 120_000)
})

/**
 * THE TARGET DIES WHILE IT BECOMES THE SERVER (POD-9212). Its stage can no longer be dropped, so
 * the one way on is to run its promotion again: the check of the new server does that.
 */
describe('a server move whose target crashes during its promotion', () => {
  for (const point of [
    'after-promoting-journal',
    'after-install-before-journal',
    'after-install-before-config',
    'after-config-before-health',
    'after-health-before-proof',
  ] as const) {
    it(`at ${point}: the check of the new server finishes the move`, async () => {
      useFreshMachines()
      const { source } = await openSource()
      const { serverTransferHandlers } = await import('../../apps/daemon/src/server-transfer')
      const links = inProcessLinks(serverTransferHandlers, { crashTargetAt: point })
      const service = serviceFor(source, links)
      expect(await service.transfer(MOVE_INPUT, { reauthorize: () => {} })).toMatchObject({
        ok: false,
        state: 'commit-uncertain',
      })
      await expect(service.recover()).resolves.toEqual({ outcome: 'resolved-committed' })
      expectOthersOnTheNewServer(links.daemons)
      await source.close()
      const target = await SessionStore.open(
        join(targetRoot, 'podium.db'),
        { id: TARGET },
        { vaultKeyFile: targetKeyPath },
      )
      try {
        expect((await target.machines.getMachine(TARGET))?.serviceAssignment?.server).toBe(true)
        expect((await target.machines.getMachine(SOURCE))?.serviceAssignment?.server).toBe(false)
      } finally {
        await target.close()
      }
    }, 120_000)
  }
})

/** The target's move stages still on disk (each a folder named by its transfer id). */
function targetStages(): string[] {
  const root = join(targetRoot, '.server-transfer')
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^[0-9a-f-]{36}$/i.test(entry.name))
    .filter((entry) => existsSync(join(root, entry.name, 'state.json')))
    .map((entry) => entry.name)
}

/**
 * A CRASH OF THE SOURCE AT EVERY STEP of the journal's own list, for the machine target
 * (POD-9043 acceptance 4): the source process dies with the step recorded and not taken; the
 * target and the other machines keep running. A new process over the same state folder
 * recovers: before `promote` it aborts (the target drops its stage, nothing is installed there,
 * the source serves its credential again); from `endpoint-commit` on it finishes the move.
 */
describe('a server move to a machine recovers from a crash at every step', () => {
  afterAll(() => {
    if (previousEnv.state === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = previousEnv.state
    if (previousEnv.keyFile === undefined) delete process.env.PODIUM_VAULT_KEY_FILE
    else process.env.PODIUM_VAULT_KEY_FILE = previousEnv.keyFile
    for (const dir of bases) rmSync(dir, { recursive: true, force: true })
  })

  const before: readonly ServerMoveStep[] = [
    'open',
    'stage',
    'validate',
    'probe',
    'fence',
    'final-stage',
    'final-validate',
    'promote',
  ]
  // The step list is the journal's own: a step added there and not here fails this line.
  expect([...before, 'endpoint-commit', 'retire']).toEqual([...SERVER_MOVE_STEPS])

  for (const step of SERVER_MOVE_STEPS) {
    it(`a crash at step ${step}, then recovery, ends ${before.includes(step) ? 'aborted' : 'moved'}`, async () => {
      useFreshMachines()
      const { source, owner } = await openSource()
      const credential = await source.credentials.insert({
        ownerUserId: owner,
        label: 'Moved key',
        type: 'anthropic.api-key',
      })
      expect(await sealCredentialSecret(source, credential, SECRET, 0)).toBe(1)
      const { serverTransferHandlers } = await import('../../apps/daemon/src/server-transfer')
      const links = inProcessLinks(serverTransferHandlers)

      // The source dies at the step: nothing after it runs. Its open files close, as the system
      // closes a dead process's files; the lock file stays.
      const dying = serviceFor(source, links)
      void dying.transfer(
        MOVE_INPUT,
        { reauthorize: () => {} },
        {
          operationId: `op-${step}`,
          crash: async (point) => {
            if (point !== `step:${step}`) return
            const lock = (dying as unknown as { lock: { handle?: { close(): Promise<void> } } })
              .lock
            await lock.handle?.close()
            lock.handle = undefined
            await new Promise<void>(() => {})
          },
        },
      )
      await vi.waitFor(
        () =>
          expect(
            new TransferJournal(join(sourceRoot, '.server-transfer')).read()?.record.step,
          ).toBe(step),
        { timeout: 60_000, interval: 50 },
      )

      // A new process over the same state folder, the same machines.
      const recovered = await serviceFor(source, links).recover()

      if (before.includes(step)) {
        expect(recovered).toEqual({ outcome: 'resolved-aborted' })
        expect(new TransferJournal(join(sourceRoot, '.server-transfer')).read()?.state).toBe(
          'aborted',
        )
        expect(targetStages()).toEqual([])
        expect(existsSync(join(targetRoot, 'podium.db'))).toBe(false)
        // The source serves again: its vault opens the credential under its own key file.
        expect(existsSync(sourceKeyPath)).toBe(true)
        expect(
          await withSecret(source, credential.id, async (secret) => secret.toString('utf8')),
        ).toBe(SECRET)
        await source.close()
        return
      }
      expect(recovered).toEqual({ outcome: 'resolved-committed' })
      expectOthersOnTheNewServer(links.daemons)
      await source.close()
      const target = await SessionStore.open(
        join(targetRoot, 'podium.db'),
        { id: TARGET },
        { vaultKeyFile: targetKeyPath },
      )
      try {
        expect(
          await withSecret(target, credential.id, async (secret) => secret.toString('utf8')),
        ).toBe(SECRET)
        expect((await target.machines.getMachine(TARGET))?.serviceAssignment?.server).toBe(true)
        expect((await target.machines.getMachine(SOURCE))?.serviceAssignment?.server).toBe(false)
      } finally {
        await target.close()
      }
    }, 180_000)
  }
})
