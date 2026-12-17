import { asMachineId, asSessionId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import { describe, expect, it } from 'vitest'
import { DAEMON_PLANE_LIVENESS } from '../../gateway/plane-liveness'
import type { Capability } from '../../issue-authz'
import { PlanLimitReached } from '../../plan-limits'
import { captureLogs } from '../../test-support/capture-logs'
import { AGENT_RELAY_REPLY_MAX_BYTES, AgentRelayGate } from './relay-gate'
import { IssueRefusal } from './service/refusal'
// Declares `worktree.free`, whose command status a person (or an agent) may ask for.
import './worktree-free-command'
// Production also declares the git command statuses before serving the relay.
import './issue-git-commands'

/**
 * What the server KNOWS about a failed agent command [POD-3805, POD-3802 §2].
 *
 * The gate caught every failure, replied `{ ok: false, error: err.message }`,
 * and logged nothing at all — so a whole day of failing `podium lock` calls left
 * no server-side trace, and the one line the agent did see was Drizzle's
 * `Failed query: …` wrapper with the executor's refusal dropped from `.cause`.
 */

const machineId = asMachineId('m1')
const sessionId = asSessionId('s1')

function gateFor(
  dispatch: () => Promise<unknown>,
  diagnostics?: boolean,
  role: 'admin' | 'member' = 'member',
): {
  gate: AgentRelayGate
  sent: ControlMessage[]
} {
  const sent: ControlMessage[] = []
  const gate = new AgentRelayGate({
    dispatch,
    capabilityForSession: () => ({ role }) as Capability,
    toMachine: (_machine, msg) => sent.push(msg),
    ...(diagnostics === undefined ? {} : { diagnostics }),
  })
  return { gate, sent }
}

async function relay(gate: AgentRelayGate): Promise<void> {
  await gate.run(machineId, {
    type: 'agentRelayRequest',
    requestId: 'r1',
    sessionId,
    router: 'issues',
    proc: 'update',
    input: {},
  })
}

/** An unexpected failure's answer (POD-7617): the generic sentence and the
 *  reference the gate's log line carries. */
const GENERIC =
  /^The server could not complete this request; the server log has the details \(reference: ([0-9a-f-]{36})\)/

/** The reference an answer names, and the one the gate logged. */
function referencesOf(
  reply: { error?: string },
  logs: ReturnType<typeof captureLogs>,
): { answered: string | undefined; logged: unknown } {
  return {
    answered: GENERIC.exec(reply.error ?? '')?.[1],
    logged: logs.at('warn').find((entry) => entry.msg === 'agent command failed')?.reference,
  }
}

/** The POD-3802 error: the wrapper an operator saw, over the cause nobody did. */
function wrappedRefusal(): Error {
  const refusal = new Error('transaction 4 has an open nested scope (5)')
  refusal.name = 'ParallelNestedTransactionError'
  return new Error('Failed query: insert into "locks"', { cause: refusal })
}

describe('a relayed agent command that fails', () => {
  for (const role of ['admin', 'member'] as const)
    it(`preserves a plan refusal and the ${role}'s upgrade hint`, async () => {
      const refusal = new PlanLimitReached(
        'storedBytes',
        5_000_000_000,
        4_250_000_000,
        'https://plans.example/upgrade',
      )
      const { gate, sent } = gateFor(
        () => Promise.reject(new TRPCError({ code: 'FORBIDDEN', cause: refusal })),
        false,
        role,
      )
      await relay(gate)
      expect(sent[0]).toMatchObject({
        ok: false,
        planLimit: refusal.body(),
        canUpgrade: role === 'admin',
      })
    })
  it('preserves an expected refusal message while logging its diagnostic cause', async () => {
    const logs = captureLogs()
    try {
      const { gate, sent } = gateFor(
        () =>
          Promise.reject(
            new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: 're-run with --outside-scope to confirm',
              cause: new Error('private policy context'),
            }),
          ),
        true,
      )
      await relay(gate)
      const reply = sent[0] as Extract<ControlMessage, { type: 'agentRelayResult' }>
      expect(reply.error).toBe('re-run with --outside-scope to confirm')
      expect(
        logs.at('warn').find((entry) => entry.msg === 'agent command failed')?.err,
      ).toMatchObject({
        cause: { message: 'private policy context' },
      })
    } finally {
      logs.restore()
    }
  })

  it('retains diagnostic causes for an internal tRPC failure', async () => {
    const { gate, sent } = gateFor(
      () =>
        Promise.reject(
          new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'command failed',
            cause: wrappedRefusal(),
          }),
        ),
      true,
    )
    await relay(gate)
    const reply = sent[0] as Extract<ControlMessage, { type: 'agentRelayResult' }>
    expect(reply.error).toMatch(GENERIC)
    expect(reply.error).toContain(
      ': TRPCError: command failed ← Failed query: insert into "locks" ← ' +
        'ParallelNestedTransactionError: transaction 4 has an open nested scope (5)',
    )
  })

  it('leaves a server log line naming the command, the session and the whole error', async () => {
    const logs = captureLogs()
    try {
      const { gate } = gateFor(() => Promise.reject(wrappedRefusal()))

      await relay(gate)

      const record = logs.at('warn').find((entry) => entry.msg === 'agent command failed')
      expect(record, 'a failed agent command must not be invisible on the server').toBeDefined()
      expect(record?.router).toBe('issues')
      expect(record?.proc).toBe('update')
      expect(record?.sessionId).toBe(sessionId)
      // The logger serializes `err.cause` recursively; handing it an `err` is
      // the whole fix. A `String(error)` here would stop at the wrapper.
      expect(record?.err).toMatchObject({
        message: 'Failed query: insert into "locks"',
        cause: { name: 'ParallelNestedTransactionError' },
      })
    } finally {
      logs.restore()
    }
  })

  it('tells a development agent the cause as well as the wrapper, after the reference', async () => {
    const { gate, sent } = gateFor(() => Promise.reject(wrappedRefusal()), true)

    await relay(gate)

    expect(sent).toHaveLength(1)
    const reply = sent[0] as Extract<ControlMessage, { type: 'agentRelayResult' }>
    expect(reply.ok).toBe(false)
    expect(reply.error).toMatch(GENERIC)
    expect(reply.error).toContain(
      ': Failed query: insert into "locks" ← ParallelNestedTransactionError: transaction 4 has an ' +
        'open nested scope (5)',
    )
  })

  it('answers a domain refusal in its own words, without a reference (POD-7617)', async () => {
    const logs = captureLogs()
    try {
      const { gate, sent } = gateFor(
        () => Promise.reject(new IssueRefusal('issues.update is outside your subtree')),
        false,
      )

      await relay(gate)

      const reply = sent[0] as Extract<ControlMessage, { type: 'agentRelayResult' }>
      expect(reply.error).toBe('issues.update is outside your subtree')
      const record = logs.at('warn').find((entry) => entry.msg === 'agent command failed')
      expect(record).toBeDefined()
      expect(record).not.toHaveProperty('reference')
    } finally {
      logs.restore()
    }
  })
})

