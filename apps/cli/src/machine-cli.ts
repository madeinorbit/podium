import {
  askMachine,
  isMachineQueryError,
  type MachineQueryApi,
  machineQueryReasonText,
} from '@podium/client-core/machine-queries'
import {
  gateHarnessVersion,
  HARNESS_VERSION_POLICIES,
  type HarnessVersionPolicy,
  harnessInstallBlock,
} from '@podium/harness/browser'
import {
  HARNESS_COMMAND_KINDS,
  HarnessAction,
  type HarnessActionResult,
  type HarnessCommandChange,
  type HarnessCommandResult,
  type HarnessHomeChange,
  type HarnessInstallAction,
  InstallHarness,
  MACHINE_QUERY_KINDS,
} from '@podium/protocol'
/**
 * `podium machine` — answer "what can I run on?" from an agent session.
 *
 * Machines have been first-class in the model since POD-318, and the web
 * settings panel has listed them for as long, but a coordinating agent had no
 * way to ask: it fell back to reading the sqlite `machines` table or to
 * `tailscale status`, which knows the network and nothing about Podium
 * (POD-1386). Listing reads that projection; explicit adoption uses the existing
 * authenticated machine adoption command.
 *
 * NO NEW AUTHORIZATION SURFACE. `machines.list` is the server's one hand-written
 * read precisely because it carries an authorization projection: it scopes the
 * list to what this principal may `see` and stamps each row with the principal's
 * live `use` decision, so a machine the caller cannot execute on is never
 * OFFERED (readiness §3.1.4 M5). This command renders that projection and
 * nothing else. In particular the repo join below is drawn only for machines
 * that already survived the projection, so it widens no disclosure: `use:
 * denied` machines render their identity and liveness — the content of `see` —
 * and no inventory, because the server did not send any.
 */

import { randomUUID } from 'node:crypto'
import {
  type CommandRecordReply,
  type CommandStatusClient,
  commandText,
  makeRelayIssueClient,
  readCommand,
  waitForCommand,
} from '@podium/issue-client'
import {
  type AgentInventory,
  type Inventory,
  type MachineId,
  type MachineWire,
  machineByRef,
  probeTimeoutDescription,
} from '@podium/model'
import { type SyncSubmitTransport, submitNow } from '@podium/protocol'
import { localServerUrl, resolveAgentRelay, resolvePort } from '@podium/runtime/config'
import { makeOperatorIssueClient, workspaceExitCode } from './operator-client'
import { cliPlanLimitMessage } from './plan-limits'

type Proc = { query(input?: unknown): Promise<unknown> }
type Mutation = { mutate(input?: unknown): Promise<unknown> }

/**
 * `machines.listWithRepos` — the projection plus the registered checkout paths of
 * the machines this caller may USE. It is a separate proc from `machines.list`
 * (which is byte-identical to the router's) so that neither ever returns two
 * shapes; and the repo rows are joined SERVER-side because the unscoped
 * `repos.listDetailed` would disclose paths on machines the caller cannot see.
 */
export interface MachineClient extends SyncSubmitTransport {
  machineQueries?: MachineQueryApi['machineQueries']
  /** A harness action's machine command record (POD-8074). */
  effects?: CommandStatusClient['effects']
  machines: {
    list?: Proc
    listWithRepos: Proc
    reprobe: Mutation
    adopt?: Mutation
    supersede?: Mutation
  }
}

interface FleetView {
  machines: MachineWire[]
  repos: RepoRow[]
}

export class MachineCliError extends Error {}

/** The `repos.listDetailed` row shape, narrowed to what this view renders. */
interface RepoRow {
  machineId: MachineId
  path: string
}

