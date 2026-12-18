import { Database } from 'bun:sqlite'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { asMachineId, asUserId } from '@podium/model'
import { saveConfig } from '@podium/runtime/config'
import { resolveInstanceId } from '@podium/runtime/instance'
import { applyMode } from '@podium/runtime/setup'
import { prepareSetupEnrollment } from '@podium/runtime/setup-enrollment'
import { installSecretsAt, readOrCreateUpdateSigningKey } from '@podium/runtime/update-signing-key'
import { resolveVaultKeyPath } from '@podium/runtime/vault-key'
import { completePreauthorizedSetup } from '../../../apps/server/src/setup-enrollment'
import { openTestStore } from '../../../apps/server/src/test-support/open-test-store'
import {
  cookieOf,
  httpsFacts,
  openTestIdentity,
} from '../../../apps/server/src/test-support/test-identity'

type Role = 'source' | 'target' | 'observer'

interface ProcessEvidence {
  role: Role
  supervisorPid: number
  primaryPid: number | null
  primaryExited: boolean
  config: Record<string, unknown> | null
  connectivity: Record<string, unknown> | null
  sourceJournal: Record<string, unknown> | null
  transferStages: Array<Record<string, unknown>>
  machineId: string | null
  issueTitles: string[]
  health: boolean
  sentinels: {
    artifact: boolean
    transcript: boolean
    agentAfterTransfer: boolean
    largeArtifactBytes: number | null
  }
  processes: string[]
  recordedAt: string
}

const role = process.argv[2] as Role | undefined
if (role !== 'source' && role !== 'target' && role !== 'observer')
  throw new Error('usage: machine-supervisor.ts source|target|observer')

const stateRoot = process.env.PODIUM_STATE_DIR
if (!stateRoot || stateRoot === '/' || stateRoot.includes('.podium')) {
  throw new Error(`refusing unsafe acceptance state root: ${stateRoot ?? '(missing)'}`)
}

const coordRoot = '/coord'
const repoRoot = '/fixture-repo'
mkdirSync(stateRoot, { recursive: true })
mkdirSync(process.env.PODIUM_AGENT_HOME ?? '/agent-home', { recursive: true })
mkdirSync(coordRoot, { recursive: true })
mkdirSync(repoRoot, { recursive: true })
mkdirSync('/fixture-web', { recursive: true })
if (role === 'source') applyMode({ mode: 'all-in-one' })
if (!existsSync(join(repoRoot, '.git'))) {
  const init = Bun.spawnSync(['git', 'init', '-q', repoRoot])
  if (init.exitCode !== 0) throw new Error(`git init failed: ${init.stderr.toString()}`)
  writeFileSync(join(repoRoot, 'README.md'), 'disposable server-transfer fixture\n')
}

/**
 * THE SOURCE'S OWNER, signed in (POD-9081). A server with no login password serves only its
 * own machine, and the scenario client is another container: the source gets an owner with a
 * password before its first boot, and the scenario reads that owner's sign-in cookie from
 * `/coord/owner-cookie`. The target serves the same sign-in after the move (the package's
 * installation section carries it).
 */
async function seedSourceOwner(): Promise<void> {
  const cookiePath = join(coordRoot, 'owner-cookie')
  if (existsSync(cookiePath)) return
  const request = prepareSetupEnrollment(true, true, stateRoot)
  const store = await openTestStore(join(stateRoot, 'podium.db'), asMachineId(request.machineId))
  try {
    const installation = await store.secrets.installationIdentity()
    // Before the first boot there is no vault key yet: create it where the server will look.
    readOrCreateUpdateSigningKey(stateRoot, {
      allowCreate: true,
      secrets: installSecretsAt(resolveVaultKeyPath(process.env, resolveInstanceId(process.env))),
    })
    const identity = await openTestIdentity(store)
    await completePreauthorizedSetup(
      store,
      identity.credentials,
      installation.installationId,
      request,
    )
    const owner = (await store.users.list()).find((member) => member.role === 'admin')
    if (!owner) throw new Error('source setup created no owner')
    await identity.credentials.setEmail(asUserId(owner.id), 'owner@example.test')
    await identity.credentials.setPassword(asUserId(owner.id), 'transfer-owner-password')
    // The machines reach the servers over plain ws on the fixture's internal network: it is
    // declared trusted, as an operator declares a VPN, or the move hands no credentials over.
    const settings = await store.settings.getSettings()
    await store.settings.setSettings({
      ...settings,
      daemonLink: {
        ...settings.daemonLink,
        trustedNetworks: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
      },
    })
    // A sign-in from another machine needs HTTPS: the scenario stands in for the TLS proxy
    // (compose.yml), so the cookie is the HTTPS variant.
    const cookie = cookieOf(
      await identity.signIn(
        { email: 'owner@example.test', password: 'transfer-owner-password' },
        httpsFacts(),
      ),
    )
    const temp = `${cookiePath}.${process.pid}.tmp`
    writeFileSync(temp, `${cookie}\n`)
    renameSync(temp, cookiePath)
  } finally {
    await store.close()
  }
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

function issueTitles(): string[] {
  if (!existsSync(join(stateRoot, 'podium.db'))) return []
  const db = new Database(join(stateRoot, 'podium.db'), { readonly: true })
  try {
    return (
      db.query('SELECT title FROM issues ORDER BY created_at').all() as Array<{ title: string }>
    ).map((row) => row.title)
  } catch {
    return []
  } finally {
    db.close()
  }
}

function transferStages(): Array<Record<string, unknown>> {
  const root = join(stateRoot, '.server-transfer')
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[0-9a-f-]{36}$/i.test(entry.name))
      .map((entry) => readJson(join(root, entry.name, 'state.json')))
      .filter((entry): entry is Record<string, unknown> => entry !== null)
  } catch {
    return []
  }
}

