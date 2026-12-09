import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asAccountId,
  asMachineId,
  asSessionId,
  asShipAttemptId,
  asShipOrderId,
  asUserId,
  DEFAULT_SHIPWRIGHT_BUDGET,
  ShipwrightEvidenceRef,
  ShipwrightPatchContract,
  shipRepairRef,
} from '@podium/model'
import {
  type ShippingJobRequestMessage,
  shippingJobRequestFingerprint,
} from '@podium/protocol/daemon'
import { normalizeSettings } from '@podium/runtime'
import { describe, expect, it } from 'vitest'
import { ShippingExecutionPlane } from '../../../../daemon/src/shipping/executor'
import { openTestStore } from '../../test-support/open-test-store'
import type { ShippingWriter } from './service'
import {
  ShippingEvidenceRegistry,
  type ShipwrightContextInput,
  type ShipwrightEvidenceMaterializer,
  ShipwrightService,
  shipwrightApplyPatchThroughRelay,
  validateShipwrightPatch,
} from './shipwright'

describe('bounded shipwright patch contract', () => {
  it('accepts an exact text patch and marks test changes for Inspector review', () => {
    const contract = ShipwrightPatchContract.parse({
      kind: 'patch',
      summary: 'keep the assertion aligned with the implementation',
      behaviorImpact: 'none',
      touchedPaths: ['src/value.test.ts'],
      patch:
        'diff --git a/src/value.test.ts b/src/value.test.ts\n' +
        '--- a/src/value.test.ts\n+++ b/src/value.test.ts\n@@ -1 +1 @@\n-expect(1)\n+expect(2)\n',
    })
    expect(validateShipwrightPatch(contract)).toEqual({
      ok: true,
      paths: ['src/value.test.ts'],
      risky: true,
    })
  })

  it('rejects undeclared, binary, policy, traversal, and oversized changes', () => {
    const base = {
      kind: 'patch' as const,
      summary: 'repair',
      behaviorImpact: 'none' as const,
      concerns: [],
    }
    expect(
      validateShipwrightPatch({
        ...base,
        touchedPaths: ['src/b.ts'],
        patch: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n',
      }).ok,
    ).toBe(false)
    expect(
      validateShipwrightPatch({
        ...base,
        touchedPaths: ['asset.png'],
        patch: 'diff --git a/asset.png b/asset.png\nGIT binary patch\n',
      }).ok,
    ).toBe(false)
    expect(
      validateShipwrightPatch({
        ...base,
        touchedPaths: ['AGENTS.md'],
        patch: 'diff --git a/AGENTS.md b/AGENTS.md\n--- a/AGENTS.md\n+++ b/AGENTS.md\n',
      }).ok,
    ).toBe(false)
    expect(
      validateShipwrightPatch({
        ...base,
        touchedPaths: ['../secret'],
        patch: 'diff --git a/../secret b/../secret\n--- a/../secret\n+++ b/../secret\n',
      }).ok,
    ).toBe(false)
    expect(
      validateShipwrightPatch(
        {
          ...base,
          touchedPaths: ['src/a.ts'],
          patch: `diff --git a/src/a.ts b/src/a.ts\n${'x'.repeat(2_000)}`,
        },
        { ...DEFAULT_SHIPWRIGHT_BUDGET, maxPatchBytes: 1_024 },
      ).ok,
    ).toBe(false)
  })

  it('mints only attempt and generation scoped refs', () => {
    expect(shipRepairRef('order:one', 'attempt:one/two', 7, 'c'.repeat(64))).toBe(
      `refs/podium/ship-repair/order-one/attempt-one-two/7/${'c'.repeat(64)}`,
    )
  })

  it('accepts only opaque durable evidence references', () => {
    expect(ShipwrightEvidenceRef.safeParse('artifact://validation/gate-log').success).toBe(true)
    expect(ShipwrightEvidenceRef.safeParse('/tmp/gate.log').success).toBe(false)
    expect(ShipwrightEvidenceRef.safeParse('the gate failed here').success).toBe(false)
    expect(ShipwrightEvidenceRef.safeParse('log:api-key-secret').success).toBe(false)
    expect(ShipwrightEvidenceRef.safeParse('artifact://validation/../secret').success).toBe(false)
  })

  it('persists immutable custody-bound bytes across a fresh server store and caps reads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-shipwright-evidence-'))
    const dbPath = join(root, 'podium.db')
    const firstStore = await openTestStore(dbPath)
    const registry = new ShippingEvidenceRegistry(
      firstStore.shipping,
      () => '2026-08-14T05:10:00.000Z',
    )
    const input = {
      order: { id: 'order:evidence' },
      attempt: {
        id: 'attempt:evidence',
        leaseGeneration: 3,
        machineId: asMachineId('machine:evidence'),
      },
      custody: {
        attemptId: 'attempt:evidence',
        generation: 3,
        machineId: asMachineId('machine:evidence'),
      },
      authority: {
        jobId: 'job:evidence',
        requestDigest: 'a'.repeat(64),
        operation: 'validate',
      },
    }
    const ref = await registry.materialize({
      ...input,
      sourceRef: `artifact://shipping/${'b'.repeat(64)}`,
      content: 'bounded evidence',
    } as never)
    expect(
      await registry.materialize({
        ...input,
        sourceRef: `artifact://shipping/${'b'.repeat(64)}`,
        content: 'bounded evidence',
      } as never),
    ).toBe(ref)
    await firstStore.close()

    const restartedStore = await openTestStore(dbPath)
    const restarted = new ShippingEvidenceRegistry(restartedStore.shipping)
    expect(
      await restarted.resolve({
        ...input,
        sourceRef: `artifact://shipping/${'b'.repeat(64)}`,
      } as never),
    ).toBe(ref)
    expect(
      await restarted.read({ ...input, failure: { artifactRefs: [ref] } } as never, ref, 7),
    ).toBe('bounded')
    await expect(
      restarted.read(
        {
          ...input,
          custody: { ...input.custody, generation: 4 },
          failure: { artifactRefs: [ref] },
        } as never,
        ref,
        100,
      ),
    ).rejects.toThrow(/custody mismatch/)
    await expect(
      restarted.materialize({
        ...input,
        sourceRef: `artifact://shipping/${'b'.repeat(64)}`,
        content: 'changed evidence',
      } as never),
    ).rejects.toThrow(/immutable collision/)
    await restartedStore.close()
    rmSync(root, { recursive: true, force: true })
  })
})