export function machineHelpText(): string {
  return [
    'podium machine <command>',
    '',
    'Show the machines this session may see, so you can decide where to run work.',
    '',
    'Commands:',
    '  supersede <old-id> --by <new-id> Retire an old identity; cancel its grants and queued work.',
    '  adopt <name|id> [--for <member>] Adopt an unowned machine (default: yourself).',
    '  installs <verb> <machine> [harness] [--json] Manage Podium harness installs.',
    '    Verbs: list, install, check, back, pause, resume, remove, changes,',
    '           take-settings, remove-changes. List and changes can omit a harness.',
    '  harnesses [--json]     Recorded harness versions, first and last seen.',
    '  list [--json]           Every visible machine, one block each (default).',
    '  show <name|id> [--json]    One machine in full, including its harness inventory.',
    '  reprobe <name|id> [--json] Re-run install and login probes on that machine.',
    '',
    'Options:',
    '  --json    Print the exact server payload as JSON.',
    '  --help    Show this help.',
    '',
    'A machine is usable for agent work when it RUNS A PODIUM DAEMON, is online,',
    '`use` is granted, the harness you want is installed and logged in, and the',
    'repository you want is registered on it. `list` shows all five so you do not',
    'have to guess — and the first is durable: a machine with no daemon can never',
    'host repos or run agents, however long you wait for it to come online.',
    '',
    'Placing work on a machine is a separate command: see `podium issue start',
    '--machine` to start there, and `podium session handoff` to move a session',
    'that is already running.',
  ].join('\n')
}

function argumentError(argv: string[]): string | undefined {
  const [command, ...rest] = argv
  if (command === 'installs') {
    const args = rest.filter((arg) => arg !== '--json')
    const [verb, machine, harness] = args
    if (verb !== 'list' && !HarnessAction.safeParse(verb).success)
      return 'usage: podium machine installs <list|install|check|back|pause|resume|remove|changes|take-settings|remove-changes> <machine> [harness] [--json]'
    if (
      !machine ||
      machine.startsWith('-') ||
      args.length > 3 ||
      (verb !== 'list' && verb !== 'changes' && !harness)
    )
      return `usage: podium machine installs ${verb} <machine> ${verb === 'list' || verb === 'changes' ? '[harness]' : '<harness>'} [--json]`
    if (harness && !InstallHarness.safeParse(harness).success) return `unknown harness '${harness}'`
    return undefined
  }
  if (command === 'supersede') {
    const args = rest.filter((arg) => arg !== '--json')
    return args.length === 3 &&
      args[0] &&
      !args[0].startsWith('-') &&
      args[1] === '--by' &&
      args[2] &&
      !args[2].startsWith('-')
      ? undefined
      : 'usage: podium machine supersede <old-id> --by <new-id> [--json]'
  }
  if (command === 'adopt') {
    const args = rest.filter((arg) => arg !== '--json')
    if (
      !args[0] ||
      args[0].startsWith('-') ||
      !(
        args.length === 1 ||
        (args.length === 3 && args[1] === '--for' && args[2] && !args[2].startsWith('-'))
      )
    ) {
      return 'usage: podium machines adopt <machine> [--for <member>] [--json]'
    }
    return undefined
  }
  if (
    command !== undefined &&
    command !== 'list' &&
    command !== 'harnesses' &&
    command !== 'show' &&
    command !== 'reprobe'
  ) {
    return `unknown command '${command}' (see \`podium machine --help\`)`
  }
  const positional = rest.filter((arg) => !arg.startsWith('-'))
  const unknownOption = rest.find((arg) => arg.startsWith('-') && arg !== '--json')
  if (unknownOption) return `unknown option '${unknownOption}' (see \`podium machine --help\`)`
  if ((command === 'show' || command === 'reprobe') && positional.length === 0) {
    return `usage: podium machine ${command} <name|id>`
  }
  if (command !== 'show' && command !== 'reprobe' && positional.length > 0) {
    return `unexpected argument '${positional[0]}' (see \`podium machine --help\`)`
  }
  if (positional.length > 1) {
    return `unexpected argument '${positional[1]}' (see \`podium machine --help\`)`
  }
  return undefined
}

