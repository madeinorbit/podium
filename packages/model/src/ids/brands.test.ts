import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { AutomationRunWire, AutomationWire } from '../entities/automation'
import { ConversationSummaryWire } from '../entities/conversation'
import { HandoffManifest } from '../entities/handoff'
import { IssueDepWire } from '../entities/issue'
import { AgentMemoryWire, GitRepositoryWire, MachineWire } from '../entities/machine'
import { SessionMeta, SessionOrigin } from '../entities/session'
import {
  agentIdentityFromSessionId,
  asSessionId,
  asUserId,
  asWorkspaceId,
  InviteId,
  MachineId,
  MachineIdField,
  MemberId,
  MemberIdField,
  MessageId,
  memberIdFromUserId,
  newInviteId,
  newMemberId,
  SessionId,
  SessionIdField,
  sessionIdFromAgentIdentity,
  UserId,
  userIdFromMemberId,
  WorkspaceId,
} from './brands'

/**
 * WHY THIS FILE EXISTS: branding is a compile-time construct, and the two things
 * that could quietly make it a RUNTIME change are pinned here — the validator
 * tightening under a field, and the MachineId sentinel carve-out being
 * "cleaned up" by a later sweep.
 */

describe('the field schema does not tighten what parses', () => {
  it('accepts the empty string, and the validating boundary schema does not', () => {
    // The counterfactual that makes this test mean something: the SAME id, under
    // the schema POD-361 could have used instead, is REJECTED. Without this half,
    // "the field accepts ''" is just a restatement of z.string().
    expect(SessionIdField.safeParse('').success).toBe(true)
    expect(SessionId.safeParse('').success).toBe(false)
  })

  it('parses a value through unchanged — the brand adds no transformation', () => {
    expect(SessionIdField.parse('s1')).toBe('s1')
    expect(MachineIdField.parse('m1')).toBe('m1')
  })
})

/**
 * POD-1164: for a Podium agent session the actor brand and the work brand share
 * one minted string. These helpers are the ONLY legal conversion; inventing a
 * second id (or substituting a harness-native agent_id) is the defect they
 * exist to make unrepresentable at call sites.
 */
describe('agent identity shares the session mint (POD-1164)', () => {
  it('round-trips the same string both ways', () => {
    const session = asSessionId('sess-minted-by-server')
    const actor = agentIdentityFromSessionId(session)
    expect(actor).toBe('sess-minted-by-server')
    expect(sessionIdFromAgentIdentity(actor)).toBe(session)
    expect(sessionIdFromAgentIdentity(actor)).toBe('sess-minted-by-server')
  })

  it('does not invent a second id — the conversion is pure reclassification', () => {
    // Mutating either helper to prefix/suffix/hash would break the live path:
    // capabilityForSession stamps actorSessionId with the map key, and consumers
    // walk sessions / stamp started_by_session / build `session:` keys from it.
    const session = asSessionId('abc')
    const actor = agentIdentityFromSessionId(session)
    expect(String(actor)).toBe(String(session))
    expect(String(sessionIdFromAgentIdentity(actor))).toBe(String(session))
  })
})

// Every schema POD-361 touched, with each of its id fields set to '' — the value
// a bare `z.string()` accepted before the flip. A `.min(1)` brand reaching any of
// these fields turns a payload that parses today into a parse failure, which is a
// behaviour change in type-change clothing.
const EMPTY_ID_PAYLOADS: Array<
  [string, { safeParse: (v: unknown) => { success: boolean } }, unknown]
