import { describe, expect, it } from 'vitest'
import { EFFECT_KINDS } from './kind-table'
import {
  EFFECT_PUBLISHED_INPUT,
  effectPublication,
  type PublishingEffectKind,
  SERVED_EFFECT_KINDS,
} from './published-input'

/** A kind's rule, as every process applies it to a stored input. */
const publishedBy =
  (kind: PublishingEffectKind) =>
  (input: Record<string, unknown>): unknown =>
    effectPublication([kind]).get(kind)?.publish?.(input)

const cases: { kind: PublishingEffectKind; input: Record<string, unknown>; expected: unknown }[] = [
  {
    kind: 'session.answer',
    input: { via: 'cli', interactionId: 'interaction', text: 'private answer' },
    expected: { via: 'cli', interactionId: 'interaction' },
  },
  {
    kind: 'issue.start',
    input: {
      brief: 'long brief',
      description: 'long description',
      machineId: 'machine',
      cwd: '/repo',
    },
    expected: { machineId: 'machine', cwd: '/repo' },
  },
  {
    // The record's input is the command body (POD-8060): no text, and no folders.
    kind: 'file.write',
    input: {
      cwd: '/repo',
      repoRoot: '/repo',
      path: '/repo/note.txt',
      size: 13,
      baseHash: 'before',
    },
    expected: { path: '/repo/note.txt', size: 13, baseHash: 'before' },
  },
  {
    kind: 'session.handoff',
    input: { machineId: 'machine', cwd: '/private', sessionId: 'session' },
    expected: { machineId: 'machine' },
  },
  {
    kind: 'upload.place',
    input: {
      sessionId: 'shell',
      fileId: 'server-id',
      filename: 'shot.png',
      mimeType: 'image/png',
      size: 12,
    },
    expected: { filename: 'shot.png', mimeType: 'image/png', size: 12 },
  },
  {
    kind: 'session.launch',
    input: {
      agentKind: 'codex',
      cwd: '/repo',
      title: 'Draft session',
      wake: false,
      draftIssue: { title: 'Draft issue' },
      prompt: 'private prompt',
      model: undefined,
      credentialId: 'cred_chosen',
    },
    expected: {
      agentKind: 'codex',
      cwd: '/repo',
      title: 'Draft session',
      wake: false,
      draftIssue: { title: 'Draft issue' },
      // A refused start's session is painted from this record alone (POD-7069).
      credentialId: 'cred_chosen',
    },
  },
  {
    // Its harness's own login is a choice too: null, carried as null.
    kind: 'session.launch',
    input: { agentKind: 'codex', cwd: '/repo', credentialId: null },
    expected: { agentKind: 'codex', cwd: '/repo', credentialId: null },
  },
]

describe('effect input publication policy', () => {
  it.each(cases)('preserves the $kind feed projection in server and worker', ({
    kind,
    input,
    expected,
  }) => {
    expect(publishedBy(kind)(input)).toEqual(expected)
  })

  it('keeps omitted optional fields absent and false/present fields intact', () => {
    expect(publishedBy('session.answer')({ via: 'cli' })).toEqual({ via: 'cli' })
    expect(
      publishedBy('file.write')({ cwd: '/r', path: '/r/empty', size: 0, baseHash: '' }),
    ).toEqual({
      path: '/r/empty',
      size: 0,
    })
  })

  it('publishes only served kinds, with whole inputs for kinds without a reduction rule', () => {
    const worker = effectPublication(['session.answer', 'issue.merge'])
    expect(worker.get('file.write')).toBeUndefined()
    expect(worker.get('issue.merge')?.publish).toBeUndefined()
    expect(worker.get('issue.merge')?.kind).toBe('issue.merge')
  })

  it('keeps the fingerprinted policy serializable across compiled processes', () => {
    expect(JSON.parse(JSON.stringify(EFFECT_PUBLISHED_INPUT))).toEqual(EFFECT_PUBLISHED_INPUT)
  })
})

describe('the effect kinds as data (POD-8161)', () => {
  it('serves exactly the kinds of the static table, each once', () => {
    const names = EFFECT_KINDS.map((kind) => kind.kind)
    expect(new Set(names).size).toBe(names.length)
    expect([...names].sort()).toEqual([...SERVED_EFFECT_KINDS].sort())
  })
})