describe('a relayed agent command that fails on a production server (POD-7615, POD-7617)', () => {
  it('tells the agent a reference, not the driver text, and logs the chain under it', async () => {
    const logs = captureLogs()
    try {
      const { gate, sent } = gateFor(() => Promise.reject(wrappedRefusal()), false)

      await relay(gate)

      const reply = sent[0] as Extract<ControlMessage, { type: 'agentRelayResult' }>
      expect(reply.error).toMatch(new RegExp(`${GENERIC.source}$`))
      expect(reply.error).not.toMatch(/Failed query|locks|nested scope/)
      const { answered, logged } = referencesOf(reply, logs)
      expect(answered).toBeDefined()
      expect(logged).toBe(answered)
      expect(
        logs.at('warn').find((entry) => entry.msg === 'agent command failed')?.err,
      ).toMatchObject({
        message: 'Failed query: insert into "locks"',
        cause: { name: 'ParallelNestedTransactionError' },
      })
    } finally {
      logs.restore()
    }
  })

  it('gives an internal tRPC failure over a cause the generic answer too', async () => {
    const { gate, sent } = gateFor(
      () =>
        Promise.reject(
          new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed query: insert into "locks"',
            cause: wrappedRefusal(),
          }),
        ),
      false,
    )

    await relay(gate)

    const reply = sent[0] as Extract<ControlMessage, { type: 'agentRelayResult' }>
    expect(reply.error).toMatch(new RegExp(`${GENERIC.source}$`))
  })

  it('keeps an internal error the command wrote itself, with no cause', async () => {
    const { gate, sent } = gateFor(
      () =>
        Promise.reject(
          new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'answer delivery is not wired' }),
        ),
      false,
    )

    await relay(gate)

    const reply = sent[0] as Extract<ControlMessage, { type: 'agentRelayResult' }>
    expect(reply.error).toBe('answer delivery is not wired')
  })

  it('keeps an expected refusal message as it was', async () => {
    const { gate, sent } = gateFor(
      () =>
        Promise.reject(
          new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 're-run with --outside-scope to confirm',
          }),
        ),
      false,
    )

    await relay(gate)

    const reply = sent[0] as Extract<ControlMessage, { type: 'agentRelayResult' }>
    expect(reply.error).toBe('re-run with --outside-scope to confirm')
  })
})