> = [
  [
    'SessionMeta',
    SessionMeta,
    {
      sessionId: '',
      agentKind: 'claude-code',
      title: 't',
      cwd: '/w',
      status: 'live',
      createdAt: 'now',
      finalActivityAt: 'now',
      origin: { kind: 'spawn' },
      archived: false,
      accountId: '',
      machineId: '',
      issueId: '',
      refIssueId: '',
      conversationPodiumId: '',
      spawnedBy: '',
    },
  ],
  // The live producer this whole split exists for: server sessions/service.ts
  // builds `{ kind: 'resume', conversationId: r.conversationId ?? '' }`.
  ['SessionOrigin (resume)', SessionOrigin, { kind: 'resume', conversationId: '' }],
  [
    'AutomationWire',
    AutomationWire,
    {
      id: '',
      name: 'n',
      enabled: true,
      repoPath: null,
      scheduleKind: 'cron',
      cron: null,
      runAt: null,
      targetSessionId: '',
      agentKind: 'codex',
      model: 'auto',
      effort: 'auto',
      prompt: 'p',
      sessionMode: 'fresh',
      nextRunAt: null,
      lastRunAt: null,
      createdAt: 'now',
    },
  ],
  [
    'AutomationRunWire',
    AutomationRunWire,
    { id: '', automationId: '', firedAt: 'now', sessionId: '', outcome: 'spawned', detail: null },
  ],
  [
    'ConversationSummaryWire',
    ConversationSummaryWire,
    { id: '', podiumId: '', parentConversationId: '', agentKind: 'codex', providerId: '' },
  ],
  ['IssueDepWire', IssueDepWire, { id: '', type: 'blocks' }],
  ['AgentMemoryWire', AgentMemoryWire, { sessionId: '', bytes: 0, processCount: 0 }],
  [
    'MachineWire',
    MachineWire,
    { id: '', name: 'n', hostname: 'h', online: true, lastSeenAt: 'now' },
  ],
  [
    'GitRepositoryWire',
    GitRepositoryWire,
    { path: '/p', kind: 'repository', machineId: '', repoId: '' },
  ],
  // POD-1153: BOTH format arms, and the v2 one is the reason this entry matters
  // now — its `owner` and `exported.by.onBehalfOf` are `UserIdField`, so a brand
  // that started rejecting the empty string would break bundle READING, in the
  // one representation whose inputs are files already on disk.
  [
    'HandoffManifest (format 2)',
    HandoffManifest,
    {
      format: 2,
      sessionId: '',
      agentKind: 'claude-code',
      resume: { kind: '', value: '' },
      transcriptFilename: 'f.jsonl',
      repoId: '',
      branch: 'b',
      headSha: 'a'.repeat(40),
      snapshotSha: null,
      snapshotFlattened: true,
      worktreeName: 'w',
      bundleBase: [],
      issueId: '',
      sourceMachineId: '',
      exported: { at: 'now', by: { actor: { kind: 'agent', id: '' }, onBehalfOf: '' } },
      owner: '',
      visibility: 'personal',
    },
  ],
  [
    'HandoffManifest (format 1)',
    HandoffManifest,
    {
      format: 1,
      sessionId: '',
      agentKind: 'claude-code',
      resume: { kind: '', value: '' },
      transcriptFilename: 'f.jsonl',
      repoId: '',
      branch: 'b',
      headSha: 'a'.repeat(40),
      snapshotSha: null,
      snapshotFlattened: true,
      worktreeName: 'w',
      bundleBase: [],
      issueId: '',
      sourceMachineId: '',
      exportedAt: 'now',
    },
  ],
]

describe.each(
  EMPTY_ID_PAYLOADS,
)('%s still parses with every id empty', (_name, schema, payload) => {
  it('parses', () => {
    expect(schema.safeParse(payload)).toMatchObject({ success: true })
  })
})

/**
 * THE MachineId REFUSAL — ADR 1 Amendment 2 D16.2, discharged by POD-318.
 *
 * D16.2 rule 2 blocked this brand at every field "until `local` / `__local__` are
 * retired", because `MachineId` validates LENGTH, not shape: branding a sentinel
 * laundered it instead of flagging it. The sentinels are gone — every machine now
 * carries a UUID minted by the machine itself — so the block is lifted, and these
 * tests pin the OPPOSITE of what they pinned before: the boundary schema refuses
 * both literals, and every machine-id field in `entities/` is bound to the brand.
 *
 * The field scan is still a SOURCE scan rather than a type assertion, for the same
 * reason it always was: `MachineIdField` is a brand with no added validation, so at
 * runtime it is indistinguishable from the bare `z.string()` it replaced. Only the
 * source says which one a field chose.
 */
