import { describe, expect, it } from 'vitest'
import { MACHINE_QUERY_KINDS } from './machine-queries.js'

const UsageAnswer = MACHINE_QUERY_KINDS.usageRead.answer

const bucket = {
  hour: '2026-11-01T12:00:00.000Z',
  model: 'fixture-model',
  inputTokens: 20,
  outputTokens: 2,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  messages: 1,
}
const source = {
  path: '/fixture/transcript.jsonl',
  harness: 'claude-code',
  scannedBytes: 200,
  firstTsMs: 1_793_534_400_000,
  lastTsMs: 1_793_534_400_000,
  models: [],
  windowModels: [],
}
const result = {
  hostname: 'fixture-machine',
  buckets: [bucket],
  sources: [source],
}

describe('usage source wire compatibility', () => {
  it('accepts an older daemon without source hourly attribution', () => {
    expect(UsageAnswer.parse(result)).toEqual(result)
  })

  it('preserves modern source hourly attribution through the usage.read answer parser', () => {
    const modern = { ...result, sources: [{ ...source, windowBuckets: [bucket] }] }
    expect(JSON.stringify(UsageAnswer.parse(modern))).toBe(JSON.stringify(modern))
  })
})
