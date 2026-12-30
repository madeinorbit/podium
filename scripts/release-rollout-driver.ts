/**
 * One rollout of `release-rollout.ts`, run INSIDE the previous release's checkout: every import
 * below resolves to that release, so its own code creates its state, signs its packages and reads
 * its answers. It must therefore keep to what the last stable release already had.
 *
 *   bun --conditions=@podium/source scripts/release-rollout-driver.ts <work> <old> <candidate>
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asUserId } from '@podium/model'
import { Operation, ReleaseProposal } from '@podium/protocol'
import { hashPassword } from '@podium/runtime/auth-store'
import { ensureInstanceStateIdentity } from '@podium/runtime/instance'
import { encodeJoin } from '@podium/runtime/join'
import { prepareSetupEnrollment } from '@podium/runtime/setup-enrollment'
import * as signingKeys from '@podium/runtime/update-signing-key'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import {
  buildBundlesDir,
  mintBuildId,
  prepareBuildRecordDir,
  readBuildRecord,
  writeBuildRecord,
} from '../apps/server/src/modules/updates/build-record'
import {
  devBundleFileName,
  devBundleKeyFingerprint,
  developmentPlatformTarget,
} from '../apps/server/src/modules/updates/dev-bundle'
import { writeDevPublisherState } from '../apps/server/src/modules/updates/dev-publisher-state'
import { completePreauthorizedSetup } from '../apps/server/src/setup-enrollment'
import { loginTestClient } from '../apps/server/src/test-support/client-auth'
import { openTestStore } from '../apps/server/src/test-support/open-test-store'

const [work, oldRoot, candidateRoot] = process.argv.slice(2) as [string, string, string]
const PASSWORD = 'release-rollout-password'
const HUB_MACHINE = '00000000-0000-4000-8000-000000009187'
const started = Date.now()
const say = (message: string): void =>
  console.log(`[release-rollout ${((Date.now() - started) / 1000).toFixed(0)}s] ${message}`)

interface Install {
  name: string
  instance: string
  state: string
  home: string
  bin: string
  ports: [server: number, hook: number, relay: number]
}

const taken = new Set<number>()
function freePort(): number {
  for (;;) {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = Number(probe.port)
    probe.stop(true)
    if (taken.has(port)) continue
    taken.add(port)
    return port
  }
}

function install(name: string, instance: string, binary: string, version: string): Install {
  const dir = join(work, name)
  const made: Install = {
    name,
    instance,
    state: join(dir, 'state'),
    home: join(dir, 'home'),
    bin: join(dir, 'install'),
    ports: [freePort(), freePort(), freePort()],
  }
  for (const path of [made.state, made.home, made.bin]) mkdirSync(path, { recursive: true })
  copyFileSync(binary, join(made.bin, 'podium'))
  writeFileSync(join(made.bin, 'VERSION'), `${version}\n`)
  return made
}

const vaultKey = (at: Install): string => `${at.state}.vault.key`

/** Only what is named here reaches an install: nothing of the host's own Podium does. */
function envOf(at: Install, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: at.home,
    USER: process.env.USER,
    LANG: 'C.UTF-8',
    SHELL: '/bin/bash',
    NODE_ENV: 'production',
    PODIUM_DEVELOPMENT: '1',
    PODIUM_INSTANCE: at.instance,
    PODIUM_STATE_DIR: at.state,
    PODIUM_VAULT_KEY_FILE: vaultKey(at),
    PODIUM_AGENT_HOME: at.home,
    PODIUM_HOST: '127.0.0.1',
    PODIUM_PORT: String(at.ports[0]),
    PODIUM_HOOK_PORT: String(at.ports[1]),
    PODIUM_AGENT_RELAY_PORT: String(at.ports[2]),
    PODIUM_NO_RELAY: '1',
    PODIUM_NO_SCOPE: '1',
    PODIUM_UPDATE_FEED_POLLING: 'off',
    // `TEST_CONNECT_ENV` of test-hermetic-connect.ts, which the previous release may not have.
    PODIUM_CONNECT: 'off',
    PODIUM_CONNECT_URL: 'https://connect.invalid',
    PODIUM_LOG_LEVEL: 'info', // How a link was dialled is logged as information.
    ...extra,
  }
}

