/**
 * EVERY LIST A PEER SENDS HAS A CAP THAT HOLDS (POD-8679).
 *
 * The server parses these schemas from a daemon (its hello, every daemon frame,
 * every report body, query answer and topic value) and from a client socket. zod 3
 * builds one issue per failing element, so an uncapped list let one 1 MiB frame
 * stall the machine process all its workspaces share. This walks every array and
 * record they reach, refuses one without a cap, and proves each cap refuses one
 * element more with a single issue, before its elements are parsed.
 */

import { MACHINE_SESSIONS_MAX, wireBoundOf } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { PeerHello } from './handshake/envelope'
import { ClientMessage } from './messages/client'
import { DaemonMessage } from './messages/daemon'
import { DaemonHandshake } from './messages/daemon-handshake'
import { MACHINE_QUERY_KINDS_BY_NAME } from './messages/machine-queries'
import { MACHINE_REPORT_KINDS } from './messages/machine-reports'
import { TOPIC_KINDS } from './planes/topics'

type Node = { path: string; schema: z.ZodTypeAny; max: number; kind: 'array' | 'record' }

/** The schemas the server parses from a peer, by name. */
function peerSchemas(): Map<string, unknown> {
  const roots = new Map<string, unknown>([
    ['PeerHello', PeerHello],
    ['DaemonHandshake', DaemonHandshake],
    ['DaemonMessage', DaemonMessage],
    ['ClientMessage', ClientMessage],
  ])
  for (const [kind, spec] of Object.entries(MACHINE_REPORT_KINDS)) {
    roots.set(`report.${kind}.body`, spec.body)
    if ('removal' in spec) roots.set(`report.${kind}.removal`, spec.removal)
  }
  for (const [name, query] of MACHINE_QUERY_KINDS_BY_NAME)
    roots.set(`query.${name}.answer`, query.answer)
  for (const [kind, decl] of Object.entries(TOPIC_KINDS))
    if ('publish' in decl) roots.set(`topic.${kind}.publish`, decl.publish)
  return roots
}

/**
 * Every bounded list reachable from the roots, through wrappers, unions and
 * pipelines, and every bare `z.array` / `z.record` that no bounded helper wraps.
 */
function listNodes(roots: Map<string, unknown>): { bounded: Node[]; bare: string[] } {
  const seen = new Set<z.ZodTypeAny>()
  const covered = new Set<z.ZodTypeAny>()
  const bounded: Node[] = []
  const bare: string[] = []
  function visit(schema: unknown, path: string): void {
    if (!(schema instanceof z.ZodType) || seen.has(schema)) return
    seen.add(schema)
    const bound = wireBoundOf(schema)
    if (bound && schema instanceof z.ZodEffects) {
      bounded.push({ path, schema, ...bound })
      covered.add(schema._def.schema)
    }
    if ((schema instanceof z.ZodArray || schema instanceof z.ZodRecord) && !covered.has(schema))
      bare.push(path)
    if (schema instanceof z.ZodObject) {
      for (const [field, child] of Object.entries(schema.shape)) visit(child, `${path}.${field}`)
    }
    if (schema instanceof z.ZodLazy) visit(schema.schema, path)
    for (const [key, child] of Object.entries(schema._def)) {
      if (key === 'shape') continue
      if (Array.isArray(child))
        for (const [i, value] of child.entries()) visit(value, `${path}.${key}[${i}]`)
      else visit(child, `${path}.${key}`)
    }
  }
  for (const [name, schema] of roots) visit(schema, name)
  return { bounded, bare }
}

describe('the lists a peer sends', () => {
  const roots = peerSchemas()
  const { bounded, bare } = listNodes(roots)

  it('are found: the walk reaches the report, query and topic schemas', () => {
    expect(roots.size).toBeGreaterThan(60)
    expect(bounded.length).toBeGreaterThan(90)
    expect(bounded.map((node) => node.path)).toContain('PeerHello.bindingSessionIds.innerType')
  })

  it('are all declared with a bounded helper', () => {
    expect(bare).toEqual([])
  })

  it('each refuse one element over the cap with one issue, before parsing an element', () => {
    const leaky: string[] = []
    for (const node of bounded) {
      // Wrong-typed elements: without the bound, every one would be an issue.
      const over =
        node.kind === 'array'
          ? Array(node.max + 1).fill(Symbol('not json'))
          : Object.fromEntries(
              Array.from({ length: node.max + 1 }, (_, i) => [`k${i}`, Symbol('x')]),
            )
      const result = node.schema.safeParse(over)
      if (result.success || result.error.issues.length !== 1) leaky.push(node.path)
    }
    expect(leaky).toEqual([])
  })

  it('include the hello inventory, capped at what one machine holds', () => {
    const ids = (count: number) =>
      PeerHello.safeParse({
        type: 'peerHello',
        v: 3,
        credential: { kind: 'machineKey', machineHint: 'm' },
        bindingSessionIds: Array.from({ length: count }, (_, i) => `s${i}`),
      })
    expect(ids(MACHINE_SESSIONS_MAX).success).toBe(true)
    expect(ids(MACHINE_SESSIONS_MAX + 1).error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', path: ['bindingSessionIds'] }),
    ])
    const hostile = PeerHello.safeParse({
      type: 'peerHello',
      v: 3,
      credential: { kind: 'machineKey', machineHint: 'm' },
      bindingSessionIds: Array(524_000).fill(0),
    })
    expect(hostile.error?.issues).toHaveLength(1)
  })
})
