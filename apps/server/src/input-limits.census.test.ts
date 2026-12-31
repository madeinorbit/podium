import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boundedArray, boundedRecord, wireBoundOf } from '@podium/model'
import {
  ClientMessage,
  ClientPtyInputMetadata,
  DaemonHandshake,
  MACHINE_QUERY_KINDS_BY_NAME,
  PeerHello,
  TOPIC_KINDS,
} from '@podium/protocol'
import {
  CommitNameField,
  DaemonMessage,
  MACHINE_COMMAND_KINDS,
  MACHINE_REPORT_KINDS,
} from '@podium/protocol/daemon'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { EFFECT_KINDS } from './modules/effects/kind-table'
import { machineCommandKinds } from './modules/machine-commands/kinds'
import { plainCommands } from './modules/plain-command/commands'
import { disposeOracles, makeOracle } from './modules/sessions/oracle-support'
import { appRouter } from './router'

afterEach(disposeOracles)

// Walk the actual parsers, including schemas imported from other packages.
// Inspect the input side of pipelines, not their output transformation.
function missingBounds(roots: Map<string, unknown>): string[] {
  const seen = new Set<z.ZodTypeAny>()
  const gaps: string[] = []
  function visit(schema: unknown, path: string): void {
    if (!(schema instanceof z.ZodType) || seen.has(schema)) return
    seen.add(schema)
    if (schema instanceof z.ZodString && schema.maxLength === null) {
      // Commit names have an anchored 7–64 character bound in their grammar (POD-9320).
      const boundedCommit =
        schema === CommitNameField &&
        schema._def.checks.some(
          (check) => check.kind === 'regex' && check.regex.toString() === '/^[0-9a-f]{7,64}$/',
        )
      if (!boundedCommit) gaps.push(path)
    }
    if (schema instanceof z.ZodArray && !schema._def.maxLength && !schema._def.exactLength)
      gaps.push(`${path}[]`)
    if (schema instanceof z.ZodObject) {
      for (const [field, child] of Object.entries(schema.shape)) visit(child, `${path}.${field}`)
    }
    if (schema instanceof z.ZodLazy) visit(schema.schema, path)
    if (schema instanceof z.ZodPipeline) {
      visit(schema._def.in, path)
      return
    }
    // Wrappers, arrays, record keys and values, tuples, unions and intersections.
    for (const [key, child] of Object.entries(schema._def)) {
      if (Array.isArray(child)) {
        for (const [i, value] of child.entries()) visit(value, `${path}.${key}[${i}]`)
      } else visit(child, `${path}.${key}`)
    }
  }
  for (const [name, schema] of roots) visit(schema, name)
  return gaps.sort()
}

it('finds an unbounded nested input through a wrapper, an array and a union', () => {
  const input = z.object({ choice: z.union([z.null(), z.array(z.string()).optional()]) })
  expect(missingBounds(new Map([['probe', input]]))).toHaveLength(2)
})

it('bounds all strings and arrays in API inputs, including pass-through commands', async () => {
  const roots = new Map<string, unknown>()
  roots.set('socket.client', ClientMessage)
  roots.set('socket.pty', ClientPtyInputMetadata)
  const procedures = appRouter._def.procedures as unknown as Record<
    string,
    { _def: { inputs: unknown[] } }
  >
  for (const [name, procedure] of Object.entries(procedures)) {
    for (const [i, input] of procedure._def.inputs.entries()) roots.set(`trpc.${name}[${i}]`, input)
  }
  const plain = plainCommands()
  for (const name of plain.names()) {
    const { registration } = plain.lookup(name)!
    roots.set(
      `plain.${name}`,
      ('contract' in registration ? registration.contract : registration.def).input,
    )
  }
  const { reg } = await makeOracle()
  const sync = reg.services.syncWrite.registry
  for (const name of sync.names()) roots.set(`sync.${name}`, sync.lookup(name)!.input)
  for (const kind of EFFECT_KINDS) roots.set(`effect.${kind.kind}`, kind.input)
  for (const name of MACHINE_COMMAND_KINDS) {
    const request = machineCommandKinds.get(name)?.status?.request
    if (request) roots.set(`command.${name}`, request.input)
  }
  for (const [name, query] of MACHINE_QUERY_KINDS_BY_NAME) {
    if (query.askedBy.includes('member')) roots.set(`query.${name}`, query.request)
  }
  expect(roots.size).toBeGreaterThan(300)
  expect(missingBounds(roots)).toEqual([])
})

