/**
 * Linux process evidence for the cloud idle clock. The reaper's ownership
 * stamps survive setsid, a shell exiting and reparenting to a subreaper.
 * Never read command lines or use this heuristic to decide what to kill.
 */
import { readFileSync, readlinkSync } from 'node:fs'
import { basename } from 'node:path'
import { instanceSessionProcesses } from './instance-process-reaper'

interface SessionPrograms {
  sessionId: string
  terminal: number | undefined
  engine: number | undefined
  /** Absent for a person's shell. Never use the account HOME as a helper directory. */
  harness: { executable: string; home: string } | undefined
}

export interface SessionProcess {
  pid: number
  sessionId: string
  parent: number
  start: string
  executable: string
  channels?: string
  activity: string
}

export interface SessionJob {
  sessionId: string
  program: string
}

function link(path: string) {
  try {
    return readlinkSync(path)
  } catch {
    return ''
  }
}

// A stdio server needs a two-way conversation. Pi, Claude Code and OpenCode
// use separate Unix sockets, Codex uses pipes. Their shell tools instead use
// a terminal or /dev/null for stdin, even if the shell execs the job directly.
function channels(dir: string) {
  const input = link(`${dir}/fd/0`)
  if (!/^(pipe|socket):\[/.test(input)) return undefined
  const output = link(`${dir}/fd/1`)
  return input !== output && /^(pipe|socket):\[/.test(output) ? `${input} ${output}` : undefined
}

function* census(instanceUuid: string): Iterable<SessionProcess> {
  for (const { pid, sessionId } of instanceSessionProcesses(instanceUuid)) {
    const dir = `/proc/${pid}`
    let stat: string
    try {
      stat = readFileSync(`${dir}/stat`, 'utf8')
    } catch {
      continue // Exited since the environment read.
    }
    // Fields after the last ')' start at 3. CPU is 14/15, start time 22.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (fields[0] === 'Z' || !fields[19]) continue
    let written: string | undefined
    try {
      written = /^wchar:\s*(\d+)/m.exec(readFileSync(`${dir}/io`, 'utf8'))?.[1]
    } catch {
      // CPU time is still useful when the kernel withholds I/O accounting.
    }
    yield {
      pid,
      sessionId,
      parent: Number(fields[1]),
      start: fields[19],
      executable: link(`${dir}/exe`),
      channels: channels(dir),
      activity: `${fields[11]}:${fields[12]}:${written}`,
    }
  }
}

const QUIET_LIMIT_MS = 2 * 60 * 60_000
const knownCommands = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'ash',
  'sleep',
])

/** Keep only the previous sample's uncertain jobs. A reused PID starts a fresh clock. */
export function createSessionWorkMonitor(
  instanceUuid: string,
  harnessesDir: string,
  read = census,
  now = Date.now,
) {
  let previous = new Map<string, { activity: string; since: number }>()
  return (programs: readonly SessionPrograms[]): SessionJob[] => {
    const sessions = new Map(programs.map((program) => [program.sessionId, program]))
    const processes = new Map(Array.from(read(instanceUuid), (p) => [p.pid, p] as const))
    const helpers = new Set<number>()
    const agents = new Set<number>()
    for (const { sessionId, terminal, engine, harness } of programs) {
      // The durable host(s) above a terminal or engine can also be stamped.
      for (let pid of [terminal, engine]) {
        if (pid && harness && processes.get(pid)?.sessionId === sessionId) agents.add(pid)
        while (pid && !helpers.has(pid)) {
          const p = processes.get(pid)
          if (p?.sessionId !== sessionId) break
          helpers.add(pid)
          pid = p.parent
        }
      }
    }
    // The managed server, its self-update and the PTY daemon can each start
    // other programs. Exempt the executable itself, never its entire subtree.
    for (const p of processes.values()) {
      const harness = sessions.get(p.sessionId)?.harness
      if (
        harness &&
        (p.executable === harness.executable ||
          p.executable.startsWith(`${harnessesDir}/`) ||
          p.executable.startsWith(`${harness.home}/`))
      ) {
        helpers.add(p.pid)
        // The agent's server can also launch MCP. A PTY helper can launch
        // commands with pipes, so never grant that exemption to its children.
        if (basename(p.executable) === basename(harness.executable)) agents.add(p.pid)
      }
    }

    // A package runner (e.g. npx) can pass the very same pair of descriptors
    // through a shell to the actual MCP or language server.
    const servers = new Set<string>()
    for (const p of processes.values()) {
      if (
        p.channels &&
        agents.has(p.parent) &&
        processes.get(p.parent)?.sessionId === p.sessionId &&
        p.executable &&
        !knownCommands.has(basename(p.executable))
      ) {
        servers.add(p.channels)
      }
    }
    // A server can be a front for another one that it holds the same kind of
    // conversation with. Anything else below it is a job.
    for (let before = -1; before !== servers.size; ) {
      before = servers.size
      for (const p of processes.values()) {
        const parent = processes.get(p.parent)
        if (
          p.channels &&
          parent?.channels &&
          servers.has(parent.channels) &&
          parent.sessionId === p.sessionId &&
          p.executable &&
          !knownCommands.has(basename(p.executable))
        ) {
          servers.add(p.channels)
        }
      }
    }
    const jobs: SessionJob[] = []
    const next: typeof previous = new Map()
    const time = now()
    for (const p of processes.values()) {
      if (helpers.has(p.pid) || (p.channels && servers.has(p.channels))) {
        continue
      }
      const program = basename(p.executable) || 'unknown'
      const session = sessions.get(p.sessionId)
      // A person's shell commands and tool shells can deliberately sleep
      // before doing more work. Other, unidentified children hold sleep for
      // two hours since their last CPU tick or write, even if detached.
      const shellCommand = (session && !session.harness) || knownCommands.has(program)
      if (!shellCommand) {
        const key = `${p.sessionId}:${p.pid}:${p.start}:${program}`
        const last = previous.get(key)
        const since = last?.activity === p.activity ? last.since : time
        next.set(key, { activity: p.activity, since })
        if (time - since >= QUIET_LIMIT_MS) continue
      }
      jobs.push({ sessionId: p.sessionId, program })
    }
    previous = next
    return jobs
  }
}
