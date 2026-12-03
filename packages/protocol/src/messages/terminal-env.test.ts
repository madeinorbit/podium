import { asSessionId } from '@podium/model'
import { expect, it } from 'vitest'
import { SessionStartMaterialMessage } from './session-run'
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

it('carries no first prompt and no instructions (POD-7758): a run command brings them', () => {
  const parsed = SpawnMessage.parse({
    ...base,
    initialPrompt: 'human task',
    instructions: [{ source: 'podium:workflow', content: 'hidden workflow context' }],
  })
  expect(parsed).not.toHaveProperty('initialPrompt')
  expect(parsed).not.toHaveProperty('instructions')
})

it('the start material refuses blank instruction sources or content', () => {
  const material = { type: 'sessionStartMaterial' as const, requestId: 'r1', ok: true }
  expect(
    SessionStartMaterialMessage.safeParse({
      ...material,
      instructions: [{ source: '', content: 'rules' }],
    }).success,
  ).toBe(false)
  expect(
    SessionStartMaterialMessage.safeParse({
      ...material,
      instructions: [{ source: 'workflow', content: '' }],
    }).success,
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