/** Relative age of an ISO timestamp, coarse on purpose — "11d ago" is the fact
 *  that decides whether a machine is worth waiting for; minutes are not. */
export function lastSeenDescription(lastSeenAt: string, nowMs: number): string {
  const seenMs = Date.parse(lastSeenAt)
  if (!Number.isFinite(seenMs)) return `last seen ${lastSeenAt}`
  const deltaMs = nowMs - seenMs
  if (deltaMs < 0) return `last seen ${lastSeenAt}`
  const minutes = Math.floor(deltaMs / 60_000)
  const days = Math.floor(minutes / 1_440)
  const hours = Math.floor((minutes % 1_440) / 60)
  const relative =
    days > 0
      ? `${days}d ago`
      : hours > 0
        ? `${hours}h ago`
        : minutes > 0
          ? `${minutes}m ago`
          : 'just now'
  return `last seen ${lastSeenAt} (${relative})`
}

function harnessDescription(agent: AgentInventory): string {
  if (agent.installed === null)
    return `${agent.kind}: could not determine installation (probe ${probeTimeoutDescription(agent.probeError)}); retry`
  if (!agent.installed) return `${agent.kind}: not installed`
  const version = agent.version ? ` ${agent.version}` : ''
  switch (agent.login.state) {
    case 'in':
      return `${agent.kind}${version}: ready${agent.login.account ? ` (${agent.login.account})` : ''}`
    case 'out':
      return `${agent.kind}${version}: installed, NOT logged in`
    case 'unknown':
      return `${agent.kind}${version}: installed, login unknown`
  }
}

function machineBlock(machine: MachineWire, repos: RepoRow[], nowMs: number): string {
  const identity =
    machine.hostname && machine.hostname !== machine.name
      ? `${machine.name} (${machine.hostname})`
      : machine.name || machine.hostname || machine.id
  const liveness = machine.online ? 'online' : 'offline'
  const use = machine.use ? `use ${machine.use}` : 'use not evaluated'
  const lines = [`${identity} — ${liveness} · ${use}`]
  if (machine.unowned) lines.push('  Unowned — an admin can adopt this machine.')
  if (!machine.online) lines.push(`  ${lastSeenDescription(machine.lastSeenAt, nowMs)}`)
  lines.push(`  id ${machine.id}`)
  // WHAT RUNS HERE (POD-2700 §4.1). `machine list` is an ADMIN surface: it shows
  // every machine, including the ones no picker may offer, so the operator can
  // tell a server-only coordinator from a laptop with its lid closed. Without
  // this line the two print identically apart from a timestamp, which is exactly
  // how a coordinator reads as a permanently-offline mystery.
  //
  // ABSENT PRINTS NOTHING: a server that predates the field has not answered.
  // An EMPTY array prints, because that is an answer.
  if (machine.components !== undefined) {
    lines.push(
      machine.components.length === 0
        ? '  components: none yet — its daemon has never connected'
        : `  components: ${machine.components.join(', ')}${
            machine.components.includes('daemon')
              ? ''
              : ' — no daemon, so it cannot host repos or run agents'
          }`,
    )
  }

  const inventory = machine.inventory
  if (!inventory) {
    // Inventory is `use`-gated (machine.ts: "what can I run on your hardware, and
    // as whom"). Absent means the server withheld it or the daemon has not pushed
    // one yet — say which is not knowable here, so say neither.
    lines.push('  inventory: not available to this session')
  } else {
    const version = inventory.podiumVersion ? ` · podium ${inventory.podiumVersion}` : ''
    lines.push(`  ${inventory.os}/${inventory.arch}${version}`)
    lines.push(
      inventory.agents.length === 0
        ? '  harnesses: none reported'
        : `  harnesses: ${inventory.agents.map(harnessDescription).join(', ')}`,
    )
  }

  // "none registered" is a fact about the MACHINE; "not available" is a fact
  // about the CALLER. The server sends no repo rows for a machine this principal
  // cannot `use`, so reporting that as "none registered" would state the first
  // when only the second is known — and the wire is identical either way, so no
  // authorization test would ever catch the substitution.
  const machineRepos = repos.filter((repo) => repo.machineId === machine.id)
  lines.push(
    machine.use === 'granted' || machineRepos.length > 0
      ? machineRepos.length === 0
        ? '  repos: none registered — work cannot be placed here until one is'
        : `  repos: ${machineRepos.map((repo) => repo.path).join(', ')}`
      : '  repos: not available to this session',
  )
  return lines.join('\n')
}

