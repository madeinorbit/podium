/**
 * A session tool token is resolved by any server process (POD-7776, criteria 8 and 9): the
 * process that made it for a start and another one that a later `/mcp` call reaches resolve the
 * same session from the database alone, and so does a process started after the first one died.
 */
import { expect, test } from 'bun:test'
import { startCoreTestCluster } from './test-support/core-test-cluster'

test.each([
  'sqlite',
  'pg',
] as const)('%s: a tool token made in one process names its session in another, and after a restart', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const maker = 0
    const other = cluster.size - 1
    expect(other).not.toBe(maker)
    const token = (await cluster.session(maker, {
      op: 'toolToken',
      sessionId: 's-mounted',
    })) as string
    expect(typeof token).toBe('string')
    // The process that did not make the token resolves it.
    expect(await cluster.session(other, { op: 'toolTokenSession', token })).toBe('s-mounted')
    expect(await cluster.session(other, { op: 'toolTokenSession', token: 'forged' })).toBeNull()
    // It derives the same clear text for the session's next start.
    expect(await cluster.session(other, { op: 'toolToken', sessionId: 's-mounted' })).toBe(token)

    // The maker restarts: the token an agent was started with still names the session.
    await cluster.kill(maker)
    await cluster.start(maker)
    expect(await cluster.session(maker, { op: 'toolTokenSession', token })).toBe('s-mounted')
    expect(await cluster.session(maker, { op: 'toolToken', sessionId: 's-mounted' })).toBe(token)
  } finally {
    await cluster.close()
  }
}, 120_000)
