/**
 * HOW BIG A `session.run` BODY IS (POD-7680 part A, "measure first"; POD-7758).
 *
 * A machine command carries at most 64 KB of JSON. The run's setup carries the process start
 * without the secret and the instructions, plus the work-folder and conversation plans and the
 * observation checkpoint, whose size the schema does not bound. This measures the body the
 * server really hands over for a shell's and an agent's wake, then grows the agent's to the
 * largest checkpoint the checkpoint schema can hold with realistic text, and fails above 32 KB.
 *
 * A FIRST START (POD-7758) adds its wish: the binding, the launch selection, a sign-in pane's
 * home, a resume reference and a first prompt of up to {@link FIRST_START_PROMPT_MAX_BYTES}.
 * Its wish plus the largest setup must stay below 48 KB of the 64 KB a command carries: the
 * bound that decides how long a first prompt the wish may carry.
 *
 * Checked on every run; PODIUM_MEASURE_RUN_BODY=1 prints the sizes.
 */
import {
  FIRST_START_PROMPT_MAX_BYTES,
  jsonByteLength,
  type SessionRunCommandBody,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { runCommandsSent, runEnded, runStarted } from '../../test-support/session-run'
import { disposeOracles, makeOracle, type Oracle } from './oracle-support'

afterEach(() => disposeOracles())

const MEASURE = process.env.PODIUM_MEASURE_RUN_BODY === '1'
const LIMIT = 32 * 1024
const FIRST_START_LIMIT = 48 * 1024

/** The largest first-start wish (POD-7758): every field at a long, real value. */
function largestFirstStartWish(binding: unknown): Record<string, unknown> {
  // The prompt's JSON text at the limit, as the server measures it (quotes included).
  const prompt = 'p'.repeat(FIRST_START_PROMPT_MAX_BYTES - 2)
  return {
    origin: 'first-start',
    firstStart: {
      binding,
      model: 'claude-opus-'.padEnd(64, 'm'),
      effort: 'xhigh',
      subagentModel: 'claude-sonnet-'.padEnd(64, 's'),
      seedCliTheme: true,
      requestedDriverId: 'codex-app-server',
      loginHarness: 'codex',
      loginHome: { credentialId: 'cred_'.padEnd(40, 'c'), homeId: 'h'.repeat(64) },
      resume: { kind: 'codex-thread', value: '0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
      initialPrompt: prompt,
      workflowRevisionId: 'wfr_'.padEnd(40, 'w'),
    },
  }
}

/** A long, realistic checkpoint at the schema's own limits (32 accepted transition ids). */
function largestCheckpoint(sessionId: string): unknown {
  const at = new Date(0).toISOString()
  const id = (n: number) => `transition-${n}-${'0123456789abcdef'.repeat(4)}`
  const cursor = {
    kind: 'byte-offset',
    path: `/home/user/.codex/sessions/2026/12/03/rollout-${'x'.repeat(64)}.jsonl`,
    offset: 9_999_999_999,
    line: 99_999,
  }
  return {
    schemaVersion: 1,
    podiumSessionId: sessionId,
    provider: 'codex',
    providerSessionId: '0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    bindingVersion: 12,
    lifecycleObservationGeneration: 40,
    providerCursor: cursor,
    bootstrapCursor: cursor,
    lastAcceptedLiveCursor: cursor,
    turnEpoch: 400,
    providerTurnId: 'turn-'.padEnd(64, 'y'),
    providerPromptId: 'prompt-'.padEnd(64, 'z'),
    turnState: {
      phase: 'waiting',
      since: at,
      turnStartedAt: at,
      question: {
        kind: 'approval',
        text: 'Q'.repeat(2000),
        options: ['a'.repeat(200), 'b'.repeat(200)],
      },
      tool: { name: 'shell', detail: 'd'.repeat(1000) },
    },
    terminalFence: { kind: 'turn_ended', turnEpoch: 400, transitionId: id(0) },
    providerAt: at,
    acceptedAt: at,
    lastLiveReceiptAt: at,
    lastTransitionId: id(0),
    acceptedTransitionIds: Array.from({ length: 32 }, (_, n) => id(n)),
  }
}

/** What a work-folder plan and a conversation plan add, with long but real paths. */
function plans(sessionId: string): Record<string, unknown> {
  const repo = `/home/${'u'.repeat(32)}/src/${'project'.repeat(8)}`
  const branch = `issue/9999-${'a-long-slug-'.repeat(8)}`
  return {
    credential: { credentialId: 'cred_'.padEnd(40, 'c'), delivery: 'env', homeId: 'default' },
    workFolder: {
      issueId: 'iss_'.padEnd(40, 'i'),
      repoPath: repo,
      path: `${repo}/.worktrees/${branch.replace(/\//g, '-')}`,
      branch,
      fallback: {
        branch: `resume/${branch}`,
        path: `${repo}/.worktrees/resume-${branch.replace(/\//g, '-')}`,
        startPoints: [`refs/heads/integrate/${'parent-'.repeat(8)}`, 'HEAD'],
      },
    },
    conversation: {
      sessionId,
      agentKind: 'codex',
      resume: { kind: 'codex-thread', value: '0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
      toHomeId: 'default',
      toDelivery: 'env',
      account: 'cred_'.padEnd(40, 'c'),
    },
    priorStatus: 'hibernated',
  }
}

/**
 * The `session.run` bodies the server hands over for a parked shell or agent: its first start's
 * and its wake's.
 */
async function wakeRun(
  o: Oracle,
  agentKind: 'shell' | 'codex',
): Promise<{ first: SessionRunCommandBody; wake: SessionRunCommandBody }> {
  const { sessionId } = await o.call.sessions.create({ agentKind, cwd: '/p' })
  await runStarted(o.reg, sessionId)
  const first = runCommandsSent(o.daemon, sessionId)[0]?.body as SessionRunCommandBody
  expect(first?.wish.firstStart).toBeDefined()
  await o.reg.gateway.routeDaemonFrame(o.store.hostMachine!.id, {
    type: 'bind',
    sessionId,
    cmd: agentKind,
    cwd: '/p',
    agentKind,
    geometry: { cols: 80, rows: 24 },
  })
  // The first start ends with the bind (POD-7758); the wake below is a run of its own.
  await runEnded(o.reg, sessionId)
  if (agentKind !== 'shell') {
    await o.reg.gateway.routeDaemonFrame(o.store.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: '0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
    })
  }
  if (agentKind === 'shell') {
    // A shell has no resume reference to hibernate on: it parks by exiting.
    await o.reg.gateway.routeDaemonFrame(o.store.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
  } else {
    expect(await o.call.sessions.hibernate({ sessionId })).toEqual({ ok: true })
  }
  o.daemon.length = 0
  await o.call.sessions.resurrect({ sessionId })
  await runStarted(o.reg, sessionId)
  const sent = runCommandsSent(o.daemon, sessionId).at(-1)
  expect(sent).toBeDefined()
  const body = sent!.body as SessionRunCommandBody
  expect(body.wish.origin).not.toBe('first-start')
  expect(body.setup).toBeDefined()
  return { first, wake: body }
}

describe('the size of a session.run body (POD-7680, POD-7758)', () => {
  it('stays under 32 KB for a wake and under 48 KB for the largest first start', async () => {
    const o = await makeOracle()
    const shell = (await wakeRun(o, 'shell')).wake
    const { first, wake: agent } = await wakeRun(o, 'codex')
    const sid = agent.sessionId
    const agentSetup = agent.setup!
    const bodies = {
      shell,
      'agent on an issue': { ...agent, setup: { ...agentSetup, ...plans(sid) } },
      'largest checkpoint': {
        ...agent,
        setup: {
          ...agentSetup,
          spawn: { ...agentSetup.spawn, observationCheckpoint: largestCheckpoint(sid) },
          ...plans(sid),
        },
      },
    }
    const sizes = Object.fromEntries(Object.entries(bodies).map(([k, v]) => [k, jsonByteLength(v)]))
    if (MEASURE) console.log(`POD-7680 session.run body sizes (bytes): ${JSON.stringify(sizes)}`)
    for (const size of Object.values(sizes)) expect(size).toBeLessThan(LIMIT)

    // POD-7758: the largest first-start wish over the largest setup measured above.
    const largest = bodies['largest checkpoint']
    const firstStart = {
      sessionId: largest.sessionId,
      wish: largestFirstStartWish(first.wish.firstStart!.binding),
      setup: largest.setup,
    }
    const promptBytes = jsonByteLength(
      (firstStart.wish.firstStart as { initialPrompt: string }).initialPrompt,
    )
    expect(promptBytes).toBe(FIRST_START_PROMPT_MAX_BYTES)
    const firstStartSize = jsonByteLength(firstStart)
    if (MEASURE) {
      console.log(
        `POD-7758 first-start body (largest wish + largest setup), bytes: ${firstStartSize}; ` +
          `wish alone: ${jsonByteLength(firstStart.wish)}`,
      )
    }
    expect(firstStartSize).toBeLessThan(FIRST_START_LIMIT)
  })
})