export function renderMachines(
  machines: MachineWire[],
  repos: RepoRow[],
  nowMs = Date.now(),
): string {
  if (machines.length === 0) return 'No machines are visible to this session.'
  return machines.map((machine) => machineBlock(machine, repos, nowMs)).join('\n\n')
}

/** `machineByRef` (@podium/model) plus this command's refusal. The MATCHING rule
 *  is shared with `podium issue start --machine` so the two surfaces cannot come
 *  to disagree about which host a name means; only the error type is local. */
export function selectMachine(machines: MachineWire[], selector: string): MachineWire {
  const match = machineByRef(machines, selector)
  if (match) return match
  const known = machines.map((machine) => machine.name).join(', ')
  throw new MachineCliError(
    known
      ? `no visible machine named '${selector}' (visible: ${known})`
      : `no visible machine named '${selector}'`,
  )
}

/** How long one harness action is waited for: past an install's own 30 minutes on the machine. */
export const HARNESS_ACTION_WAIT_S = 35 * 60

/** One harness's answer, from a machine query or its machine command's record. */
interface HarnessCliResult {
  readonly harness: string
  readonly ok: boolean
  readonly outcome?: string
  readonly error?: string
  readonly version?: string
  readonly pendingSessions?: number
  readonly homeExists?: boolean
  readonly conversations?: HarnessActionResult['conversations']
  readonly changes?: readonly (HarnessHomeChange | HarnessCommandChange)[]
  /** The command record, to follow with `podium command show <id> --wait`. */
  readonly commandId?: string
}

/** A command's record as this command line reports it. */
function resultOfCommand(harness: string, reply: CommandRecordReply): HarnessCliResult {
  const { record } = reply
  const result = (record.result ?? {}) as HarnessCommandResult
  const facts = {
    harness,
    commandId: record.id,
    ...(result.version ? { version: result.version } : {}),
    ...(result.pendingSessions ? { pendingSessions: result.pendingSessions } : {}),
    ...(result.changes ? { changes: result.changes } : {}),
  }
  if (record.effect.status === 'succeeded')
    return { ok: true, ...(result.outcome ? { outcome: result.outcome } : {}), ...facts }
  const text = commandText(reply)
  const ended = ['failed', 'cancelled', 'expired', 'unknown'].includes(record.effect.status)
  return {
    ok: false,
    outcome: record.effect.error?.code ?? record.effect.status,
    error: [
      text.line,
      ...(text.detail ?? []),
      ...(ended ? [] : [`Follow it with: podium command show ${record.id} --wait`]),
    ].join('\n'),
    ...facts,
  }
}

/** One of Podium's edits: a file, the kind of edit and, for a read, the key it wrote. */
function changeLine(change: HarnessHomeChange | HarnessCommandChange): string {
  const path = 'file' in change ? change.file : change.path
  const edit = 'edit' in change ? change.edit : { kind: change.kind }
  const what =
    edit.kind === 'owned-file'
      ? 'file created by Podium'
      : edit.kind === 'hook-handlers'
        ? 'events' in edit
          ? `Podium’s hooks for ${edit.events.length} events`
          : 'Podium’s hooks'
        : 'path' in edit
          ? `${edit.path.join('.')} = ${JSON.stringify(edit.value)}`
          : edit.kind === 'json-key'
            ? 'a setting Podium added'
            : 'an entry Podium added'
  return `  ${path}: ${what}${change.status ? ` · ${change.status}` : ''}${change.reason ? ` · ${change.reason}` : ''}`
}