// A daemon is a peer on a process many workspaces share, and its first frame is
// parsed before its credential is checked (POD-8679). Its strings may be large (file
// chunks, transcript text), so only lists are held to a cap here: zod 3 builds one
// issue per failing element, and an uncapped list let one 1 MiB frame stall the
// process. The cap refuses before the walk (`@podium/model` wire-bounds).
function uncappedLists(roots: Map<string, unknown>): string[] {
  const seen = new Set<z.ZodTypeAny>()
  const covered = new Set<z.ZodTypeAny>()
  const gaps: string[] = []
  function visit(schema: unknown, path: string): void {
    if (!(schema instanceof z.ZodType) || seen.has(schema)) return
    seen.add(schema)
    // boundedArray / boundedRecord check the length first and then hand the value
    // to the z.array / z.record they wrap; a bare one anywhere else is a gap, even
    // with a .max(): zod 3 still parses every element of an array over its max.
    if (schema instanceof z.ZodEffects && wireBoundOf(schema)) covered.add(schema._def.schema)
    if ((schema instanceof z.ZodArray || schema instanceof z.ZodRecord) && !covered.has(schema))
      gaps.push(schema instanceof z.ZodArray ? `${path}[]` : `${path}{}`)
    if (schema instanceof z.ZodObject) {
      for (const [field, child] of Object.entries(schema.shape)) visit(child, `${path}.${field}`)
    }
    if (schema instanceof z.ZodLazy) visit(schema.schema, path)
    for (const [key, child] of Object.entries(schema._def)) {
      if (key === 'shape') continue
      if (Array.isArray(child)) {
        for (const [i, value] of child.entries()) visit(value, `${path}.${key}[${i}]`)
      } else visit(child, `${path}.${key}`)
    }
  }
  for (const [name, schema] of roots) visit(schema, name)
  return gaps.sort()
}

it('finds a bare list through a wrapper, a union and a bounded record', () => {
  const input = z.object({
    a: z.union([z.null(), z.array(z.string()).max(2).optional()]),
    b: z.record(z.string(), boundedArray(z.number(), 2)),
    c: boundedRecord(z.string(), z.array(z.number()), 2),
    d: boundedArray(z.string(), 2).optional(),
  })
  expect(uncappedLists(new Map([['probe', input]]))).toEqual([
    'probe.a.options[1].innerType[]',
    'probe.b{}',
    'probe.c.schema.valueType[]',
  ])
})

it('caps every list a daemon or a client socket sends the server', () => {
  const roots = new Map<string, unknown>([
    ['daemon.hello', PeerHello],
    ['daemon.legacyHandshake', DaemonHandshake],
    ['daemon.frame', DaemonMessage],
    ['socket.client', ClientMessage],
    ['socket.pty', ClientPtyInputMetadata],
  ])
  for (const [kind, spec] of Object.entries(MACHINE_REPORT_KINDS)) {
    roots.set(`report.${kind}`, spec.body)
    if ('removal' in spec) roots.set(`report.${kind}.removal`, spec.removal)
  }
  for (const [name, query] of MACHINE_QUERY_KINDS_BY_NAME) roots.set(`answer.${name}`, query.answer)
  for (const [kind, decl] of Object.entries(TOPIC_KINDS))
    if ('publish' in decl) roots.set(`topic.${kind}`, decl.publish)
  expect(roots.size).toBeGreaterThan(60)
  expect(uncappedLists(roots)).toEqual([])
})

it('bounds inline Zod strings in HTTP routes outside tRPC', () => {
  const gaps: string[] = []
  const files = readdirSync(import.meta.dirname, { recursive: true, encoding: 'utf8' }).filter(
    (name) => /(?:^|[-/])routes?\.ts$|member-links\.ts$/.test(name),
  )
  expect(files).toContain('member-routes.ts')
  for (const file of files) {
    const source = readFileSync(join(import.meta.dirname, file), 'utf8')
    for (const match of source.matchAll(/\bz\s*\.string\(\)(?:\s*\.\w+\([^()]*\))*/g)) {
      if (!match[0].includes('.max('))
        gaps.push(`${file}:${source.slice(0, match.index).split('\n').length}`)
    }
  }
  expect(gaps).toEqual([])
})
