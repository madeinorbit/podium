/**
 * THE STATE TEST WITH A WHOLE PODIUM (POD-9458): a real Claude Code in the terminal of a real
 * daemon, or behind its chat driver (`chat-*`, POD-9459), and the state read where the server
 * reads it (`sessionNow`). A lab run, as `record.ts`: it needs a signed-in `claude`, spends quota
 * and is in no gate.
 *
 *     bun run test:agent-status:daemon -- [--watched] [--claude <binary>] [scenario ...]
 *
 * Server, daemon, home folder and Claude's own files live in one temporary folder. Nothing of an
 * installed Podium is read or touched. Only Claude's secure storage is the real one, so that a
 * login it renews is renewed for the person, too, and never copied.
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  asMutationId,
  asSessionId,
  CLAUDE_CODE_HARNESS_KIND,
  firstAdminMemberId,
  type SessionId,
} from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import type { SessionAnswerInput } from '../../apps/server/src/modules/interactions/answer-effect'
import { scenarios } from './scenarios'

type CardAnswer = Extract<SessionAnswerInput, { via: 'interaction' }>['answer']

const word = (state: {
  state: string
  need?: { kind: string; summary?: string } | undefined
  outcome?: string | undefined
  waitingOn?: { agents: number; commands: number; timers: number } | undefined
  error?: { class: string } | undefined
}) =>
  [
    state.state,
    state.need && `(${state.need.kind}${state.need.summary ? `: ${state.need.summary}` : ''})`,
    state.outcome && `(${state.outcome})`,
    state.error && `(${state.error.class})`,
    state.waitingOn &&
      `+ ${state.waitingOn.agents} agents, ${state.waitingOn.commands} commands, ${state.waitingOn.timers} timers`,
  ]
    .filter(Boolean)
    .join(' ')

/** Kill every process with this text in its environment. Claude hides its own arguments. (Linux) */
function killAll(text: string, except = 'none') {
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const environ = readFileSync(`/proc/${pid}/environ`, 'utf8')
      if (readlinkSync(`/proc/${pid}/exe`).includes(except)) continue
      if (Number(pid) !== process.pid && environ.includes(text))
        process.kill(Number(pid), 'SIGKILL')
    } catch {
      // Another user's, or gone.
    }
  }
}