describe('MachineId refuses the retired sentinels', () => {
  it('rejects both literals at the validating boundary', () => {
    expect(MachineId.safeParse('local').success).toBe(false)
    expect(MachineId.safeParse('__local__').success).toBe(false)
  })

  it('still accepts a real minted machine id, and still rejects the empty string', () => {
    // A remote daemon mints its own id; UUIDs remain within the boundary's bounds.
    expect(MachineId.parse('550e8400-e29b-41d4-a716-446655440000')).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    )
    expect(MachineId.safeParse('').success).toBe(false)
  })

  it('leaves the FIELD schema permissive, so branding still changes no payload', () => {
    // Entity fields were bare `z.string()` and must keep parsing what they parsed
    // (this file's `EMPTY_ID_PAYLOADS` block is the wider pin). The refusal lives on
    // the boundary schema, which is where a value ARRIVES from outside.
    expect(MachineIdField.safeParse('').success).toBe(true)
  })
})

describe('MachineId boundary bounds', () => {
  it.each(['m', 'AZaz09._-', 'a'.repeat(128)])('accepts a safe bounded id: %j', (id) => {
    expect(MachineId.parse(id)).toBe(id)
  })

  it.each([
    'a'.repeat(129),
    'machine/id',
    'machine id',
    'machine\nid',
    'machine\n',
    'machine:id',
    'mächine',
  ])('rejects an oversized or unsafe id: %j', (id) => {
    expect(MachineId.safeParse(id).success).toBe(false)
  })

  it('keeps existing stored fields readable under their metadata limit', () => {
    const id = 'a'.repeat(4096)
    expect(MachineIdField.parse(id)).toBe(id)
    expect(MachineIdField.safeParse(`${id}a`).success).toBe(false)
  })
})

