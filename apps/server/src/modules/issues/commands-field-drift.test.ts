import { ISSUE_COMMANDS } from '@podium/issue-client'
import { asSessionId, LABEL_COLOR_SLOTS, LabelColor } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { z } from 'zod'
import { issueRegistry } from './registry'

/**
 * FIELD-level drift pins (#347). The name-level drift test
 * (packages/issue-client/src/commands.drift.test.ts) only guards command NAMES;
 * a flag existing on one side but not the other (the `--audience` asymmetry that
 * motivated #346/#347) sailed through it. The CLI table is presentation over the
 * server registry, so shapes are not 1:1 — these tests pin the two highest-risk
 * WRITE commands (create, update) field-by-field through the CLI→proc alias map,
 * with every intentional gap named and justified. Add a field to one side
 * without the other and this fails the same day.
 */

const shapeKeys = (schema: unknown): Set<string> =>
  new Set(Object.keys((schema as z.ZodObject<z.ZodRawShape>).shape))

const cliShape = (name: string): Set<string> => {
  const cmd = ISSUE_COMMANDS.find((c) => c.name === name)
  if (!cmd) throw new Error(`no CLI command ${name}`)
  return shapeKeys(cmd.args)
}

/** CLI flag → proc field renames (the CLI's friendlier verbs). */
const CLI_ALIASES: Record<string, string> = {
  agent: 'defaultAgent',
  model: 'defaultModel',
  effort: 'defaultEffort',
  profile: 'agentProfile',
  createLabel: 'createLabels',
  machine: 'machineId',
  start: 'startNow',
}

function mapCliKeys(keys: Set<string>): Set<string> {
  // cloudPlaceFromFlags packs all three placement choices into the cloud field.
  for (const flag of ['sandbox', 'size', 'provider']) {
    expect(keys.delete(flag), `CLI declares --${flag}`).toBe(true)
  }
  return new Set(['cloud', ...[...keys].map((k) => CLI_ALIASES[k] ?? k)])
}

