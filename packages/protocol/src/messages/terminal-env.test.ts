import { asSessionId } from '@podium/model'
import { expect, it } from 'vitest'
import { ReattachMessage, SpawnMessage } from './terminal'

const base = {
  type: 'spawn' as const,
  sessionId: asSessionId('s1'),
  agentKind: 'claude-code' as const,
  cwd: '/tmp',
  geometry: { cols: 80, rows: 24 },
}

it('accepts an env map', () => {
  const parsed = SpawnMessage.parse({ ...base, env: { ANTHROPIC_API_KEY: 'sk-1' } })
  expect(parsed.env).toEqual({ ANTHROPIC_API_KEY: 'sk-1' })
})

it('treats env as optional — an old server omitting it still parses', () => {
  expect(SpawnMessage.parse(base).env).toBeUndefined()
})

it('rejects a non-string env value', () => {
  expect(SpawnMessage.safeParse({ ...base, env: { A: 1 } }).success).toBe(false)
})

it('accepts attributed machine instructions separately from the initial prompt', () => {
  const parsed = SpawnMessage.parse({
    ...base,
    initialPrompt: 'human task',
    instructions: [{ source: 'podium:workflow', content: 'hidden workflow context' }],
  })
  expect(parsed.initialPrompt).toBe('human task')
  expect(parsed.instructions).toEqual([
    { source: 'podium:workflow', content: 'hidden workflow context' },
  ])
})

it('rejects blank instruction sources or content', () => {
  expect(
    SpawnMessage.safeParse({ ...base, instructions: [{ source: '', content: 'rules' }] }).success,
  ).toBe(false)
  expect(
    SpawnMessage.safeParse({ ...base, instructions: [{ source: 'workflow', content: '' }] })
      .success,
  ).toBe(false)
})

it('carries no observation checkpoint across spawn and reattach (POD-7757)', () => {
  const checkpoint = { schemaVersion: 1, turnEpoch: 5 }
  const spawn = {
    type: 'spawn' as const,
    sessionId: asSessionId('s1'),
    agentKind: 'claude-code' as const,
    cwd: '/tmp',
    geometry: { cols: 80, rows: 24 },
  }
  // The server keeps no copy of the daemon's checkpoint, so none travels: an older
  // server's field is dropped at parse, and the observer continues from its own row.
  expect(SpawnMessage.parse({ ...spawn, observationCheckpoint: checkpoint })).not.toHaveProperty(
    'observationCheckpoint',
  )
  expect(
    ReattachMessage.parse({
      type: 'reattach',
      sessionId: asSessionId('s1'),
      durableLabel: 'podium-s1',
      agentKind: 'claude-code',
      cwd: '/tmp',
      lastKnownGeometry: { cols: 80, rows: 24 },
      observationCheckpoint: checkpoint,
    }),
  ).not.toHaveProperty('observationCheckpoint')
})