export async function runMachineCli(
  argv: string[],
  client: MachineClient,
  nowMs = Date.now(),
  note: (line: string) => void = (line) => console.error(line),
): Promise<string> {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') return machineHelpText()
  const invalid = argumentError(argv)
  if (invalid) throw new MachineCliError(invalid)

  const { machines, repos } =
    argv[0] === 'installs' && client.machines.list
      ? { machines: (await client.machines.list.query()) as MachineWire[], repos: [] as RepoRow[] }
      : ((await client.machines.listWithRepos.query()) as FleetView)
  const json = argv.includes('--json')

  if (argv[0] === 'installs') {
    const [verb, selector, harness] = argv.slice(1).filter((arg) => arg !== '--json')
    const machine = selectMachine(machines, selector!)
    if (machine.use !== 'granted')
      throw new MachineCliError('You do not have access to this machine’s harness inventory.')
    const agents = machine.inventory?.agents.filter((row) => !harness || row.kind === harness) ?? []
    if (verb === 'list')
      return json
        ? JSON.stringify({
            command: 'machine installs list',
            ok: true,
            data: { machineId: machine.id, agents },
          })
        : `${machine.name} (${machine.id})\n${agents.map((agent) => installDescription(agent, machine.inventory)).join('\n') || 'No harness inventory reported.'}`
    const action = HarnessAction.parse(verb)
    const kinds = harness
      ? [InstallHarness.parse(harness)]
      : agents.map((agent) => InstallHarness.parse(agent.kind))
    const results: HarnessCliResult[] = []
    for (const kind of kinds) {
      if (action === 'changes' || action === 'home-info') {
        if (!client.machineQueries)
          throw new MachineCliError('This server cannot answer machine queries. Update Podium.')
        let answer: HarnessActionResult
        try {
          answer = await askMachine(
            { machineQueries: client.machineQueries },
            action === 'changes'
              ? MACHINE_QUERY_KINDS.harnessChanges
              : MACHINE_QUERY_KINDS.harnessHomeInfo,
            machine.id,
            { harness: kind },
          )
        } catch (error) {
          if (isMachineQueryError(error))
            throw new MachineCliError(machineQueryReasonText(error, machine.name) ?? error.message)
          throw error
        }
        results.push({ harness: kind, ...answer })
        continue
      }
      // Every action is a machine command (POD-8074): one record per harness, waited for here.
      if (!client.effects)
        throw new MachineCliError('This server cannot follow machine commands. Update Podium.')
      const id = `eff_${randomUUID()}`
      await submitNow(
        client,
        'effects.create',
        {
          id,
          kind: HARNESS_COMMAND_KINDS[action as HarnessInstallAction],
          target: { kind: 'machine', id: machine.id },
          input: { harness: kind },
        },
        { action: `${action} ${kind}` },
      )
      const first = await readCommand(client, id)
      if (first.machineOnline === false && first.record.effect.status === 'pending')
        note(`waiting for ${first.machineName ?? machine.name}`)
      results.push(resultOfCommand(kind, await waitForCommand(client, id, HARNESS_ACTION_WAIT_S)))
    }
    const ok = results.every((result) => result.ok)
    if (!ok)
      throw new MachineCliError(
        results
          .filter((result) => !result.ok)
          .map((result) => `${result.harness}: ${result.error ?? result.outcome ?? 'failed'}`)
          .join('\n'),
      )
    if (json)
      return JSON.stringify({
        command: `machine installs ${verb}`,
        ok,
        data: { machineId: machine.id, results },
      })
    return results
      .map(
        (result) =>
          `${result.harness}: ${result.outcome ?? 'Podium’s changes'}${result.version ? ` ${result.version}` : ''}${result.pendingSessions ? ` (waiting for ${result.pendingSessions} running sessions; homes kept)` : ''}${result.changes ? `\n${result.changes.map(changeLine).join('\n') || '  No changes recorded.'}` : ''}`,
      )
      .join('\n')
  }

  if (argv[0] === 'supersede') {
    const args = argv.slice(1).filter((arg) => arg !== '--json')
    const old = machines.find((machine) => machine.id === args[0])
    const replacement = machines.find((machine) => machine.id === args[2])
    if (!old || !replacement)
      throw new MachineCliError(
        'supersede requires two visible machine IDs; names are not accepted',
      )
    if (old.id === replacement.id)
      throw new MachineCliError('replacement must be a different machine')
    const supersede = client.machines.supersede
    if (!supersede) throw new MachineCliError('machine supersession is unavailable')
    // On the sync write entry point (POD-6417). LEGACY(remove-after: 2027-03):
    // an older server takes the command's own route.
    const input = { id: old.id, replacementId: replacement.id }
    await submitNow(client, 'machines.supersede', input, {
      action: 'supersede this machine',
      legacy: async () => await supersede.mutate(input),
    })
    return json
      ? JSON.stringify({
          command: 'machines supersede',
          ok: true,
          data: { machineId: old.id, supersededBy: replacement.id },
        })
      : `Superseded ${old.name} (${old.id}) by ${replacement.name} (${replacement.id}). Old grants and queued work cancelled.`
  }

  if (argv[0] === 'adopt') {
    const args = argv.slice(1).filter((arg) => arg !== '--json')
    const machine = selectMachine(machines, args[0]!)
    const adopt = client.machines.adopt
    if (!adopt) throw new MachineCliError('machine adoption is unavailable')
    const input = { id: machine.id, ...(args[2] ? { newOwnerUserId: args[2] } : {}) }
    await submitNow(client, 'machines.adopt', input, {
      action: 'adopt this machine',
      legacy: async () => await adopt.mutate(input),
    })
    return json
      ? JSON.stringify({ command: 'machines adopt', ok: true, data: { machineId: machine.id } })
      : `Adopted ${machine.name} (${machine.id})${args[2] ? ` for ${args[2]}` : ''}.`
  }

  if (argv[0] === 'harnesses') {
    const data = machines.map((machine) => ({
      machineId: machine.id,
      machineName: machine.name,
      harnesses: machine.harnessVersions ?? [],
    }))
    return json
      ? JSON.stringify({ command: 'machine harnesses', ok: true, data })
      : data
          .map((machine) =>
            [
              machine.machineName,
              ...(machine.harnesses.length
                ? machine.harnesses.map(
                    (row) =>
                      `  ${row.harness} ${row.version}${row.unverified ? ` · unverified (verified through ${row.verifiedThrough})` : ''} · first seen ${row.firstSeen} · last seen ${row.lastSeen}`,
                  )
                : ['  No harness versions reported yet.']),
            ].join('\n'),
          )
          .join('\n\n') || 'No machines are visible to this session.'
  }

  if (argv[0] === 'show' || argv[0] === 'reprobe') {
    const selector = argv.slice(1).find((arg) => !arg.startsWith('-')) as string
    const machine = selectMachine(machines, selector)
    if (argv[0] === 'reprobe') {
      const answer = (await client.machines.reprobe.mutate({ id: machine.id })) as {
        changed: boolean
      }
      return json
        ? JSON.stringify({
            command: 'machine reprobe',
            ok: true,
            data: { machineId: machine.id, machineName: machine.name, changed: answer.changed },
          })
        : `Inventory checked for ${machine.name} (${machine.id}).`
    }
    const machineRepos = repos.filter((repo) => repo.machineId === machine.id)
    return json
      ? JSON.stringify({
          command: 'machine show',
          ok: true,
          data: { machine, repos: machineRepos },
        })
      : machineBlock(machine, repos, nowMs)
  }

  return json
    ? JSON.stringify({ command: 'machine list', ok: true, data: { machines, repos } })
    : renderMachines(machines, repos, nowMs)
}