describe('an effect record created over the relay (POD-8015)', () => {
  /** Submit `effects.create` of `kind` over the relay; the gate's answer frame. */
  const submit = async (kind: string) => {
    let dispatched = 0
    const { gate, sent } = gateFor(async () => {
      dispatched += 1
      return { outcome: 'applied' }
    })
    await gate.run(machineId, {
      type: 'agentRelayRequest',
      requestId: 'r1',
      sessionId,
      router: 'sync',
      proc: 'submit',
      input: {
        mutationId: 'mut_1',
        command: 'effects.create',
        version: 1,
        input: { id: 'eff_1', kind, target: { kind: 'issue', id: 'iss_1' }, input: {} },
      },
    })
    return { answer: sent.at(-1) as unknown as { ok?: boolean; error?: string }, dispatched }
  }

  it.each([
    'session.interrupt',
    'session.park',
    'server.update',
    'no.such.kind',
  ])('refuses %s, whose status a person may not ask for, before any dispatch', async (kind) => {
    const { answer, dispatched } = await submit(kind)
    expect(answer).toMatchObject({ ok: false, error: 'effects.create is not permitted via relay' })
    expect(dispatched).toBe(0)
  })

  it.each([
    'worktree.free',
    'issue.merge',
  ])('lets requestable %s through to the sync write entry and its checks', async (kind) => {
    const { answer, dispatched } = await submit(kind)
    expect(answer).toMatchObject({ ok: true })
    expect(dispatched).toBe(1)
  })
})

/**
 * An answer too large for the asking agent's daemon link (POD-9010). An unbounded
 * `issues.list` answered with tens of MB in one frame; the next send found the link's
 * 16 MiB budget passed and ended it, and the agent saw only `agent relay timed out`.
 */
describe('a relayed answer over the reply limit', () => {
  function gateWithLimit(result: unknown, maxReplyBytes: number) {
    const sent: ControlMessage[] = []
    const gate = new AgentRelayGate({
      dispatch: async () => result,
      capabilityForSession: () => ({ role: 'member' }) as unknown as Capability,
      toMachine: (_machine, msg) => sent.push(msg),
      maxReplyBytes,
    })
    const run = async () =>
      await gate.run(machineId, {
        type: 'agentRelayRequest',
        requestId: 'r1',
        sessionId,
        router: 'issues',
        proc: 'list',
        input: {},
      })
    return { run, sent }
  }

  it('is refused in words the agent can act on, and the refusal is logged', async () => {
    const logs = captureLogs()
    try {
      const { run, sent } = gateWithLimit([{ description: 'x'.repeat(4096) }], 1024)
      await run()
      expect(sent).toHaveLength(1)
      const answer = sent[0] as { ok?: boolean; error?: string; result?: unknown }
      expect(answer.ok).toBe(false)
      expect(answer.result).toBeUndefined()
      expect(answer.error).toContain('issues.list')
      expect(answer.error).toContain('smaller --limit')
      const line = logs
        .at('warn')
        .find((r) => r.msg === 'an agent command answer is too large to send')
      expect(line).toMatchObject({ router: 'issues', proc: 'list', maxBytes: 1024 })
      expect(line?.bytes as number).toBeGreaterThan(4096)
    } finally {
      logs.restore()
    }
  })

  it('sends an answer within the limit unchanged', async () => {
    const { run, sent } = gateWithLimit([{ seq: 1, title: 'A' }], 1024)
    await run()
    expect(sent).toEqual([
      { type: 'agentRelayResult', requestId: 'r1', ok: true, result: [{ seq: 1, title: 'A' }] },
    ])
  })

  it('leaves the daemon link a quarter of its send budget by default', () => {
    expect(AGENT_RELAY_REPLY_MAX_BYTES).toBeLessThanOrEqual(
      DAEMON_PLANE_LIVENESS.sendBufferLimitBytes * 0.75,
    )
  })
})
