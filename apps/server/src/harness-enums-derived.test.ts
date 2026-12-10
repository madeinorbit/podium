/**
 * Wire-identity pins for POD-4539 (4.R deviation D2).
 *
 * Each of the five server sites now derives from the one closed set instead
 * of retyping it. These tests pin the DERIVED members to the pre-change
 * literal lists, so editing the list (or the slice) fails here first:
 * RED with the list edited, green with the derivation intact.
 */
import {
  AgentKind,
  BUILTIN_HARNESS_KINDS,
  CLOUD_HARNESS_KINDS,
  HANDOFF_HARNESS_KINDS,
  HarnessAgent,
} from '@podium/model'
import { describe, expect, it } from 'vitest'

describe('POD-4539 derived harness enums — wire identity', () => {
  it('keeps the full closed set byte-identical (harness identities)', () => {
    expect([...HarnessAgent.options]).toEqual([
      'claude-code',
      'codex',
      'grok',
      'opencode',
      'cursor',
      'pi',
      'antigravity',
    ])
    expect([...BUILTIN_HARNESS_KINDS]).toEqual([...HarnessAgent.options])
  })

  it('keeps the tool-belt kind enum byte-identical (AgentKind plus shell)', () => {
    expect([...AgentKind.options]).toEqual([
      'claude-code',
      'codex',
      'grok',
      'opencode',
      'cursor',
      'pi',
      'antigravity',
      'shell',
    ])
  })

  it('keeps the two-member subsets byte-identical (cloud-runtime, machines/rpc handoffExport)', () => {
    expect([...CLOUD_HARNESS_KINDS]).toEqual(['claude-code', 'codex'])
    expect([...HANDOFF_HARNESS_KINDS]).toEqual(['claude-code', 'codex'])
  })

})