export async function machineCliMain(argv: string[]): Promise<void> {
  const json = argv.includes('--json')
  const fail = (message: string, exitCode = 1): void => {
    if (json) console.log(JSON.stringify({ command: 'machine', ok: false, error: message }))
    else console.error(`podium machine: ${message}`)
    process.exitCode = exitCode
  }

  // Help must work without a running server or an agent relay.
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    console.log(machineHelpText())
    return
  }
  const invalid = argumentError(argv)
  if (invalid) {
    fail(invalid)
    return
  }
  const relay = resolveAgentRelay()
  // Keep constrained agents on their relay; operators use the same authenticated
  // instance-local transport as the other administration commands.
  const client = (relay
    ? makeRelayIssueClient(relay)
    : makeOperatorIssueClient(localServerUrl(resolvePort()))) as unknown as MachineClient
  try {
    console.log(await runMachineCli(argv, client))
  } catch (error) {
    fail(
      (await cliPlanLimitMessage(error)) ??
        (error instanceof Error ? error.message : String(error)),
      workspaceExitCode(error),
    ) // plan_limit_reached on the existing machine command transport.
  }
}

function installDescription(
  agent: AgentInventory,
  platform?: Pick<Inventory, 'os' | 'arch'>,
): string {
  const managed = agent.install?.managed
  const own =
    agent.install?.external ??
    (!managed && agent.installed ? { version: agent.version } : undefined)
  const lines = [`${agent.kind}:`]
  const policy = (HARNESS_VERSION_POLICIES as Record<string, HarnessVersionPolicy>)[agent.kind]
  const tooOld = own?.version && policy && gateHarnessVersion(policy, own.version) === 'too-old'
  if (own)
    lines.push(
      `  ${own.version ?? 'Version unknown'} · your install${tooOld ? ' · too old for Podium' : ''}`,
    )
  if (managed)
    lines.push(
      `  ${managed.active?.version ?? 'No usable release'} · ${managed.vendorUpdated ? 'installed by Podium · vendor updates' : `managed by Podium${managed.paused ? ' · updates paused' : ''}`}${managed.lastCheckAt ? ` · checked ${managed.lastCheckAt}` : ''}`,
    )
  if (managed?.previousVersion) lines.push(`  Can go back to ${managed.previousVersion}`)
  if (managed && agent.management?.updateNotice) lines.push(`  ${agent.management.updateNotice}`)
  for (const prerequisite of agent.missingPrerequisites ?? [])
    lines.push(`  ${prerequisite.message}`)
  if (managed?.latest) lines.push(`  Latest stable seen: ${managed.latest}`)
  if (agent.install?.ledgerRebuilt)
    lines.push('  Podium rebuilt its install ledger from the release folders.')
  if (managed?.installing) lines.push(`  Installing ${managed.installing.version ?? ''}…`)
  if (managed?.removingAt) lines.push('  Removal waits for running sessions; homes kept.')
  if (managed && own && agent.management && !agent.management.homeVariable)
    lines.push('  Both installs are sharing one folder.')
  if (!managed && !own)
    lines.push(
      agent.installed === null ? '  Installation unknown; check again.' : '  Not installed',
    )
  const block = harnessInstallBlock(agent.kind, agent.management, platform)
  if (block) lines.push(`  ${block.reason}`, `  ${block.fix}`)
  if (block?.install)
    lines.push(`  ${block.install.kind === 'command' ? 'Run' : 'Download'}: ${block.install.value}`)
  if (managed?.lastError) lines.push(`  ${managed.lastError.message}`)
  return lines.join('\n')
}