async function podium(
  at: Install,
  args: string[],
  extra: Record<string, string> = {},
): Promise<void> {
  const child = spawn(join(at.bin, 'podium'), args, {
    cwd: work,
    env: envOf(at, extra),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += String(chunk)
    })
  const code = await new Promise<number | null>((resolve) => {
    const limit = setTimeout(() => child.kill('SIGKILL'), 120_000)
    child.once('exit', (exit) => {
      clearTimeout(limit)
      resolve(exit)
    })
  })
  if (code !== 0) throw new Error(`${at.name}: podium ${args[0] ?? ''} exited ${code}\n${output}`)
}

async function until<T>(
  what: string,
  read: () => Promise<T | undefined | false>,
  limitMs = 120_000,
): Promise<T> {
  const deadline = Date.now() + limitMs
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await read()
      if (value) {
        say(what)
        return value
      }
      last = undefined
    } catch (error) {
      // The server is replaced on the way; a request may meet the gap.
      last = error
    }
    await Bun.sleep(200)
  }
  throw new Error(`timed out waiting for: ${what}${last ? ` (${last})` : ''}`)
}

/** Compile a tree's CLI as `scripts/build-bun.ts` does, with every worker that tree embeds. */
function compile(root: string, version: string, sourceSha: string): string {
  const workers = execFileSync('git', ['-C', root, 'ls-files', '*-embed.ts'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .flatMap((file) => {
      const text = readFileSync(join(root, file), 'utf8')
      return [...text.matchAll(/_WORKER_ENTRY = '([^']+)'/g)].map((match) => String(match[1]))
    })
  if (workers.length === 0) throw new Error(`no embedded worker found in ${root}`)
  const outfile = join(work, `podium-${sourceSha}`)
  execFileSync(
    'bun',
    [
      'build',
      '--compile',
      '--conditions=@podium/source',
      '--define',
      `process.env.PODIUM_APP_VERSION=${JSON.stringify(version)}`,
      '--define',
      `process.env.PODIUM_SOURCE_SHA=${JSON.stringify(sourceSha)}`,
      'scripts/cli-compiled.ts',
      ...workers,
      '--outfile',
      outfile,
    ],
    { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] },
  )
  say(`compiled ${version}`)
  return outfile
}

const headOf = (root: string): string =>
  execFileSync('git', ['-C', root, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim()

/** The next patch of a tree's version, which orders above everything it released. */
function nextPatch(root: string): string {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    version: string
  }
  const [major, minor, patch] = version.split(/[.-]/).map(Number)
  return `${major}.${minor}.${(patch ?? 0) + 1}`
}

async function appVersion(at: Install): Promise<string | undefined> {
  const response = await fetch(`http://127.0.0.1:${at.ports[0]}/version`).catch(() => undefined)
  return response?.ok ? ((await response.json()) as { appVersion: string }).appVersion : undefined
}

interface DaemonHealth {
  state: string
  processId: number
  appVersion?: string
  lastHelloOkAt?: string
}
function daemonHealth(at: Install): DaemonHealth | undefined {
  try {
    return JSON.parse(readFileSync(join(at.state, 'run/daemon-health.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/** The daemon and the supervisor above it, by process id. */
function processesOf(at: Install): string {
  const daemon = daemonHealth(at)?.processId
  const parent = execFileSync('ps', ['-o', 'ppid=', '-p', String(daemon)], { encoding: 'utf8' })
  return `daemon ${daemon}, supervisor ${parent.trim()}`
}

interface LogLine {
  ts: string
  level: string
  msg: string
  v?: string
}
/** What one role of an install (`server`, `daemon`, `parent`) logged, oldest first. */
function logOf(at: Install, role: string): LogLine[] {
  const file = join(at.state, 'logs', `${role}.ndjson`)
  if (!existsSync(file)) return [] // Nothing logged yet.
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogLine)
}
/** When the daemon or the supervisor of an install dialled without asking the live directory. */
const plainDials = (at: Install, role: string): string[] =>
  logOf(at, role)
    .filter((line) => line.msg.includes('linking without the live directory'))
    .map((line) => line.ts)

/** What an install logged as a warning or an error, for a failed run. */
function complaints(at: Install): string {
  const dir = join(at.state, 'logs')
  if (!existsSync(dir)) return '(no logs)'
  return readdirSync(dir)
    .filter((file) => file.endsWith('.ndjson'))
    .flatMap((file) =>
      readFileSync(join(dir, file), 'utf8')
        .split('\n')
        .filter(
          (line) =>
            /"level":"(warn|error|fatal)"/.test(line) && !/event-loop stall|slow rpc/.test(line),
        )
        .slice(-25)
        .map((line) => `  ${at.name}/${file}: ${line.slice(0, 600)}`),
    )
    .join('\n')
}

async function seedHub(hub: Install): Promise<{ cookie?: string; privateKey: string }> {
  Object.assign(process.env, {
    PODIUM_INSTANCE: hub.instance,
    PODIUM_STATE_DIR: hub.state,
    PODIUM_VAULT_KEY_FILE: vaultKey(hub),
  })
  ensureInstanceStateIdentity({ instanceId: hub.instance as never, dir: hub.state })
  writeFileSync(join(hub.state, 'machine.id'), HUB_MACHINE)
  const request = prepareSetupEnrollment(true, true, hub.state)
  const store = await openTestStore(join(hub.state, 'podium.db'), asMachineId(HUB_MACHINE))
  try {
    const installation = await store.secrets.installationIdentity()
    const { privateKey } = signingKeys.readOrCreateUpdateSigningKey(hub.state, {
      allowCreate: true,
      // Releases up to v0.4.0 keep the key without a codec.
      ...('installSecretsAt' in signingKeys
        ? { secrets: signingKeys.installSecretsAt(vaultKey(hub)) }
        : {}),
    } as Parameters<typeof signingKeys.readOrCreateUpdateSigningKey>[1])
    // v0.3.1 stores credentials on the member. Its setup takes a password hash
    // and its own HTTP login helper can sign in once the server is running.
    if (!existsSync(join(oldRoot, 'apps/server/src/test-support/test-identity.ts'))) {
      const enroll = completePreauthorizedSetup as unknown as (
        db: typeof store,
        installationId: string,
        setup: typeof request,
        passwordHash: string,
      ) => Promise<unknown>
      await enroll(store, installation.installationId, request, await hashPassword(PASSWORD))
      return { privateKey }
    }
    const { cookieOf, httpsFacts, openTestIdentity } = await import(
      '../apps/server/src/test-support/test-identity'
    )
    const identity = await openTestIdentity(store)
    await completePreauthorizedSetup(
      store,
      identity.credentials,
      installation.installationId,
      request,
    )
    const owner = (await store.users.list()).find((member) => member.role === 'admin')
    if (!owner) throw new Error('the setup created no owner')
    const email = 'owner@example.test'
    await identity.credentials.setEmail(asUserId(owner.id), email)
    await identity.credentials.setPassword(asUserId(owner.id), PASSWORD)
    const facts = { ...httpsFacts(), scheme: 'http' as const, sameMachine: true }
    const cookie = cookieOf(await identity.signIn({ email, password: PASSWORD }, facts))
    return { cookie, privateKey }
  } finally {
    await store.close()
  }
}

// biome-ignore lint/suspicious/noExplicitAny: the router is the previous release's, whichever it is.
type Api = any

/** Put a finished, signed build of the proposal into the hub's ledger and approve it. */
async function publish(
  hub: Install,
  api: Api,
  privateKey: string,
  proposal: ReleaseProposal,
  binary: string,
  stamp: string,
): Promise<string | undefined> {
  const platform = developmentPlatformTarget()
  const buildId = mintBuildId(stamp, proposal.headSha)
  const file = devBundleFileName(proposal.version, stamp, platform)
  prepareBuildRecordDir(hub.state, buildId)
  const pack = join(work, `package-${stamp}`)
  mkdirSync(join(pack, 'headless'), { recursive: true })
  copyFileSync(binary, join(pack, 'headless/podium'))
  writeFileSync(join(pack, 'headless/VERSION'), `${proposal.version}\n`)
  const archive = join(buildBundlesDir(hub.state, buildId), file)
  execFileSync('tar', ['-czf', archive, '-C', pack, 'headless'])
  rmSync(pack, { recursive: true, force: true })
  const bytes = readFileSync(archive)
  const signature = sign(
    null,
    bytes,
    createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' }),
  ).toString('base64')
  writeFileSync(`${archive}.sig`, signature)
  const at = new Date().toISOString()
  writeBuildRecord(hub.state, {
    recordVersion: 1,
    buildId,
    approvedSha: proposal.headSha,
    version: proposal.version,
    platforms: [platform],
    client: null,
    artifacts: [
      {
        platform,
        file,
        size: bytes.length,
        digest: `sha256-${createHash('sha256').update(bytes).digest('base64')}`,
        signature,
      },
    ],
    signingKeyFingerprint: devBundleKeyFingerprint(privateKey),
    startedAt: at,
    outcome: 'signed',
    outcomeAt: at,
  })
  await api.updates.approveProposal.mutate({ headSha: proposal.headSha, version: proposal.version })
  return await until(`the hub answered the release ${proposal.version}`, async () => {
    const answered = await api.updates.proposal.query()
    if (answered?.state === 'failed') return String(answered.failure?.logs ?? 'refused')
    return readBuildRecord(hub.state, buildId)?.outcome === 'published' ? 'published' : undefined
  })
}

const pendingProposal = (api: Api, headSha: string): Promise<ReleaseProposal> =>
  until(`the hub proposes ${headSha}`, async () => {
    const proposal = await api.updates.proposal.query()
    return proposal?.state === 'pending' && proposal.headSha.startsWith(headSha)
      ? ReleaseProposal.parse(proposal)
      : undefined
  })

async function main(): Promise<void> {
  const base = [nextPatch(oldRoot), nextPatch(candidateRoot)]
    .sort(Bun.semver.order)
    .at(-1) as string
  const oldVersion = `${base}-dev.1+${headOf(oldRoot)}`
  const oldBinary = compile(oldRoot, oldVersion, headOf(oldRoot))
  const hub = install('hub', 'default', oldBinary, oldVersion)
  const member = install('member', 'blue', oldBinary, oldVersion)

  // The release source the hub publishes from: this candidate, first with a commit on top that
  // truthfully states a daemon that cannot link to any server so old.
  const source = join(work, 'source')
  execFileSync('git', ['clone', '--quiet', '--shared', candidateRoot, source])
  const inSource = (...args: string[]): void => {
    execFileSync('git', ['-C', source, ...args], { stdio: ['ignore', 'ignore', 'inherit'] })
  }
  const wireFile = join(source, 'packages/protocol/src/version.ts')
  const wireText = readFileSync(wireFile, 'utf8')
  const unlinkable = wireText.replace(
    /export const (MIN_)?DAEMON_WIRE_VERSION = \d+/g,
    (_line, floor: string | undefined) => `export const ${floor ?? ''}DAEMON_WIRE_VERSION = 9000`,
  )
  if (unlinkable === wireText) throw new Error('the candidate states no daemon wire version')
  writeFileSync(wireFile, unlinkable)
  const author = ['-c', 'user.name=Release rollout', '-c', 'user.email=person@example.com']
  inSource(...author, 'commit', '--quiet', '--all', '--message', 'A release that cannot link')

  const { cookie: seededCookie, privateKey } = await seedHub(hub)
  writeFileSync(
    join(hub.state, 'config.json'),
    JSON.stringify({
      mode: 'all-in-one',
      persistence: 'detached',
      port: hub.ports[0],
      updateChannel: 'dev',
    }),
  )
  writeDevPublisherState({ base, counter: 1, retainedArtifacts: [] }, hub.state)

  // The hub listens on loopback; another machine, and the package address, need a real one.
  const address = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address
  if (!address) throw new Error('this host has no address besides loopback')
  const forward = createServer((from) => {
    const to = connect(hub.ports[0], '127.0.0.1')
    from.pipe(to)
    to.pipe(from)
    for (const [one, other] of [
      [from, to],
      [to, from],
    ] as const) {
      one.on('error', () => other.destroy())
      one.on('close', () => other.destroy())
    }
  })
  await new Promise<void>((resolve) => forward.listen(hub.ports[0], address, resolve))
  const hubEnv = {
    PODIUM_DEV_SOURCE_ROOT: source,
    PODIUM_DEV_ARTIFACT_BASE_URL: `http://${address}:${hub.ports[0]}`,
    // The hub installs the source's dependencies before it publishes.
    BUN_INSTALL_CACHE_DIR: execFileSync('bun', ['pm', 'cache'], { encoding: 'utf8' }).trim(),
  }
  try {
    await podium(hub, [], hubEnv)
    await until('the old server runs', async () => (await appVersion(hub)) === oldVersion)
    const origin = `http://127.0.0.1:${hub.ports[0]}`
    let cookie =
      seededCookie ?? (await loginTestClient({ origin, password: PASSWORD })).cookieHeader
    const api: Api = createTRPCClient({
      links: [
        httpBatchLink({
          url: `${origin}/trpc`,
          headers: () => ({ 'content-type': 'application/json', cookie }),
        }),
      ],
    } as never)
    const machine = async (id: string): Promise<Record<string, unknown> | undefined> =>
      (await api.updates.fleet.query()).allMachines.find((entry: { id: string }) => entry.id === id)
    const hadDirectory = existsSync(join(oldRoot, 'apps/server/src/live-directory/route.ts'))
    say(`the old server has ${hadDirectory ? 'a' : 'no'} live directory`)
    const { code } = await api.machines.pairingCode.mutate()
    const join_ = encodeJoin({
      v: 1,
      serverUrl: `ws://${address}:${hub.ports[0]}`,
      pairCode: code,
    })
    await podium(member, ['setup', '--join', join_, '--persist', 'detached'])
    const memberId = JSON.parse(readFileSync(join(member.state, 'machine.json'), 'utf8')).supervisor
      .machineId as string
    for (const id of [HUB_MACHINE, memberId])
      await until(`machine ${id.slice(-4)} is online on the old release`, async () => {
        const seen = await machine(id)
        return seen?.online === true && seen.version === oldVersion
      })

    const doomed = await pendingProposal(api, headOf(source))
    const refusal = await publish(hub, api, privateKey, doomed, oldBinary, '20260101T000000Z')
    if (!refusal || refusal === 'published' || !refusal.includes('9000'))
      throw new Error(`the old server took a release that states it cannot link: ${refusal}`)
    say(`the old server refused it: ${refusal.split('\n')[0]}`)

    // A server takes a finished package from its ledger only as its first release since it started;
    // it would compile the next one itself.
    await podium(hub, ['stop'], hubEnv)
    inSource('reset', '--quiet', '--hard', 'HEAD~1')
    await podium(hub, [], hubEnv)
    await until('the old server runs again', async () => (await appVersion(hub)) === oldVersion)
    await until('the other machine is online again', async () => (await machine(memberId))?.online)

    const proposal = await pendingProposal(api, headOf(candidateRoot))
    const newBinary = compile(candidateRoot, proposal.version, headOf(candidateRoot))
    const answer = await publish(hub, api, privateKey, proposal, newBinary, '20260101T000100Z')
    if (answer !== 'published') throw new Error(`the old server refused the release: ${answer}`)

    // Both links of the other machine: the supervisor's, which the fleet reports, and the daemon's.
    // During the handover the fleet already names the new release while the old daemon still runs.
    const linked = async (version: string): Promise<boolean> => {
      const seen = await machine(memberId)
      const daemon = daemonHealth(member)
      return (
        seen?.online === true &&
        seen.version === version &&
        daemon?.state === 'connected' &&
        daemon.appVersion === version
      )
    }

    // The hub marks the build published before it refreshes the fleet's target from the feed.
    // Starting the update in that gap can report an empty channel or select the previous build.
    await until(
      `the fleet targets ${proposal.version}`,
      async () => (await api.updates.fleet.query()).targetVersion === proposal.version,
    )
    const { operationId } = await api.updates.start.mutate({})
    say('the update started')
    let whileOld: string | undefined
    let legacyLogin = seededCookie === undefined
    const ended = await until(
      'the update ended',
      async () => {
        // The identity upgrade imports the owner's password, not the v0.3.1 session.
        // Use the new release's login helper to check the migrated credentials.
        if (legacyLogin && (await appVersion(hub)) === proposal.version) {
          const current = await import(
            join(candidateRoot, 'apps/server/src/test-support/client-auth.ts')
          )
          cookie = (await current.loginTestClient({ origin, password: PASSWORD })).cookieHeader
          legacyLogin = false
          say('signed in on the upgraded server')
        }
        if (whileOld === undefined && (await linked(proposal.version))) {
          const processes = processesOf(member)
          if ((await appVersion(hub)) === oldVersion) {
            whileOld = processes
            say(`the other machine runs ${proposal.version} on the old server (${whileOld})`)
          }
        }
        const operation = (await api.operations.history.query({ kind: 'update', limit: 1 }))
          .map((entry: unknown) => Operation.parse(entry))
          .find((entry: Operation) => entry.id === operationId)
        return ['done', 'failed', 'cancelled'].includes(operation?.state) ? operation : undefined
      },
      8 * 60_000,
    )
    if (ended.state !== 'done')
      throw new Error(`the update ${ended.state}: ${JSON.stringify(ended.steps)}`)
    if (whileOld === undefined)
      throw new Error(
        'the other machine was never tracked on the new release before the server moved',
      )

    await until(
      'the server runs the new release',
      async () => (await appVersion(hub)) === proposal.version,
    )
    const movedAt = logOf(hub, 'server').find((line) => line.v === proposal.version)?.ts
    if (!movedAt) throw new Error('the new server logged nothing')
    await until(
      'the other machine is linked to the new server',
      async () =>
        (await linked(proposal.version)) && (daemonHealth(member)?.lastHelloOkAt ?? '') > movedAt,
    )
    for (const role of ['daemon', 'parent']) {
      const dials = plainDials(member, role)
      if (!hadDirectory && dials.length === 0)
        throw new Error(
          `the ${role} logged no dial without the live directory to a server without it`,
        )
      if (dials.some((at) => at > movedAt))
        throw new Error(`the ${role} still dials the new server without its live directory`)
      say(`the ${role} dialled ${dials.length}x without the live directory, never the new server`)
    }
    const after = processesOf(member)
    if (after !== whileOld)
      throw new Error(`the other machine restarted to follow the server: ${whileOld}, now ${after}`)
    say(`passed with the same processes (${after})`)
  } catch (error) {
    console.error(`${complaints(hub)}\n${complaints(member)}`)
    console.error('daemon health of the other machine:', daemonHealth(member))
    throw error
  } finally {
    await podium(member, ['stop']).catch((error) => console.error(String(error)))
    await podium(hub, ['stop'], hubEnv).catch((error) => console.error(String(error)))
    forward.close()
  }
}

await main().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
