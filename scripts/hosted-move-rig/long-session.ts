/**
 * A LONG SESSION ON A TEST MACHINE, made before a move of the primary COPY (POD-9045). The copy's
 * own sessions keep their chat on machines the test may not reach, so their chat cannot show on
 * either side. This session runs on one of the rig's test machines: after the move, the screens
 * check times its chat on hosted (RIG_SCREEN_SYNTH_SESSION), which also proves that a moved
 * machine feeds chat to the hosted service after it reconnects.
 *
 *   bun --conditions=@podium/source scripts/hosted-move-rig/long-session.ts
 *     RIG_SERVER (the self-hosted copy), RIG_PASSWORD, RIG_SOURCE_DIR (the test machines' folders)
 *     RIG_LONG_MACHINE (default testbox-1), RIG_LONG_TURNS (default 40)
 *
 * Every fifth prompt starts `rig-long-output`, so the agent also writes a 64 KiB tool output.
 * Prints `{ sessionId, issueId, title, cwd, machine, turns }` once every prompt reached the agent.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_CODE_HARNESS_KIND } from '@podium/model'
import { submitNow } from '@podium/protocol'
import { login, trpc } from './admin'

const machineName = process.env.RIG_LONG_MACHINE ?? 'testbox-1'
const turns = Number(process.env.RIG_LONG_TURNS ?? 40)
const sourceDir = process.env.RIG_SOURCE_DIR
if (!sourceDir) throw new Error('RIG_SOURCE_DIR is required')
const CWD = '/work'

async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + ms
  let last: unknown
  for (;;) {
    // A session just created may not be found yet; a probe that throws is asked again.
    const value = await probe().catch((error: unknown) => {
      last = error
      return undefined
    })
    if (value !== undefined) return value
    if (Date.now() > deadline)
      throw new Error(`${what}: not within ${ms / 1000} s (${String(last ?? 'no answer')})`)
    await Bun.sleep(500)
  }
}

/** The prompts the scripted agent got, from its records on the test machine's folder. */
function prompts(sessionId: string): string[] {
  const file = join(sourceDir as string, machineName, 'agent-home', 'records', `${sessionId}.jsonl`)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { t: string; prompt?: string })
    .filter((entry) => entry.t === 'submit')
    .map((entry) => String(entry.prompt))
}

// biome-ignore lint/suspicious/noExplicitAny: the rig reads answers loosely and checks them itself
const api = trpc(await login()) as any
const machines = (await api.machines.list.query()) as { id: string; name: string }[]
const machine = machines.find((row) => row.name === machineName)
if (!machine) throw new Error(`no machine named ${machineName}`)
// A task with its first agent, as the owner's "New task" starts it (an `issue.start` record):
// after the move the screens check opens it by clicking the task in the work list, the way an
// owner does. A session without a task shows in no list an owner can click.
const issueId = `iss_${randomUUID()}`
const sessionId = randomUUID()
const title = `rig long session ${new Date().toISOString()}`
await submitNow(api, 'effects.create', {
  id: `eff_${randomUUID()}`,
  kind: 'issue.start',
  target: { kind: 'issue', id: issueId },
  // The test machine's folder is a fresh repository on `master`; the copy's default parent is not.
  input: {
    repoPath: CWD,
    title,
    parentBranch: 'master',
    defaultAgent: CLAUDE_CODE_HARNESS_KIND,
    machineId: machine.id,
    sessionId,
  },
})
await until('the long session to be live', 90_000, async () => {
  const status = await api.sessions.status.query({ ref: sessionId })
  return status?.status === 'live' ? true : undefined
})
for (let turn = 1; turn <= turns; turn++) {
  const text =
    turn % 5 === 0
      ? `rig-long-output ${sessionId} turn ${turn}`
      : `rig long session, turn ${turn} of ${turns}: summarize the previous step in a few lines`
  await api.sessions.sendText.mutate({ sessionId, text })
  await until(`turn ${turn} to reach the agent`, 120_000, async () =>
    prompts(sessionId).includes(text) ? true : undefined,
  )
}
console.log(JSON.stringify({ sessionId, issueId, title, cwd: CWD, machine: machineName, turns }))