function processLines(): string[] {
  const result = Bun.spawnSync(['ps', '-eo', 'pid=,args='])
  if (result.exitCode !== 0) return []
  return result.stdout
    .toString()
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.includes('scripts/cli.ts') ||
        line.includes('machine-supervisor.ts') ||
        line.includes('/usr/bin/abduco'),
    )
}

/** A file's size, or null when it is not there. */
function sizeOf(path: string): number | null {
  try {
    return statSync(path).size
  } catch {
    return null
  }
}

let primary: ReturnType<typeof Bun.spawn> | undefined
let primaryExited = false

async function writeEvidence(): Promise<void> {
  let health = false
  try {
    const response = await fetch('http://127.0.0.1:18787/health')
    health = response.ok && (await response.text()) === 'ok'
  } catch {
    health = false
  }
  const evidence: ProcessEvidence = {
    role,
    supervisorPid: process.pid,
    primaryPid: primary?.pid ?? null,
    primaryExited,
    config: readJson(join(stateRoot, 'config.json')),
    // The machine's connectivity lives in its machine.json (connectivity.json is gone).
    connectivity:
      (readJson(join(stateRoot, 'machine.json'))?.connectivity as Record<string, unknown> | null) ??
      null,
    sourceJournal: readJson(join(stateRoot, '.server-transfer', 'journal.json')),
    transferStages: transferStages(),
    issueTitles: health ? issueTitles() : [],
    machineId: existsSync(join(stateRoot, 'machine.id'))
      ? readFileSync(join(stateRoot, 'machine.id'), 'utf8').trim()
      : null,
    health,
    sentinels: {
      artifact: existsSync(join(stateRoot, 'artifacts', 'docker-transfer.txt')),
      transcript: existsSync(join(stateRoot, 'transcripts', 'docker-transfer.txt')),
      agentAfterTransfer: existsSync(join(stateRoot, 'agent-after-transfer.txt')),
      largeArtifactBytes: sizeOf(join(stateRoot, 'artifacts', 'docker-large.bin')),
    },
    processes: processLines(),
    recordedAt: new Date().toISOString(),
  }
  const path = join(coordRoot, `${role}-evidence.json`)
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(evidence, null, 2)}\n`)
  renameSync(temp, path)
}

async function waitForPairCode(): Promise<string> {
  const path = join(coordRoot, role === 'observer' ? 'observer-pair-code' : 'pair-code')
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const code = readFileSync(path, 'utf8').trim()
      if (code) return code
    }
    await Bun.sleep(50)
  }
  throw new Error('target timed out waiting for the source pairing code')
}

if (role === 'target' || role === 'observer') {
  saveConfig({
    mode: 'daemon',
    serverUrl:
      role === 'target'
        ? (process.env.PODIUM_TRANSFER_SOURCE_URL ?? 'ws://control-proxy:18789')
        : 'ws://source:18787',
    pairCode: await waitForPairCode(),
  })
}

if (role === 'source') await seedSourceOwner()

const evidenceTimer = setInterval(() => void writeEvidence(), 100)
evidenceTimer.unref()
await writeEvidence()

const cli = join('/workspace', 'scripts', 'cli.ts')
const args = [process.execPath, '--conditions=@podium/source', cli, 'parent', '--takeover']

primary = Bun.spawn(args, {
  cwd: repoRoot,
  env: process.env,
  stdin: 'ignore',
  stdout: 'inherit',
  stderr: 'inherit',
})

let restartRequested = false
const restartTimer = setInterval(() => {
  if (role === 'source' && !restartRequested && existsSync(join(coordRoot, 'restart-source'))) {
    restartRequested = true
    writeFileSync(join(coordRoot, 'restart-source-ack'), String(Date.now()) + '\n')
    primary?.kill('SIGKILL')
  }
}, 25)
restartTimer.unref()

const terminate = (): void => {
  clearInterval(restartTimer)
  clearInterval(evidenceTimer)
  try {
    primary?.kill('SIGTERM')
  } catch {
    // Compose teardown can race a process that already handed its role over.
  }
  process.exit(0)
}
process.on('SIGINT', terminate)
process.on('SIGTERM', terminate)

const exitCode = await primary.exited
clearInterval(restartTimer)
primaryExited = true
await writeEvidence()
console.log(`[transfer-fixture:${role}] primary exited ${exitCode}`)

const interruptedJournal = readJson(join(stateRoot, '.server-transfer', 'journal.json'))
const interruptedState = interruptedJournal?.state
if (
  role === 'source' &&
  typeof interruptedState === 'string' &&
  [
    'preparing',
    'staged',
    'validated',
    'fence-pending',
    'source-fenced',
    'committing',
    'commit-uncertain',
  ].includes(interruptedState)
) {
  primaryExited = false
  primary = Bun.spawn(
    [process.execPath, '--conditions=@podium/source', cli, 'parent', '--takeover'],
    {
      cwd: repoRoot,
      env: process.env,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )
  await writeEvidence()
  console.log(
    '[transfer-fixture:' + role + '] relaunched parent for ' + interruptedState + ' recovery',
  )
  const recoveryExitCode = await primary.exited
  primaryExited = true
  await writeEvidence()
  console.log(`[transfer-fixture:${role}] recovery process exited ${recoveryExitCode}`)
}

console.log(`[transfer-fixture:${role}] supervisor retaining container`)
await new Promise(() => {})