/** Start over in an environment that holds nothing of the calling session or its Podium. */
async function isolate(args: string[]): Promise<number> {
  const { resolveHostBin } = await import('../../packages/pty/src/host-bin')
  const claudeAt = args.indexOf('--claude')
  const claude = claudeAt >= 0 ? resolve(args[claudeAt + 1] ?? '') : Bun.which('claude')
  if (!claude) throw new Error('No claude on the PATH')
  const root = mkdtempSync(join(tmpdir(), 'pd-status-'))
  try {
    const home = join(root, 'home')
    const bin = join(root, 'bin')
    for (const dir of [home, bin, join(home, '.claude')]) mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ hasCompletedOnboarding: true, lastOnboardingVersion: '2.1.358' }),
    )
    // Podium starts this one. The mode and the allowed command are the scenario's.
    writeFileSync(
      join(bin, 'claude'),
      `#!/usr/bin/env bash
export CLAUDE_SECURESTORAGE_CONFIG_DIR='${process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')}'
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_SUBAGENT_MODEL=claude-haiku-4-5
case " $* " in *" --settings "* | *" --input-format "*) ;; *) exec '${claude}' "$@" ;; esac
args=(); mode=
for arg in "$@"; do
  if [ "$mode" ]; then arg=$(cat '${root}/mode'); mode=; fi
  if [ "$arg" = --permission-mode ]; then mode=1; fi
  args+=("$arg")
done
exec '${claude}' --model claude-haiku-4-5 '--allowedTools=Bash(sleep:*)' "\${args[@]}"
`,
    )
    chmodSync(join(bin, 'claude'), 0o755)
    writeFileSync(join(root, 'mode'), 'default')
    const { HTTPS_PROXY, NO_PROXY, USER } = process.env
    const child = Bun.spawn(
      [process.execPath, '--conditions=@podium/source', import.meta.path, ...args],
      {
        env: {
          PODIUM_STATUS_LAB: root,
          PODIUM_DEVELOPMENT: '1',
          PODIUM_NO_SCOPE: '1',
          PODIUM_HOST_BIN: resolveHostBin() ?? '',
          PODIUM_HOST_SOCKET_DIR: join(root, 'hosts'),
          PODIUM_LOG: 'daemon:*=info',
          HOME: home,
          USER,
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: root,
          LANG: 'C.UTF-8',
          TERM: 'xterm-256color',
          ...(HTTPS_PROXY && { HTTPS_PROXY }),
          ...(NO_PROXY && { NO_PROXY }),
        },
        stdio: ['ignore', 'inherit', 'inherit'],
      },
    )
    return await child.exited
  } finally {
    // Every process of this run has the folder in its environment.
    killAll(root)
    await Bun.sleep(300)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 30_000) {
  const start = Date.now()
  while (!(await ready())) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`)
    await Bun.sleep(40)
  }
}

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => done(port))
    })
  })

async function lab(root: string, args: string[]) {
  const { applyHarnessEnv } = await import('../../tests/e2e/harness-env')
  const { stateDir } = applyHarnessEnv(9958)
  writeFileSync(
    join(stateDir, 'config.json'),
    JSON.stringify({ configVersion: 2, mode: 'all-in-one', persistence: 'systemd' }),
  )
  const { startServer } = await import('../../apps/server/src/test-support/enrolled-server')
  const { SELF_HOSTED_WORKSPACE_ID } = await import('../../apps/server/src/self-hosted-workspace')
  const { userCommandPrincipal } = await import('../../apps/server/src/command-principal')
  const { interruptThroughEffect } = await import(
    '../../apps/server/src/modules/sessions/interrupt-submit'
  )
  const { answerThroughEffect } = await import(
    '../../apps/server/src/modules/interactions/answer-submit'
  )
  const { SavedReadings } = await import(
    '../../apps/server/src/modules/live-readings/saved-readings'
  )
  const { startDaemonProcess } = await import('../../tests/e2e/daemon-restart-harness')
  const { durableSessionLabel } = await import('@podium/runtime/instance')
  const { readOrCreateLocalMachineId } = await import('@podium/runtime/local-machine')
  const machineId = readOrCreateLocalMachineId()
  const server = await startServer()
  const { live, sessionStore, services } = server.registry
  const person = userCommandPrincipal(
    SELF_HOSTED_WORKSPACE_ID,
    await firstAdminMemberId(sessionStore),
    'admin',
  )
  await live.machines.changeAssignment(machineId, { server: true, agentExecution: true }, 'lab')
  await sessionStore.machines.setMachineOwner(machineId, await firstAdminMemberId(sessionStore))
  const daemon = await startDaemonProcess({
    dir: join(root, 'daemon'),
    options: {
      serverUrl: `ws://127.0.0.1:${server.port}`,
      machineToken: server.machineToken,
      machineId,
      identityDir: root,
      backend: 'host',
      harnessUpdates: false,
      discovery: {
        background: false,
        cachePath: join(root, 'discovery.db'),
        homeDir: join(root, 'home'),
      },
      metrics: { background: false },
      // The same after a restart: a running Claude keeps the address it was started with.
      hooks: { port: await freePort(), settingsDir: join(root, 'hooks') },
      agentRelay: { port: await freePort() },
    },
  })
  const online = async () =>
    (await live.machines.listMachines()).some(
      (machine) =>
        machine.id === machineId &&
        machine.online &&
        machine.inventory?.agents.some(
          (agent) => agent.kind === CLAUDE_CODE_HARNESS_KIND && agent.installed,
        ),
    )
  const readings = new SavedReadings({
    repository: sessionStore.savedReadings,
    links: { linkedHere: () => false, holder: undefined },
    publish: () => {},
  })
  const { sessions } = live
  /** What the session's terminal shows, for a run that failed. */
  async function screenOf(id: SessionId) {
    const { readHostOutput } = await import('../../packages/pty/src/host')
    const { TerminalScreen } = await import('../../packages/pty/src/screen')
    const output = await readHostOutput(durableSessionLabel(id))
    const screen = new TerminalScreen({ cols: 120, rows: 40 })
    screen.push(output ?? Buffer.from('no terminal'))
    await screen.flush()
    return screen
      .lines(false)
      .filter((line) => line.trim())
      .join('\n')
  }
  const watched = args.includes('--watched')
  const outcomes = new Map<string, string>()
  const settle = sessions.inbox.deliveryOutcome.bind(sessions.inbox)
  sessions.inbox.deliveryOutcome = async (sessionId, event) => {
    await settle(sessionId, event)
    outcomes.set(event.rowId, event.outcome)
  }

  /** One session, its states as the server reads them, and the person at its keyboard. */
  async function session(mode: string, requestedDriverId: 'generic-pty' | 'claude-sdk') {
    writeFileSync(join(root, 'mode'), mode)
    const cwd = mkdtempSync(join(root, 'project-'))
    spawnSync('git', ['init', '-q'], { cwd })
    const { sessionId } = await sessions.createSession({
      agentKind: CLAUDE_CODE_HARNESS_KIND,
      requestedDriverId,
      cwd,
    })
    const id: SessionId = asSessionId(sessionId)
    const start = Date.now()
    const seen: { at: number; word: string }[] = []
    let over = false
    let keys = 0
    let messages = 0
    const reader = (async () => {
      while (!over) {
        const now = (await readings.sessionNow([id])).get(id)
        const next = now && word(now.state)
        if (next && next !== seen.at(-1)?.word) seen.push({ at: Date.now() - start, word: next })
        await Bun.sleep(40)
      }
    })()
    const last = () => seen.at(-1)?.word ?? ''
    const now = async () => (await readings.sessionNow([id])).get(id)
    const toDaemon = (message: ControlMessage) => void live.machines.toMachine(machineId, message)
    return {
      id,
      seen,
      last,
      now,
      /** What the server sends the daemon while a device has the terminal open. */
      watch: () =>
        watched &&
        toDaemon({
          type: 'sessionPriority',
          sessionId: id,
          priority: 0,
          nativeView: true,
          attached: true,
        }),
      key: (text: string) =>
        toDaemon({
          type: 'input',
          sessionId: id,
          data: Buffer.from(text).toString('base64'),
          inputOrigin: 'human',
          input: { stream: id, seq: ++keys, clientId: 'lab' },
        }),
      /** A chat message, through the queue. Resolves with what became of it. */
      async say(text: string, delivery: 'when-ready' | 'interrupt' = 'when-ready') {
        const row = `lab-${id}-${++messages}`
        const queued = await sessions.queueText({
          writer: sessions.serverWriter,
          sessionId: id,
          text,
          mutationId: asMutationId(row),
          delivery,
        })
        if (!queued.ok) throw new Error(`The message was refused: ${JSON.stringify(queued)}`)
        await until('the delivery', () => outcomes.has(row))
        return outcomes.get(row)
      },
      /** The Stop button: it names the turn the person sees. */
      async stop() {
        const turn = (await now())?.state.turnStartedAt
        const stopped = await interruptThroughEffect(services, person, {
          sessionId: id,
          ...(turn && { turn }),
        })
        if (!stopped.ok) throw new Error(`The stop was refused: ${stopped.reason}`)
      },
      cards: () => sessionStore.interactions.listForSession(id),
      /** What the chat shows, oldest first. */
      items: async () =>
        (await sessionStore.chatItems.newest(id, 100)).items.map((row) => row.item),
      /** The answer on a card. */
      async allow(answer: CardAnswer = { kind: 'permission', decision: 'allow-once' }) {
        const [card] = await sessionStore.interactions.listOpen(id)
        if (!card) throw new Error('No card for the request')
        const settled = await answerThroughEffect(
          services,
          person,
          { kind: 'session', id },
          {
            via: 'interaction',
            interactionId: card.id,
            answer,
          },
        )
        if (settled.kind !== 'settled' || settled.row?.status !== 'succeeded')
          throw new Error(`The answer was refused: ${JSON.stringify(settled)}`)
      },
      state: (part: string, ms?: number) => until(part, () => last().startsWith(part), ms),
      /** After `count` states, so that one before does not count. */
      stateAfter: (count: number, part: string) =>
        until(part, () => seen.slice(count).some((entry) => entry.word.startsWith(part))),
      row: () => sessionStore.sessions.getSession(id),
      async end() {
        over = true
        await reader
        toDaemon({ type: 'kill', sessionId: id })
      },
    }
  }
  type Session = Awaited<ReturnType<typeof session>>

  /** Kill the daemon, start it again, and say how long until the state is the same and live. */
  async function restart(s: Session) {
    const before = JSON.stringify((await s.now())?.state)
    const count = s.seen.length
    await daemon.crash()
    const start = Date.now()
    await daemon.restart()
    await until('the daemon', online)
    const linked = Date.now()
    s.watch()
    await until('the same state', async () => {
      const now = await s.now()
      return now?.live === true && JSON.stringify(now.state) === before
    })
    const same = Date.now()
    await Bun.sleep(2_500)
    const steady = JSON.stringify((await s.now())?.state) === before
    console.log(
      `    restart: linked ${linked - start} ms after the daemon's start, the same state ${same - linked} ms later;` +
        ` ${steady ? 'still the same' : 'NOT the same'} after 2.5 s more;` +
        ` words meanwhile: ${
          s.seen
            .slice(count)
            .map((entry) => entry.word)
            .join(' → ') || 'none'
        }`,
    )
    if (!steady) process.exitCode = 1
  }

  const prompt = (name: string) => scenarios.find((s) => s.name === name)?.prompt ?? ''
  const runs: Record<string, (s: Session) => Promise<void>> = {
    async 'plain-turn'(s) {
      await s.say(prompt('plain-turn'))
      await s.state('idle (done)')
    },
    async 'background-command'(s) {
      await s.say(prompt('background-command'))
      await s.state('idle (done) +')
      await s.stateAfter(s.seen.length, 'idle (done)')
    },
    async 'background-subagent'(s) {
      await s.say(prompt('background-subagent'))
      await s.state('idle (done) +')
      await s.stateAfter(s.seen.length, 'idle (done)')
    },
    async 'cancelled-subagent'(s) {
      await s.say(prompt('cancelled-subagent'))
      await s.state('idle (done)')
      await Bun.sleep(4_000)
    },
    async escape(s) {
      await s.say(prompt('escape'))
      await s.state('working')
      await Bun.sleep(5_000)
      s.key('\x1b')
      await s.state('idle')
    },
    /** The Stop button of the app, in place of the key. */
    async stop(s) {
      await s.say(prompt('escape'))
      await s.state('working')
      await Bun.sleep(4_000)
      await s.stop()
      await s.state('idle (interrupted)')
    },
    async permission(s) {
      await s.say(prompt('permission'))
      await s.state('blocked')
      await Bun.sleep(600)
      s.key('\r')
      await s.state('idle (done)')
    },
    async question(s) {
      await s.say(prompt('question'))
      await s.state('blocked')
      await Bun.sleep(600)
      s.key('\r')
      await s.state('idle (done)')
    },
    async plan(s) {
      await s.say(prompt('plan'))
      await s.state('blocked')
      await Bun.sleep(600)
    },
    async compaction(s) {
      await s.say(prompt('compaction'))
      await s.state('idle (done)')
      const count = s.seen.length
      s.key('/compact')
      await Bun.sleep(400)
      s.key('\r')
      await s.stateAfter(count, 'idle')
    },
    async kill(s) {
      await s.say(prompt('escape'))
      await s.state('working')
      // Its terminal host lives on, and tells the end.
      killAll(`PODIUM_SESSION_ID=${s.id}`, 'podium-host')
      await until('the end', async () => (await s.row())?.status === 'exited')
      await Bun.sleep(300)
    },
    async 'restart-turn'(s) {
      await s.say(prompt('escape'))
      await s.state('working')
      await Bun.sleep(4_000)
      s.watch()
      await restart(s)
      await s.state('idle (done)')
    },
    async 'restart-command'(s) {
      await s.say(prompt('background-command').replace('sleep 7', 'sleep 25'))
      await s.state('idle (done) +')
      s.watch()
      await restart(s)
      await s.stateAfter(s.seen.length, 'idle (done)')
    },
    /** The command ends, and Claude finishes a turn, while no daemon runs. */
    async 'restart-gap'(s) {
      await s.say(prompt('background-command'))
      await s.state('idle (done) +')
      const count = s.seen.length
      await daemon.crash()
      await Bun.sleep(13_000)
      const start = Date.now()
      await daemon.restart()
      const linked = Date.now()
      await until('the present state', () => s.seen.slice(count).length > 0, 10_000)
      console.log(
        `    restart: linked ${linked - start} ms after the daemon's start, ` +
          `"${s.seen[count]?.word}" ${Date.now() - linked} ms later`,
      )
      await s.state('idle (done)')
    },
    async 'restart-permission'(s) {
      await s.say(prompt('permission'))
      await s.state('blocked')
      await Bun.sleep(1_000)
      s.watch()
      await restart(s)
      s.key('\r')
      await s.state('idle (done)')
    },
    /** A message for an agent that waits for its own command goes in at once. */
    async 'message-waiting'(s) {
      await s.say(prompt('background-command').replace('sleep 7', 'sleep 30'))
      await s.state('idle (done) +')
      const count = s.seen.length
      const sent = Date.now()
      const outcome = await s.say('Reply only: pong.')
      console.log(`    message: ${outcome} after ${Date.now() - sent} ms, while the command ran`)
      await s.stateAfter(count + 1, 'idle (done) +')
      await s.stateAfter(s.seen.length, 'idle (done)')
    },
    async titles(s) {
      await s.say('Reply only: ok. This is about counting the red apples in a basket.')
      await s.state('idle (done)')
      await Bun.sleep(5_000)
      console.log(`    unnamed title: ${(await s.row())?.title}`)
      s.key('/rename apple basket')
      await Bun.sleep(400)
      s.key('\r')
      await Bun.sleep(3_000)
      const row = await s.row()
      console.log(`    renamed title: ${row?.title} (name: ${row?.name ?? 'none'})`)
    },
  }

  // The same with Claude behind the chat driver. What a key does there, the app does.
  for (const name of [
    'plain-turn',
    'background-command',
    'stop',
    'message-waiting',
    'restart-turn',
    'restart-command',
    'restart-gap',
  ]) {
    const run = runs[name]
    if (run) runs[`chat-${name}`] = run
  }
  // Here Claude says that it runs until its subagent is done.
  runs['chat-background-subagent'] = async (s) => {
    await s.say(prompt('background-subagent'))
    await s.state('working')
    await s.state('idle (done)', 60_000)
  }
  runs['chat-permission'] = async (s) => {
    await s.say(prompt('permission'))
    await s.state('blocked')
    await Bun.sleep(600)
    await s.allow()
    await s.state('idle (done)')
  }
  runs['chat-restart-permission'] = async (s) => {
    await s.say(prompt('permission'))
    await s.state('blocked')
    await Bun.sleep(1_000)
    await restart(s)
    await s.allow()
    await s.state('idle (done)')
  }

  // RUNS CLAUDE STARTS ITSELF (POD-9465): its command ends, and it goes on with no message of ours.
  const ownRun = (then: string, seconds = 4) =>
    `Use Bash with run_in_background true to run sleep ${seconds}, then reply only: started, and end your turn without waiting. Later, when you are told that it finished, ${then}`
  const touch = 'run exactly this with Bash: touch made.txt. Then reply only: finished.'
  const red =
    'use AskUserQuestion to ask me red or blue with exactly those two options. Then reply only: finished.'
  const begin = async (s: Session, then: string, state: string, seconds?: number) => {
    await s.say(ownRun(then, seconds))
    await s.state('idle (done) +')
    await s.stateAfter(s.seen.length, state)
  }
  const check = (what: string, ok: boolean, detail: unknown = '') => {
    console.log(`    ${ok ? 'ok' : 'NOT ok'}: ${what} ${detail}`)
    if (!ok) process.exitCode = 1
  }
  const oneCard = async (s: Session, status: string) => {
    await Bun.sleep(300)
    const cards = await s.cards()
    const found = cards.map((card) => `${card.kind} ${card.status}`).join(', ')
    check(`one card, ${status}`, cards.length === 1 && cards[0]?.status === status, `(${found})`)
  }
  /** Stop, and what the person sees of it. */
  const stopOwn = async (s: Session) => {
    const finished = (await s.now())?.state.turnFinishedAt
    const start = Date.now()
    let idle = 0
    const idled = s.state('idle (interrupted)', 10_000).then(() => {
      idle = Date.now() - start
    })
    await Promise.all([s.stop(), idled])
    check(
      'Idle within 2 s of Stop',
      idle < 2_000,
      `(${idle} ms, answered ${Date.now() - start} ms)`,
    )
    await Bun.sleep(1_500)
    check('no unread dot', (await s.now())?.state.turnFinishedAt === finished)
    const shown = await s.items()
    const notes = shown.filter((item) => item.role === 'system').map((i) => i.text)
    check(
      'no refusal in the chat',
      shown.length > 1 && !notes.some((n) => /refused/.test(n)),
      JSON.stringify(notes),
    )
  }
  /** The next message opens a turn as ever. */
  const goesOn = async (s: Session) => {
    const count = s.seen.length
    const outcome = await s.say('Reply only: pong.')
    await s.stateAfter(count, 'idle (done)')
    check(
      'the next message is answered',
      outcome === 'delivered' || outcome === 'accepted',
      outcome,
    )
  }
  Object.assign(runs, {
    async 'chat-own-stop'(s) {
      await begin(s, 'use Bash in the foreground to run sleep 20.', 'working')
      await Bun.sleep(2_500)
      await stopOwn(s)
      await goesOn(s)
    },
    async 'chat-own-permission'(s) {
      await begin(s, touch, 'blocked')
      await oneCard(s, 'asked')
      await s.allow()
      await s.stateAfter(s.seen.length - 1, 'idle (done)')
      await oneCard(s, 'answered')
    },
    async 'chat-own-question'(s) {
      await begin(s, red, 'blocked')
      await oneCard(s, 'asked')
      await s.allow({ kind: 'question', selections: [{ optionIndices: [1] }] })
      await s.stateAfter(s.seen.length - 1, 'idle (done)')
      await oneCard(s, 'answered')
    },
    async 'chat-own-stop-permission'(s) {
      await begin(s, touch, 'blocked')
      await oneCard(s, 'asked')
      await stopOwn(s)
      await oneCard(s, 'expired')
      await goesOn(s)
    },
    async 'chat-own-restart-permission'(s) {
      await begin(s, touch, 'blocked')
      await Bun.sleep(1_000)
      await restart(s)
      await oneCard(s, 'asked')
      await s.allow()
      await s.stateAfter(s.seen.length - 1, 'idle (done)')
      await oneCard(s, 'answered')
    },
    /** The same in a turn of ours. */
    async 'chat-stop-permission'(s) {
      await s.say(prompt('permission'))
      await s.state('blocked')
      await oneCard(s, 'asked')
      await stopOwn(s)
      await oneCard(s, 'expired')
      await goesOn(s)
    },
    /** Claude asks while no daemon runs. */
    async 'chat-own-gap-permission'(s) {
      await s.say(ownRun(touch, 7))
      await s.state('idle (done) +')
      const count = s.seen.length
      await daemon.crash()
      await Bun.sleep(12_000)
      await daemon.restart()
      await s.stateAfter(count, 'blocked')
      await until('the card', async () => (await s.cards()).length > 0, 10_000)
      await oneCard(s, 'asked')
      await s.allow()
      await s.stateAfter(s.seen.length - 1, 'idle (done)')
      await oneCard(s, 'answered')
    },
    async 'chat-own-message'(s) {
      await begin(
        s,
        'use Bash in the foreground to run sleep 6. Then reply only: finished.',
        'working',
      )
      await Bun.sleep(2_000)
      await Promise.all([
        s.say('Also reply: pong one.'),
        Bun.sleep(300).then(() => s.say('And reply: pong two.')),
      ])
      await until('the end', async () => s.last().startsWith('idle (done)') && !/\+/.test(s.last()))
      await Bun.sleep(4_000)
      const said = (await s.items()).filter((item) => item.role === 'user').map((item) => item.text)
      const own = said.filter((text) => /pong (one|two)/.test(text))
      check(
        'each message once, in order',
        own.length === 2 && /one/.test(own[0] ?? ''),
        JSON.stringify(own),
      )
    },
    async 'chat-own-message-interrupt'(s) {
      await begin(s, touch, 'blocked')
      const count = s.seen.length
      const outcome = await s.say('Do not touch it. Reply only: pong.', 'interrupt')
      await s.stateAfter(count, 'idle (done)')
      await oneCard(s, 'expired')
      const said = (await s.items()).filter((i) => i.role === 'user' && /Do not touch/.test(i.text))
      check('the message once', said.length === 1, outcome)
    },
  } satisfies typeof runs)

  const names = args.filter((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--claude')
  for (const name of names)
    if (!runs[name]) throw new Error(`Choose: ${Object.keys(runs).join(', ')}`)
  try {
    await until('the daemon and its claude', online)
    const version = spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout.trim()
    console.log(`${version}${watched ? ', watched' : ''}`)
    for (const name of names.length ? names : Object.keys(runs)) {
      const s = await session(
        name === 'plan' ? 'plan' : 'default',
        name.startsWith('chat-') ? 'claude-sdk' : 'generic-pty',
      )
      let failure = ''
      try {
        await until('the session', async () => (await s.row())?.status === 'live')
        // An older Claude says nothing before its first turn.
        await until('a first state', () => !['', 'unknown'].includes(s.last()), 6_000).catch(
          () => {},
        )
        await runs[name]?.(s)
      } catch (error) {
        failure = `\n    FAILED: ${error instanceof Error ? error.message : error}`
        process.exitCode = 1
      }
      const words = s.seen.map((entry) => `${entry.word} [${(entry.at / 1000).toFixed(1)}s]`)
      console.log(`${name}: ${words.join(' → ')}${failure}`)
      if (failure && name.startsWith('chat-')) {
        const said = daemon.output().split('\n')
        console.log(
          said
            .filter((line) => /claude/i.test(line))
            .slice(-12)
            .join('\n'),
        )
      } else if (failure) console.log(await screenOf(s.id))
      await s.end()
    }
  } finally {
    writeFileSync(join(root, 'daemon.log'), daemon.output())
    if (daemon.alive()) await daemon.crash()
    await server.close()
  }
}

const root = process.env.PODIUM_STATUS_LAB
const args = process.argv.slice(2)
if (root) {
  await lab(root, args)
  process.exit()
}
process.exitCode = await isolate(args)