describe('CLI table ↔ server registry FIELD drift (#347)', () => {
  it('update: every server patch field is settable from the CLI, and vice versa', () => {
    const serverInput = issueRegistry.defs.update.input as z.ZodObject<z.ZodRawShape>
    const patchKeys = shapeKeys(serverInput.shape.patch)
    // Intentional gaps — each must stay justified:
    //  - archived: the CLI exposes it as the dedicated `archive` command.
    patchKeys.delete('archived')
    const cliKeys = mapCliKeys(cliShape('update'))
    cliKeys.delete('id') // outer input field, not part of the patch
    // `--pinned` is not a field of the task: it creates or removes the caller's
    // human's own pin record of it (POD-6692).
    cliKeys.delete('pinned')
    // Revision arbitration and close confirmation belong to the command
    // envelope, not to the persisted issue patch.
    for (const field of ['expectedRevision', 'confirmInterrupt']) {
      expect(cliKeys.has(field), `CLI declares ${field}`).toBe(true)
      expect(shapeKeys(serverInput).has(field), `server envelope declares ${field}`).toBe(true)
      cliKeys.delete(field)
    }
    expect([...cliKeys].sort()).toEqual([...patchKeys].sort())
  })

  it('create: every server create field is settable from the CLI, and vice versa', () => {
    const serverKeys = shapeKeys(issueRegistry.defs.create.input)
    // Intentional gaps — each must stay justified:
    //  - linear: set by the Linear import integration, not a human/agent flag;
    //  - mutationId: sync/idempotency plumbing, supplied by transports;
    //  - id/startSessionId: client-minted identities an insert-shaped optimistic
    //    UI reconciles against (POD-1722). Same class as mutationId — supplied by
    //    a transport that already holds the row it is reconciling, which a CLI
    //    invocation never does. A flag would let a human forge either identity;
    //  - origin: DERIVED from the caller, never accepted (#198/#348);
    //  - attachments: ids of uploads an app's dialog holds before the task exists. The CLI
    //    attaches files to a filed task: `podium issue artifact <id> --add <file>`.
    for (const k of ['linear', 'mutationId', 'id', 'startSessionId', 'attachments'])
      serverKeys.delete(k)
    expect(serverKeys.has('origin')).toBe(false) // forgeable-provenance regression guard
    const cliKeys = mapCliKeys(cliShape('create'))
    expect([...cliKeys].sort()).toEqual([...serverKeys].sort())
  })

  /**
   * POD-1545: `start` is the third WRITE command worth pinning field-by-field. It grew
   * `defaultModel`/`defaultEffort` on the proc and `--model`/`--effort` on the CLI at
   * the same moment BECAUSE nothing was watching the pair before — the reported symptom
   * was `unknown flag --model` on a field the store had supported all along.
   */
  it('start: every server field is settable from the CLI, and vice versa', () => {
    const serverKeys = shapeKeys(issueRegistry.defs.start.input)
    // Intentional gaps — each must stay justified:
    //  - sessionId: the device-minted session identity, supplied by transports.
    //  - mutationId/expectedRev/…: sync plumbing from `env`, supplied by transports.
    for (const k of ['mutationId', 'expectedRev', 'origin', 'sessionId']) serverKeys.delete(k)
    // start's proc spells the harness `agentKind` (a one-shot override) where create's
    // spells it `defaultAgent`; the CLI flag is `--agent` on both, and CLI_ALIASES maps
    // it to `defaultAgent`. Normalise onto that so the pin compares like with like.
    serverKeys.delete('agentKind')
    serverKeys.add('defaultAgent')
    const cliKeys = mapCliKeys(cliShape('start'))
    //  - machine: the CLI resolves a machine NAME and writes the pin via a separate
    //    issues.update before starting, so it is deliberately not a start input.
    cliKeys.delete('machineId')
    cliKeys.delete('cloud') // saved by the same placement update before the start
    expect([...cliKeys].sort()).toEqual([...serverKeys].sort())
  })

  it('attachSession: newSubissue accepts no origin (derived from the caller, #348)', () => {
    const input = issueRegistry.defs.attachSession.input as z.ZodObject<z.ZodRawShape>
    const sub = input.shape.newSubissue as z.ZodOptional<z.ZodObject<z.ZodRawShape>>
    expect(Object.keys(sub.unwrap().shape)).toEqual(['title'])
    expect(input.safeParse({ sessionId: asSessionId('s1'), confirmRehome: true }).success).toBe(
      true,
    )
  })

  it('keeps the label palette and excludes task color flags', () => {
    expect(LabelColor.options).toEqual([...LABEL_COLOR_SLOTS])
    for (const name of ['create', 'update']) {
      const command = ISSUE_COMMANDS.find((command) => command.name === name)!
      const input = name === 'create' ? { repoPath: '/r', title: 'x' } : { id: '1' }
      expect(command.args.safeParse(input).success).toBe(true)
      expect(command.args.safeParse({ ...input, color: 'violet' }).success).toBe(false)
    }
  })

  it('every CLI command arg schema is strict (unknown flags are rejected, #345)', () => {
    for (const cmd of ISSUE_COMMANDS) {
      const res = cmd.args.safeParse({
        __definitely_not_a_flag__: 1,
        // minimally-plausible required fields so ONLY the unknown key can fail
        id: '1',
        repoPath: '/r',
        title: 't',
        body: 'b',
        author: 'x',
        assignee: 'x',
        fromId: '1',
        toId: '2',
        type: 'blocked-by',
        parent: 'p',
        text: 't',
        query: 'q',
      })
      expect(res.success, `${cmd.name} accepted an unknown key`).toBe(false)
      if (!res.success) {
        expect(
          res.error.issues.some((i) => i.code === 'unrecognized_keys'),
          `${cmd.name} failed for a different reason than the unknown key`,
        ).toBe(true)
      }
    }
  })
})