describe('MachineId is adopted at EVERY entity field (POD-318)', () => {
  const dir = join(import.meta.dirname, '..', 'entities')
  const sources = readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => [f, readFileSync(join(dir, f), 'utf8')] as const)

  it('reads the entity sources it claims to scan', () => {
    // Verify the instrument: a scan of zero files would pass every assertion
    // below. (A NUL byte or a renamed directory is how that happens silently.)
    expect(sources.length).toBeGreaterThanOrEqual(7)
    expect(sources.map(([f]) => f)).toContain('machine.ts')
  })

  /**
   * THE SHARED FIELD GROUPS, scanned so composition cannot launder the brand
   * (POD-1141) — now in the other direction.
   *
   * An entity may write `machineId: IssueWorkspace.shape.machineId` instead of
   * naming a schema directly. The form is accepted ONLY when the referenced group
   * member is itself bound to `MachineIdField`, so moving a field into `fields/`
   * cannot move the branding decision out of this scan's reach.
   */
  const fieldsDir = join(import.meta.dirname, '..', 'fields')
  const fieldSources = readdirSync(fieldsDir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => [f, readFileSync(join(fieldsDir, f), 'utf8')] as const)

  /** `IssueWorkspace.shape.machineId` -> is that member the brand? */
  const composedFromBrand = (rhs: string): boolean => {
    const ref = /^(\w+)\.shape\.(\w+),?$/.exec(rhs.trim())
    if (!ref) return false
    const [, group, key] = ref
    for (const [, src] of fieldSources) {
      const block = new RegExp(`export const ${group} = z\\.object\\(\\{[\\s\\S]*?\\n\\}\\)`).exec(
        src,
      )?.[0]
      if (!block) continue
      const member = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm').exec(block)?.[1]
      return member?.includes('MachineIdField') ?? false
    }
    return false
  }

  it('reads the field-group sources the composition check depends on', () => {
    // Verify the instrument: if `fields/` were empty or renamed, `composedFromBrand`
    // would return false for everything, which reads as "offender" rather than as a
    // silent pass — but the group it must resolve has to actually be there for the
    // ACCEPT path to be exercised at all.
    expect(fieldSources.length).toBeGreaterThanOrEqual(6)
    expect(composedFromBrand('IssueWorkspace.shape.machineId')).toBe(true)
    // ...and it must be able to say NO: a group member that is not the brand.
    expect(composedFromBrand('IssueWorkspace.shape.branch')).toBe(false)
    expect(composedFromBrand('NoSuchGroup.shape.machineId')).toBe(false)
  })

  // Inspect value properties, not parameter/type annotations. This remains a
  // schema declaration ratchet, including extracted field groups. Row
  // mappers carry values rather than schema declarations; TypeScript checks them.
  const machineIdProperties = (src: string) => {
    const source = ts.createSourceFile('entity.ts', src, ts.ScriptTarget.Latest, true)
    const properties: Array<{ rhs: string; line: number; text: string }> = []
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAssignment(node)) {
        const name = node.name
        const key = ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : ''
        if (/^\w*[Mm]achine_?[Ii]d$/.test(key)) {
          properties.push({
            rhs: node.initializer.getText(source),
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            text: node.getText(source),
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return properties
  }

  const unbrandedProperties = (src: string) =>
    machineIdProperties(src).filter(
      ({ rhs }) =>
        /(?:\bz\.|\bMachineId(?:Field)?\b|\.shape\.)/.test(rhs) &&
        !/\bMachineId(?:Field)?\b/.test(rhs) &&
        !composedFromBrand(rhs),
    )

  it('distinguishes helper parameters and type annotations from value fields', () => {
    expect(
      machineIdProperties(`
      function quotaAccountKey(
        machineId: string,
      ) { return machineId }
      const helper = (sourceMachineId: MachineId) => sourceMachineId
      type Input = { machineId: MachineId }
      interface Context { machineId: string }
      // machineId: z.string(),
    `),
    ).toEqual([])
  })

  it('still rejects unbranded fields regardless of layout or spelling', () => {
    const src = `
      const Inline = z.object({ machineId: z.string() })
      const Fields = {
        sourceMachineId:
          z.string().optional(),
        machine_id: z.string().nullable(),
        "targetMachineId": z.string(),
      }
      const Nested = z.object({ nested: z.object({ machineId: z.string() }) })
      const Composed = z.object({ machineId: IssueWorkspace.shape.branch })
    `
    expect(unbrandedProperties(src).map(({ rhs }) => rhs)).toEqual([
      'z.string()',
      'z.string().optional()',
      'z.string().nullable()',
      'z.string()',
      'z.string()',
      'IssueWorkspace.shape.branch',
    ])
  })

  it('accepts direct brands and resolves shared field brands', () => {
    const src = `const Fields = {
      machineId: MachineIdField,
      sourceMachineId: MachineIdField.optional(),
      machine_id: IssueWorkspace.shape.machineId,
      targetMachineId: MachineId.optional(),
    }`
    expect(machineIdProperties(src)).toHaveLength(4)
    expect(unbrandedProperties(src)).toEqual([])
  })

  it('does not mistake mapped record values for schema declarations', () => {
    expect(
      unbrandedProperties(`const row = { machineId: source.machineId ?? null,
      sourceMachineId: asMachineId(source.id) }`),
    ).toEqual([])
  })

  it('has no machine-id-shaped field left unbranded', () => {
    const offenders = sources.flatMap(([file, src]) =>
      unbrandedProperties(src).map(({ line, text }) => `${file}:${line}: ${text}`),
    )
    expect(offenders, 'POD-318 retired the sentinels: machine-id fields carry the brand').toEqual(
      [],
    )
  })

  it('has no machine-id-shaped field anywhere in entities/ that escaped the scan', () => {
    // Exercise the same detector as the refusal, so zero matches cannot pass.
    const seen = sources.flatMap(([, src]) => machineIdProperties(src))
    expect(seen.length).toBeGreaterThanOrEqual(6)
  })

  it("brands MachineWire's own `id`", () => {
    // MachineWire.id is the sharpest site and the one the name-shape detector
    // above cannot see, because the property is called `id`.
    const src = sources.find(([f]) => f === 'machine.ts')?.[1] ?? ''
    const block = /export const MachineWire = z\.object\(\{[\s\S]*?\n\}\)/.exec(src)?.[0]
    expect(block, 'MachineWire not found in entities/machine.ts').toBeTruthy()
    expect(block).toMatch(/\n {2}id: MachineIdField,/)
  })
})

/**
 * The branded-KSUID family (spec §9.1, A1) — the first brands in this file whose
 * SHAPE is ours to know. What is pinned here is the thing a brand alone cannot
 * do: refuse an id that came from the wrong table.
 */
describe('the workspace member and invite brands refuse each other', () => {
  it('refuses a mem_ id where an inv_ id is expected, and the reverse', () => {
    const member = newMemberId()
    const invite = newInviteId()
    expect(MemberId.safeParse(member).success).toBe(true)
    expect(InviteId.safeParse(invite).success).toBe(true)
    expect(InviteId.safeParse(member).success).toBe(false)
    expect(MemberId.safeParse(invite).success).toBe(false)
  })

  it('is the prefix doing the work, not the length', () => {
    // The counterfactual: UserId is the min(1) brand every other id in this file
    // uses, and it accepts BOTH of these happily. Without this half, "InviteId
    // rejects a member id" could be true of any schema that rejected something.
    const member = newMemberId()
    const invite = newInviteId()
    expect(UserId.safeParse(member).success).toBe(true)
    expect(UserId.safeParse(invite).success).toBe(true)
    expect(member).toHaveLength(invite.length)
  })

  it('refuses the empty string at the field position too', () => {
    // The deliberate deviation from this file's two-schema rule: mem_ and inv_
    // name tables that do not exist yet (A2 and A4 add them), so there is no
    // payload that parses today for a validating field schema to break. The
    // counterfactual is the rule it departs from, still holding next door.
    expect(MemberIdField.safeParse('').success).toBe(false)
    expect(SessionIdField.safeParse('').success).toBe(true)
  })

  it('mints ids that sort by creation', () => {
    const day = 86_400_000
    const minted = Array.from({ length: 50 }, (_, i) => newMemberId(1_600_000_000_000 + i * day))
    expect([...minted].sort()).toEqual(minted)
  })
})

/**
 * `UserId` and `MemberId` will name the same rows once A2 gives the OSS `users`
 * table mem_ ids. Until then the column holds pre-migration values, so the two
 * brands are bridged by named conversions rather than by tightening `UserId` —
 * the `agentIdentityFromSessionId` precedent, with one asymmetry.
 */
describe('the UserId bridge', () => {
  it('widens a member id to a user id without changing the string', () => {
    const member = newMemberId()
    expect(userIdFromMemberId(member)).toBe(String(member))
  })

  it('narrows a user id only when it really is a member id', () => {
    const member = newMemberId()
    expect(memberIdFromUserId(asUserId(String(member)))).toBe(String(member))
  })

  it('refuses to launder a pre-migration user id into a member id', () => {
    // The MachineId argument in this file's header, pointed at the solo user: a
    // cast here would hand back something the type system swore was a branded
    // KSUID. A2 migrates the row; it does not re-brand the literal.
    expect(() => memberIdFromUserId(asUserId('user:sole'))).toThrow()
  })
})

describe('MessageId is checked where a sender hands one in (POD-4763)', () => {
  it('accepts msg_ and a UUID, as the app and the CLI mint it', () => {
    expect(MessageId.safeParse('msg_0f8fad5b-d9cb-469f-a165-70867728950e').success).toBe(true)
  })

  it('refuses anything else: no prefix, another prefix, a padded or oversized value', () => {
    for (const bad of [
      '0f8fad5b-d9cb-469f-a165-70867728950e',
      'iss_0f8fad5b-d9cb-469f-a165-70867728950e',
      'msg_0f8fad5b-d9cb-469f-a165-70867728950e ',
      `msg_0f8fad5b-d9cb-469f-a165-70867728950e${'0'.repeat(200)}`,
      'msg_../../etc/passwd',
      '',
    ]) {
      expect(MessageId.safeParse(bad).success).toBe(false)
    }
  })
})

/**
 * The workspace brand (POD-6959 design 2.4): text whose shape belongs to whoever mints it —
 * `'local'` on a self-hosted install, a `ws_` KSUID on hosted — so it checks only non-emptiness,
 * and the minting helper changes nothing about the string.
 */
describe('the workspace brand', () => {
  it('accepts the self-hosted and the hosted forms, and refuses the empty string', () => {
    expect(WorkspaceId.safeParse('local').success).toBe(true)
    expect(WorkspaceId.safeParse('ws_2M3kq9yVt0bU1d5nC8xWfZpL7aE').success).toBe(true)
    expect(WorkspaceId.safeParse('').success).toBe(false)
  })

  it('mints without changing the string', () => {
    expect(asWorkspaceId('local')).toBe('local')
  })
})