describe('durable shipwright model results', () => {
  const owner = asUserId('user:shipwright')
  const machineId = asMachineId('machine:shipwright')
  const order = {
    id: 'order:shipwright',
    requestedBy: { actor: { kind: 'user', id: owner }, onBehalfOf: owner },
  }
  const attempt = { id: 'attempt:shipwright', machineId, leaseGeneration: 4 }
  const issue = {
    id: 'issue:shipwright',
    repoPath: '/repo',
    title: 'Repair a gate',
    description: 'Keep behavior stable.',
  }
  const failure = {
    operation: 'validate' as const,
    classification: 'validation-failed',
    summary: 'named gate failed',
    artifactRefs: ['/executor/journal/gate.log'],
    repairBaseSha: 'frozen-repair-base',
  }
  const validationProfile = {
    id: 'frozen-gate',
    argv: ['bun', 'run', 'frozen-gate'],
    cwd: 'integration-root' as const,
    timeoutMs: 30_000,
    resourceLocks: ['frozen-lock'],
  }
  const authority = { validationProfile } as never

  function fixture(
    output: string | string[],
    budget?: typeof DEFAULT_SHIPWRIGHT_BUDGET,
    materialize?: ShipwrightEvidenceMaterializer['materialize'],
    readContext?: (input: ShipwrightContextInput) => Promise<{
      output: string
      relevantDiff: string
    }>,
    nativeAccountId: ConstructorParameters<typeof ShipwrightService>[0]['nativeAccountId'] = () =>
      asAccountId('native:claude-code:fingerprint-1'),
    applyPatch: ConstructorParameters<typeof ShipwrightService>[0]['applyPatch'] = async () => ({
      ok: true,
      candidateHeadSha: 'candidate-sha',
      evidenceRefs: ['/executor/journal/applied.patch'],
    }),
  ) {
    const sessions = new Map<string, Record<string, unknown>>()
    const creates: Record<string, unknown>[] = []
    const turns: Record<string, unknown>[] = []
    const acknowledgements: {
      sessionId: string
      turnId: string
      requestDigest: string
      accountId: string
    }[] = []
    let quotaReads = 0
    let validationProfileReads = 0
    let outputIndex = 0
    // The writer `consider` is handed; every rung's session commits through it (POD-6606).
    const writer = {} as ShippingWriter
    const writers: unknown[] = []
    const service = new ShipwrightService({
      headless: {
        headlessSession: (sessionId) => sessions.get(sessionId) as never,
        createHeadlessSession: async (writer, input) => {
          creates.push(input)
          writers.push(writer)
          if (!sessions.has(input.sessionId as string)) {
            sessions.set(input.sessionId as string, {
              ...input,
              sessionId: input.sessionId,
              headless: true,
            })
          }
          return { sessionId: input.sessionId ?? asSessionId('unexpected') }
        },
        headlessTurn: async (input) => {
          turns.push(input)
          const selected = Array.isArray(output)
            ? output[Math.min(outputIndex++, output.length - 1)]
            : output
          return {
            ok: true,
            output: selected,
            requestDigest: 'd'.repeat(64),
            accountId: asAccountId('native:claude-code:fingerprint-1'),
          }
        },
        headlessTurnAck: async (sessionId, turnId, requestDigest, accountId) => {
          acknowledgements.push({ sessionId, turnId, requestDigest, accountId })
        },
      },
      settingsFor: () =>
        normalizeSettings({
          roles: {
            shipwright: {
              accountId: 'native:claude-code',
              harness: 'claude-code',
              model: 'repair-model',
              effort: 'high',
            },
          },
        }),
      modelCatalog: () => ({
        machineId,
        fetchedAt: 1,
        byAgent: {
          'claude-code': [{ value: 'repair-model', label: 'Repair model', efforts: ['high'] }],
        },
      }),
      quota: async () => {
        quotaReads += 1
        return []
      },
      nativeAccountId,
      validationProfile: () => {
        validationProfileReads += 1
        return { id: 'drifted-live-gate' } as never
      },
      evidence: {
        materialize:
          materialize ??
          (async ({ source }) =>
            ShipwrightEvidenceRef.array().parse(
              source === 'failure'
                ? ['artifact://validation/gate-log']
                : ['artifact://repair/applied-patch'],
            )),
      },
      context:
        readContext ?? (async () => ({ output: 'failure output', relevantDiff: 'diff context' })),
      applyPatch,
      ...(budget ? { budget } : {}),
    })
    return {
      service,
      writer,
      writers,
      consider: (input: Parameters<ShipwrightService['consider']>[0]) =>
        service.consider(input, writer),
      creates,
      turns,
      acknowledgements,
      get quotaReads() {
        return quotaReads
      },
      get validationProfileReads() {
        return validationProfileReads
      },
    }
  }

  it('fails closed when the materializer returns a raw executor path', async () => {
    const h = fixture('{}', undefined, async () => ['/executor/journal/gate.log'] as never)
    const result = await h.consider({
      order,
      attempt,
      issue,
      failure,
      custody: { attemptId: attempt.id, generation: 4, machineId },
      contextDigest: 'c'.repeat(64),
      authority,
    } as never)

    expect(result).toMatchObject({
      kind: 'needs-decision',
      reasonCode: 'policy-refused',
      evidenceRefs: [],
      actions: ['retry', 'return-to-issue'],
    })
    expect(h.turns).toHaveLength(0)
  })

  it('does not advertise open repair when no personal model owner can dispatch', async () => {
    const h = fixture('{}')
    const result = await h.consider({
      order: {
        ...order,
        requestedBy: { actor: order.requestedBy.actor, onBehalfOf: undefined },
      },
      attempt,
      issue,
      failure,
      custody: { attemptId: attempt.id, generation: 4, machineId },
      contextDigest: 'c'.repeat(64),
      authority,
    } as never)

    expect(result).toMatchObject({
      kind: 'needs-decision',
      reasonCode: 'policy-refused',
      actions: ['return-to-issue'],
    })
    expect(h.turns).toHaveLength(0)
  })

  it('does not advertise open repair when no model account is available before dispatch', async () => {
    const h = fixture('{}', undefined, undefined, undefined, () => null)
    const result = await h.consider({
      order,
      attempt,
      issue,
      failure,
      custody: { attemptId: attempt.id, generation: 4, machineId },
      contextDigest: 'c'.repeat(64),
      authority,
    } as never)

    expect(result).toMatchObject({
      kind: 'needs-decision',
      actions: ['retry', 'return-to-issue'],
    })
    expect(h.turns).toHaveLength(0)
  })

  it('refuses a cross-context artifact lookup without exposing the raw executor path', async () => {
    const seen: ShipwrightContextInput[] = []
    const h = fixture('{}', undefined, undefined, async (input) => {
      seen.push(input)
      throw new Error('artifact custody belongs to another attempt')
    })
    const result = await h.consider({
      order,
      attempt,
      issue,
      failure,
      custody: { attemptId: attempt.id, generation: 4, machineId },
      contextDigest: 'c'.repeat(64),
      authority,
    } as never)

    expect(seen).toEqual([
      expect.objectContaining({
        order,
        attempt,
        custody: { attemptId: attempt.id, generation: 4, machineId },
        authority,
        failure: expect.objectContaining({
          artifactRefs: ['artifact://validation/gate-log'],
        }),
      }),
    ])
    expect(JSON.stringify(seen)).not.toContain('/executor/journal/gate.log')
    expect(result).toMatchObject({
      kind: 'needs-decision',
      reasonCode: 'policy-refused',
      evidenceRefs: ['artifact://validation/gate-log'],
    })
    expect(h.turns).toHaveLength(0)
  })

  it('replays the attempt-scoped result under its frozen validation policy', async () => {
    const h = fixture(
      JSON.stringify({
        kind: 'patch',
        summary: 'repair the assertion',
        behaviorImpact: 'none',
        touchedPaths: ['src/value.ts'],
        patch:
          'diff --git a/src/value.ts b/src/value.ts\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+new\n',
        concerns: [],
      }),
    )
    const input = {
      order,
      attempt,
      issue,
      failure,
      custody: { attemptId: attempt.id, generation: 4, machineId },
      contextDigest: 'c'.repeat(64),
      authority,
    } as never

    const first = await h.consider(input)
    const replay = await h.consider(input)
    expect(first).toEqual(replay)
    // Every rung's headless session commits through the writer the repair was
    // handed: the hold's command or the lanes' own (POD-6606).
    expect(h.writers.length).toBeGreaterThan(0)
    expect(h.writers.every((w) => w === h.writer)).toBe(true)
    expect(first).toMatchObject({
      kind: 'patched',
      repairRef: `refs/podium/ship-repair/order-shipwright/attempt-shipwright/4/${'c'.repeat(64)}`,
      candidateHeadSha: 'candidate-sha',
      resultToken: expect.stringMatching(/^shipwright-result:/),
    })
    expect(h.creates[0]).toMatchObject({
      sessionId: 'shipwright:attempt:shipwright:4:mechanic:0',
      ownerUserId: owner,
      createdBy: order.requestedBy,
      issueId: issue.id,
      accountId: 'native:claude-code:fingerprint-1',
      requireNoTools: true,
    })
    expect(h.turns[0]).toMatchObject({ toolPolicy: 'none' })
    expect(h.turns[0]).toMatchObject({
      prompt: expect.stringContaining('Validation profile: frozen-gate'),
    })
    expect(JSON.stringify(h.turns[0])).not.toContain('drifted-live-gate')
    expect(h.validationProfileReads).toBe(0)
    expect(h.quotaReads).toBe(1)
    expect(h.acknowledgements).toEqual([])
    if (first.kind !== 'patched') throw new Error('expected a patch result')
    await h.service.acknowledge({
      resultToken: first.resultToken,
      orderId: order.id,
      attemptId: attempt.id,
      generation: 4,
      contextDigest: 'c'.repeat(64),
      candidate: {
        repairRef: `refs/podium/ship-repair/order-shipwright/attempt-shipwright/4/${'c'.repeat(64)}`,
        candidateHeadSha: 'candidate-sha',
      },
    } as never)
    expect(h.acknowledgements).toEqual([
      {
        sessionId: 'shipwright:attempt:shipwright:4:mechanic:0',
        turnId: 'shipwright:attempt:shipwright:4:mechanic:0',
        requestDigest: 'd'.repeat(64),
        accountId: 'native:claude-code:fingerprint-1',
      },
    ])
  })

  it('repairs through the production relay adapter after daemon journal loss', async () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-shipwright-restart-'))
    const repo = join(root, 'repo')
    const runtime = join(root, 'runtime')
    const git = (...argv: string[]): string =>
      execFileSync('git', ['-C', repo, ...argv], { encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '--initial-branch=main', repo])
    git('config', 'user.email', 'shipping@test.invalid')
    git('config', 'user.name', 'Shipping Test')
    writeFileSync(join(repo, 'value.txt'), 'base\n')
    git('add', 'value.txt')
    git('commit', '-m', 'base')
    const base = git('rev-parse', 'HEAD')
    git('switch', '-c', 'issue/conflict')
    writeFileSync(join(repo, 'value.txt'), 'source\n')
    git('commit', '-am', 'source')
    const source = git('rev-parse', 'HEAD')
    git('switch', 'main')
    writeFileSync(join(repo, 'value.txt'), 'target\n')
    git('commit', '-am', 'target')
    const target = git('rev-parse', 'HEAD')
    const unsigned = {
      type: 'shippingJobRequest' as const,
      requestId: 'request-shipwright-restart',
      action: 'start' as const,
      jobId: 'attempt:shipwright:prepare-merge-group',
      orderId: asShipOrderId(order.id),
      attemptId: asShipAttemptId(attempt.id),
      generation: attempt.leaseGeneration,
      operation: 'prepare-merge-group' as const,
      shippingProtocolVersion: 1 as const,
      repoPath: repo,
      repoId: 'repo-shipping' as ShippingJobRequestMessage['repoId'],
      sourceBranch: 'issue/conflict',
      targetBranch: 'main',
      approvedBaseSha: base,
      approvedHeadSha: source,
      expectedTargetSha: target,
      destination: 'local:main',
      policyId: 'frozen-policy',
      validationProfile,
    }
    const { type: _type, requestId: _requestId, action: _action, ...facts } = unsigned
    const request: ShippingJobRequestMessage = {
      ...unsigned,
      requestDigest: createHash('sha256')
        .update(shippingJobRequestFingerprint(facts))
        .digest('hex'),
    }
    const plane = new ShippingExecutionPlane(runtime, machineId)
    expect(await plane.handle(request)).toMatchObject({
      state: 'held',
      classification: 'merge-conflict',
    })
    rmSync(runtime, { recursive: true, force: true })
    const recoveredPlane = new ShippingExecutionPlane(runtime, machineId)
    const h = fixture(
      JSON.stringify({
        kind: 'patch',
        summary: 'restore the merge base before composing the approved head',
        behaviorImpact: 'none',
        touchedPaths: ['value.txt'],
        patch:
          'diff --git a/value.txt b/value.txt\n' +
          '--- a/value.txt\n+++ b/value.txt\n@@ -1 +1 @@\n-target\n+base\n',
        concerns: [],
      }),
      undefined,
      undefined,
      undefined,
      undefined,
      shipwrightApplyPatchThroughRelay({
        shippingRepairApply: async (input, requestedMachineId) => {
          expect(requestedMachineId).toBe(machineId)
          return recoveredPlane.applyPatch(input)
        },
      }),
    )
    const result = await h.consider({
      order,
      attempt,
      issue: { ...issue, repoPath: repo },
      failure: {
        ...failure,
        operation: 'prepare-merge-group',
        classification: 'merge-conflict',
        summary: 'the frozen approved head conflicts with the frozen target',
        repairBaseSha: target,
      },
      custody: { attemptId: attempt.id, generation: 4, machineId },
      contextDigest: 'e'.repeat(64),
      authority: request,
    } as never)

    expect(result).toMatchObject({ kind: 'patched', candidateHeadSha: expect.any(String) })
    if (result.kind !== 'patched') throw new Error('expected a repaired candidate')
    expect(git('merge-base', '--is-ancestor', target, result.candidateHeadSha)).toBe('')
    expect(git('merge-base', '--is-ancestor', source, result.candidateHeadSha)).toBe('')
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps free-form model concerns out of typed hold evidence', async () => {
    const h = fixture(
      JSON.stringify({
        kind: 'patch',
        summary: 'two behaviors are possible',
        behaviorImpact: 'ambiguous',
        touchedPaths: ['src/value.ts'],
        patch:
          'diff --git a/src/value.ts b/src/value.ts\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+new\n',
        concerns: ['model-authored concern must not become an evidence ref'],
      }),
    )
    const result = await h.consider({
      order,
      attempt,
      issue,
      failure,
      custody: { attemptId: attempt.id, generation: 4, machineId },
      contextDigest: 'c'.repeat(64),
      authority,
    } as never)
    expect(result).toMatchObject({
      kind: 'needs-decision',
      headline: 'Needs your decision',
      evidenceRefs: ['artifact://validation/gate-log'],
    })
  })

  it('uses the full bounded Inspector allowance before applying a risky repair', async () => {
    const patch = JSON.stringify({
      kind: 'patch',
      summary: 'repair the assertion',
      behaviorImpact: 'none',
      touchedPaths: ['src/value.test.ts'],
      patch:
        'diff --git a/src/value.test.ts b/src/value.test.ts\n--- a/src/value.test.ts\n+++ b/src/value.test.ts\n@@ -1 +1 @@\n-old\n+new\n',
      concerns: [],
    })
    const h = fixture(
      [
        patch,
        '{"kind":"inspection","verdict":"safe"}',
        JSON.stringify({
          kind: 'inspection',
          verdict: 'safe',
          summary: 'bounded test-only repair',
          concerns: [],
        }),
      ],
      {
        ...DEFAULT_SHIPWRIGHT_BUDGET,
        maxTurns: 3,
        maxMechanicTurns: 1,
        maxSolverTurns: 0,
        maxInspectorTurns: 2,
      },
    )
    const result = await h.consider({
      order,
      attempt,
      issue,
      failure,
      custody: { attemptId: attempt.id, generation: 4, machineId },
      contextDigest: 'c'.repeat(64),
      authority,
    } as never)
    expect(result.kind).toBe('patched')
    expect(h.turns.map((turn) => turn.turnId)).toEqual([
      'shipwright:attempt:shipwright:4:mechanic:0',
      'shipwright:attempt:shipwright:4:inspector:1',
      'shipwright:attempt:shipwright:4:inspector:2',
    ])
  })

  it('holds a risky repair when the Inspector budget is zero', async () => {
    const h = fixture(
      JSON.stringify({
        kind: 'patch',
        summary: 'repair the assertion',
        behaviorImpact: 'none',
        touchedPaths: ['src/value.test.ts'],
        patch:
          'diff --git a/src/value.test.ts b/src/value.test.ts\n--- a/src/value.test.ts\n+++ b/src/value.test.ts\n@@ -1 +1 @@\n-old\n+new\n',
        concerns: [],
      }),
      {
        ...DEFAULT_SHIPWRIGHT_BUDGET,
        maxTurns: 1,
        maxMechanicTurns: 1,
        maxSolverTurns: 0,
        maxInspectorTurns: 0,
      },
    )
    const result = await h.consider({
      order,
      attempt,
      issue,
      failure,
      custody: { attemptId: attempt.id, generation: 4, machineId },
      contextDigest: 'c'.repeat(64),
      authority,
    } as never)
    expect(result).toMatchObject({
      kind: 'needs-decision',
      reasonCode: 'policy-refused',
      headline: 'Needs your decision',
    })
  })
})
