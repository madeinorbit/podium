import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, type UpdateChannel } from '@podium/model'
import type {
  Operation,
  UpdateGrantMessage,
  UpdateStatusMessage,
  UpdateTarget,
} from '@podium/protocol'
import {
  CODE_FOR_UPDATE_FAILURE_TOKEN,
  UPDATE_FAILURE_EXAMPLES,
  UPDATE_FAILURE_TOKENS,
} from '@podium/protocol'
import { MachineUpdateExecutor, updateFingerprint } from '@podium/runtime/machine-update'
import {
  requestMachineUpdate,
  startMachineUpdateControl,
} from '@podium/runtime/machine-update-control'
import { openDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HTTP_IDLE_TIMEOUT_S } from '../../live/gateway/ws-server'
import { runDrizzleMigrations } from '../../migrations'
import { DRIZZLE_MIGRATIONS } from '../../migrations/drizzle-manifest.generated'
import { selfHostedQueriesOver } from '../../test-support/self-hosted-queries'
import { updatesWithTargets } from '../../test-support/updates-service'
import {
  DEFAULT_WAITING_GRACE_MS,
  type OperationClock,
  OperationEngine,
  type OperationTimerHandle,
} from '../operations/engine'
import { OperationKindRegistry } from '../operations/kinds'
import { LIFECYCLE_EXCLUSION_GROUP } from '../operations/lifecycle'
import { OperationStore } from '../operations/store'
import { DevBundleUnavailableError } from './dev-bundle'
import { ARTIFACT_ORIGIN_UNCONFIGURED_REASON } from './dev-publisher-wiring'
import { createInstalledCoordinatorUpdate, SupervisorUpdateFailure } from './installed-restart'
import {
  admissibleDeferredPlaces,
  classifyMachineFailure,
  createUpdateFleetBridge,
  DESKTOP_INSTALL_ASK,
  describeUpdateOperationFailure,
  describeUpdateWaitingExpiry,
  exclusiveUpdateVersion,
  mergedWaveRounds,
  planUpdateOperation,
  RELOAD_SURFACES_ASK,
  reconcileUpdateOperation,
  resetUpdateOperationState,
  STEP_HEARTBEAT_INTERVAL_MS,
  supersededDeferredPlaces,
  UPDATE_BUDGETS,
  UPDATE_ERROR_CODES,
  UPDATE_NOT_INSTALLED_ERROR_CODE,
  UPDATE_OPERATION_KIND,
  UPDATE_STEP_DEADLINES,
  UPDATE_STEP_MACHINES,
  UPDATE_STEP_PREPARE,
  UPDATE_STEP_SERVER,
  UPDATE_STEP_WEB,
  type UpdateErrorCode,
  type UpdateFailure,
  type UpdateOperationContext,
  type UpdatePlanInput,
  updateOperationDetails,
  updateOperationKind,
} from './operation'
import { updateOperationObserver } from './operation-observer'
import { UpdateReconciler } from './reconciler'
import { UpdateRecoveryStore } from './recovery-store'
import type { UpdatesDeps, UpdatesService } from './service'
import { refreshTargetsOnBoot } from './target-refresh'
import { updateStartability } from './trpc'
import { offeredDeliveries, type WaveMachine, type WaveRound } from './wave'

/**
 * THE `update` KIND (POD-2098), proven the way the framework next door is: a
 * FAKE CLOCK and an injected scheduler, so nothing here sleeps. A `setTimeout`
 * before an assertion is a bug in this repo's unit lane, and it is also the
 * exact defect this whole epic is removing from the product.
 */

afterEach(async () => {
  resetUpdateOperationState()
})

// ───────────────────────────── fixtures ──────────────────────────────

const WEB_DIGEST = 'abc1234'
const NEXT_WEB_DIGEST = 'def5678'

function devTarget(over: Partial<UpdateTarget> = {}): UpdateTarget {
  return {
    version: 'dev+abc1234',
    critical: false,
    artifacts: { web: { digest: WEB_DIGEST } },
    ...over,
  } as UpdateTarget
}

/**
 * WHAT THE DEV PUBLISHER PUBLISHES BEFORE A RELEASE HAS BEEN BUILT
 * (`devIdentityTarget`): a web digest and NOTHING to deliver.
 *
 * It used to also carry a `git` alternative — a repo and a sha, which was
 * everything a machine that owned the checkout needed. Git delivery is retired
 * (spec disposition 5), so an identity target is now nothing to EVERY machine,
 * and the only answer to it is to build and publish a real release.
 */
function identityTarget(): UpdateTarget {
  return devTarget({
    artifacts: { web: { digest: WEB_DIGEST } },
  } as Partial<UpdateTarget>)
}

/**
 * A daemon running from SOURCE. It reports no delivery capability at all now:
 * it has no install directory, so a feed artifact is bytes it could verify and
 * then have nowhere to put. Keeping the query capability makes the point that
 * this is about DELIVERY and not about the machine being mute.
 */
const SOURCE_CAPS = ['machine.queries.v1']
const FEED_CAPS = ['update.delivery.feed', 'machine.queries.v1']

/** The same dev target once a release has been built and published for it. */
function packedTarget(): UpdateTarget {
  return devTarget({
    artifacts: {
      web: { digest: WEB_DIGEST },
      headless: { delivery: 'feed', platforms: {} },
    },
  } as Partial<UpdateTarget>)
}

/** A published release carrying bytes for exactly these platforms and no others. */
function releaseFor(platforms: readonly string[]): UpdateTarget {
  return devTarget({
    artifacts: {
      web: { digest: WEB_DIGEST },
      headless: {
        delivery: 'feed',
        platforms: Object.fromEntries(
          platforms.map((platform) => [
            platform,
            { url: `https://x.test/${platform}.tgz`, digest: 'd', signature: 's' },
          ]),
        ),
      },
    },
  } as Partial<UpdateTarget>)
}

function machine(over: Partial<WaveMachine> & { id: string }): WaveMachine {
  return {
    name: over.id,
    version: '0.4.1',
    state: 'current',
    online: true,
    busy: false,
    ...over,
  }
}

const planInput = (over: Partial<UpdatePlanInput> = {}): UpdatePlanInput => ({
  target: devTarget(),
  channel: 'dev',
  fleet: [],
  serverPlacement: { kind: 'fleet', machineId: 'test-server' },
  channelOf: () => 'dev',
  appVersion: '0.4.1',
  servedWebDigest: 'older99',
  canPrepare: true,
  canRebuildWeb: true,
  canRestartServer: true,
  ...over,
})

const stepIds = (plan: { steps: Array<{ id: string }> }): string[] =>
  plan.steps.map((step) => step.id)

// ─────────────────────────── §3.1 the plan ───────────────────────────

describe('planUpdateOperation', () => {
  it('leaves newer machines, server and website out of an older release plan', () => {
    const target = { ...packedTarget(), version: '0.4.1-dev.16+aaaaaaa' }
    const newer = '0.4.1-dev.17+bbbbbbb'
    const plan = planUpdateOperation(
      planInput({
        target,
        appVersion: newer,
        fleet: [
          machine({ id: 'test-server', version: newer }),
          machine({ id: 'newer-offline', version: newer, online: false }),
          machine({ id: 'older', version: '0.4.1-dev.15+ccccccc' }),
        ],
      }),
    )
    expect(stepIds(plan)).toEqual([UPDATE_STEP_MACHINES])
    expect(plan.steps[0]?.places?.map((place) => place.id)).toEqual(['older'])
    expect(plan.deferred).toEqual([])
  })

  it('keeps older fleet updates startable without rebuilding a newer server website', () => {
    const target = { ...packedTarget(), version: '0.4.1-dev.16+aaaaaaa' }
    const input = planInput({
      target,
      appVersion: '0.4.1-dev.17+bbbbbbb',
      sourceDigest: target.artifacts.web?.digest,
      canPrepare: false,
      canRebuildWeb: false,
      fleet: [machine({ id: 'older', version: '0.4.1-dev.15+ccccccc' })],
    })
    expect(updateStartability(input)).toEqual({ startable: true })
    expect(stepIds(planUpdateOperation(input))).toEqual([UPDATE_STEP_MACHINES])
  })

  /**
   * THE STEP LIST IS THE PLAN, and the panel renders "step 2 of 4" straight off
   * it — so a step that was never going to do anything would make that sentence
   * a lie. Every row here is a claim about what is OMITTED as much as included.
   */
  const rows: Array<{ name: string; input: Partial<UpdatePlanInput>; steps: string[] }> = [
    {
      name: 'an external server with no host updates only the fleet despite restart capabilities',
      input: {
        serverPlacement: { kind: 'external' },
        target: packedTarget(),
        fleet: [machine({ id: 'remote' })],
      },
      steps: [UPDATE_STEP_MACHINES],
    },
    {
      name: 'an external server with no machines never updates its own server or website',
      input: { serverPlacement: { kind: 'external' }, target: packedTarget() },
      steps: [],
    },
    {
      name: 'an external server can prepare a fleet delivery without replacing itself',
      input: { serverPlacement: { kind: 'external' }, fleet: [machine({ id: 'remote' })] },
      steps: [UPDATE_STEP_PREPARE, UPDATE_STEP_MACHINES],
    },
    {
      name: 'a self-hosted server absent from the directory still follows its machines',
      input: {
        serverPlacement: { kind: 'fleet', machineId: 'host' },
        target: packedTarget(),
        fleet: [machine({ id: 'remote' })],
        servedWebDigest: WEB_DIGEST,
      },
      steps: [UPDATE_STEP_MACHINES, UPDATE_STEP_SERVER],
    },

    {
      name: 'a dev identity behind everywhere plans all four steps, in dependency order',
      input: { fleet: [machine({ id: 'vmi' })] },
      steps: [UPDATE_STEP_PREPARE, UPDATE_STEP_MACHINES, UPDATE_STEP_SERVER, UPDATE_STEP_WEB],
    },
    {
      name: 'an already-packed target needs no preparation',
      input: { target: packedTarget(), fleet: [machine({ id: 'vmi' })] },
      steps: [UPDATE_STEP_MACHINES, UPDATE_STEP_SERVER, UPDATE_STEP_WEB],
    },
    {
      name: 'a parent-backed host participates once in the fleet instead of a server step',
      input: {
        target: packedTarget(),
        serverPlacement: { kind: 'fleet', machineId: 'host' },
        fleet: [machine({ id: 'host', installKind: 'installed', online: true })],
      },
      steps: [UPDATE_STEP_MACHINES],
    },
    {
      name: 'a server already on the target keeps its machines and its website',
      input: { appVersion: 'dev+abc1234', fleet: [machine({ id: 'vmi' })] },
      steps: [UPDATE_STEP_PREPARE, UPDATE_STEP_MACHINES, UPDATE_STEP_WEB],
    },
    {
      name: 'a source coordinator behind the target plans no packaged self-update',
      input: {
        target: {
          ...packedTarget(),
          version: `0.1.1-dev.1+${NEXT_WEB_DIGEST}`,
          artifacts: {
            ...packedTarget().artifacts,
            web: { digest: NEXT_WEB_DIGEST },
          },
        },
        appVersion: 'dev+abc1234',
        sourceDigest: WEB_DIGEST,
        serverInstallKind: 'source',
        // Keep the website current so only packaged coordinator eligibility can
        // decide whether the plan contains a server step.
        servedWebDigest: NEXT_WEB_DIGEST,
      },
      steps: [],
    },
    {
      /**
       * POD-2907: SERVING NEW ASSETS IS NOT A RESTART, and this row is what
       * makes that claim checkable rather than a reading of the runner. A
       * source coordinator whose website is stale gets a `web` step — a
       * rebuild — and NO `server` step, so nothing on this path can reach
       * `requestCoordinatorRestart`. If serving assets ever did require a
       * restart, this row would gain `UPDATE_STEP_SERVER` and the confirmation
       * UI would owe the user that sentence.
       */
      name: 'a source coordinator with a stale website rebuilds it without restarting',
      input: {
        target: {
          ...packedTarget(),
          version: `0.1.1-dev.1+${NEXT_WEB_DIGEST}`,
          artifacts: {
            ...packedTarget().artifacts,
            web: { digest: NEXT_WEB_DIGEST },
          },
        },
        // ON the target version — so nothing about the SERVER is behind, and
        // the only thing that is, is the website on disk.
        appVersion: `0.1.1-dev.1+${NEXT_WEB_DIGEST}`,
        sourceDigest: NEXT_WEB_DIGEST,
        serverInstallKind: 'source',
        servedWebDigest: WEB_DIGEST,
      },
      steps: [UPDATE_STEP_WEB],
    },
    {
      name: 'a website already at the target digest is not rebuilt',
      input: { servedWebDigest: WEB_DIGEST, fleet: [machine({ id: 'vmi' })] },
      steps: [UPDATE_STEP_PREPARE, UPDATE_STEP_MACHINES, UPDATE_STEP_SERVER],
    },
    /**
     * The three rows below have no machine to update — one is already there,
     * one belongs to another channel, one does not exist. No pack is planned in
     * any of them and that is the POD-2195 rule seen from its quiet side: a
     * tarball is packed FOR someone, so with nobody in scope there is nobody to
     * pack for.
     */
    {
      name: 'a machine already at the target is not a step, and needs no package',
      input: { fleet: [machine({ id: 'vmi', version: 'dev+abc1234' })] },
      steps: [UPDATE_STEP_SERVER, UPDATE_STEP_WEB],
    },
    {
      name: 'a machine on another channel is not this operation‘s business',
      input: { fleet: [machine({ id: 'vmi' })], channelOf: () => 'stable' as UpdateChannel },
      steps: [UPDATE_STEP_SERVER, UPDATE_STEP_WEB],
    },
    {
      name: 'a server that cannot restart itself does not promise to',
      input: { canRestartServer: false, fleet: [] },
      steps: [UPDATE_STEP_WEB],
    },
    {
      name: 'an installation that can do nothing about its website omits the web step',
      input: {
        target: packedTarget(),
        canRestartServer: false,
        canRebuildWeb: false,
        canPrepare: false,
        appVersion: 'dev+abc1234',
        fleet: [machine({ id: 'vmi' })],
      },
      steps: [UPDATE_STEP_MACHINES],
    },
    {
      // A bare identity on a server with no publisher has no bytes to hand
      // anyone and nothing that will ever produce them, so a machines step
      // here would be a step that can never finish.
      name: 'a server that cannot pack does not promise a wave it cannot deliver',
      input: { canPrepare: false, fleet: [machine({ id: 'vmi' })] },
      steps: [UPDATE_STEP_SERVER, UPDATE_STEP_WEB],
    },
  ]

  for (const row of rows) {
    it(row.name, () => {
      expect(stepIds(planUpdateOperation(planInput(row.input)))).toEqual(row.steps)
    })
  }

  /**
   * POD-2195 — THE PACK IS PLANNED PER DELIVERY CAPABILITY, NOT ALWAYS.
   *
   * Spec §9.2: the machine that owns the checkout needs no build and no
   * download. A bare `dev+<sha>` identity already offers that machine everything
   * it needs — a repo and a sha — so packing a tarball for it is a compile whose
   * output nothing in the plan will ever read, and (measured on the live box)
   * 325 MB of it. The pack is planned for the machines that CANNOT take what the
   * target already offers, and for nobody else.
   */
  it('never waves a source machine, which can take no delivery at all', async () => {
    // A source checkout is not a packaged rollout target. It belongs to its
    // operator, so the plan excludes it rather than granting bytes it cannot
    // install or representing that deliberate exclusion as a failure.
    const plan = planUpdateOperation(
      planInput({
        target: packedTarget(),
        fleet: [machine({ id: 'src', installKind: 'source', deliveryCaps: SOURCE_CAPS })],
      }),
    )
    expect(plan.steps.find((step) => step.id === UPDATE_STEP_MACHINES)?.places ?? []).toEqual([])
    expect(plan.deferred).toEqual([])
  })

  /**
   * …and a fleet with nothing to update at all is the same answer for the same
   * reason: nobody is waiting on a tarball, so nobody is served by building one.
   */
  it('plans no pack for a fleet with no machine behind', async () => {
    const plan = planUpdateOperation(planInput({ target: identityTarget(), fleet: [] }))
    expect(stepIds(plan)).toEqual([UPDATE_STEP_SERVER, UPDATE_STEP_WEB])
  })

  /**
   * THE MIXED FLEET. One machine runs from source and is not a rollout target; one
   * is installed and can take a feed once there is one. The plan publishes once
   * and waves the installed machine — which is NOT deferred for the state of an
   * artifact this very plan is about to produce — while omitting the source
   * machine entirely.
   */
  it('plans the publish for the installed machine and excludes the source one', async () => {
    const plan = planUpdateOperation(
      planInput({
        target: identityTarget(),
        fleet: [
          machine({ id: 'src', installKind: 'source', deliveryCaps: SOURCE_CAPS }),
          machine({ id: 'vmi' }),
        ],
      }),
    )
    expect(stepIds(plan)).toEqual([
      UPDATE_STEP_PREPARE,
      UPDATE_STEP_MACHINES,
      UPDATE_STEP_SERVER,
      UPDATE_STEP_WEB,
    ])
    expect(
      plan.steps.find((step) => step.id === UPDATE_STEP_MACHINES)?.places?.map((p) => p.id),
    ).toEqual(['vmi'])
    expect(plan.deferred).toEqual([])
  })

  /**
   * A SLEEPING MACHINE STILL COUNTS TOWARDS THE PACK. It is deferred from the
   * wave, but the standing reconciler converges it against whatever is PUBLISHED
   * when it wakes — and a bare identity is nothing it could ever take. Not
   * packing here would strand it until a human ran another update.
   */
  it('packs for a feed machine that is asleep, and defers it', async () => {
    const plan = planUpdateOperation(
      planInput({
        target: identityTarget(),
        fleet: [machine({ id: 'vmi', deliveryCaps: FEED_CAPS, online: false })],
      }),
    )
    expect(stepIds(plan)).toContain(UPDATE_STEP_PREPARE)
    expect(plan.deferred).toEqual([{ id: 'vmi', name: 'vmi', reason: 'offline' }])
  })

  /**
   * A machine that has never reported a build is not evidence that it could
   * take what is already published. `machineCanTakeDelivery` says yes to
   * unknown caps so nothing is stranded; the PACK question is the stricter one
   * — do we positively know this machine can take what we already have —
   * because getting it wrong costs a wave of rejections rather than a build.
   */
  it('packs for a machine whose delivery capabilities are unknown', async () => {
    const plan = planUpdateOperation(
      planInput({ target: identityTarget(), fleet: [machine({ id: 'legacy' })] }),
    )
    expect(stepIds(plan)).toContain(UPDATE_STEP_PREPARE)
  })

  /**
   * A SERVER THAT CANNOT PUBLISH HAS NOTHING TO OFFER AN IDENTITY TARGET.
   *
   * This used to be the §9.3 exception: an unpackable server could still hand a
   * checkout-owning machine a sha. Git delivery is gone, so the exception is
   * gone with it, and the plan says so instead of waving a machine towards
   * bytes that do not exist.
   */
  it('waves nobody for an identity target where nothing can publish', async () => {
    const plan = planUpdateOperation(
      planInput({
        target: identityTarget(),
        canPrepare: false,
        fleet: [machine({ id: 'vmi' })],
      }),
    )
    expect(stepIds(plan)).not.toContain(UPDATE_STEP_MACHINES)
    expect(stepIds(plan)).not.toContain(UPDATE_STEP_PREPARE)
    expect(plan.deferred).toEqual([{ id: 'vmi', name: 'vmi', reason: 'cannot-take-delivery' }])
  })

  it('defers an offline machine instead of letting it hold the outcome open', async () => {
    const plan = planUpdateOperation(
      planInput({ fleet: [machine({ id: 'vmi' }), machine({ id: 'laptop', online: false })] }),
    )
    const machines = plan.steps.find((step) => step.id === UPDATE_STEP_MACHINES)
    expect(machines?.places?.map((place) => place.id)).toEqual(['vmi'])
    expect(plan.deferred).toEqual([{ id: 'laptop', name: 'laptop', reason: 'offline' }])
  })

  it('refuses to start when every changed place is deferred offline', async () => {
    const target = packedTarget()
    const input = planInput({
      target,
      appVersion: target.version,
      servedWebDigest: target.artifacts.web?.digest,
      fleet: [machine({ id: 'offline', online: false })],
    })

    expect(updateStartability(input)).toEqual({
      startable: false,
      reason: 'No online machine can apply this update right now.',
    })
  })

  it('plans no machines step at all when every behind machine is asleep', async () => {
    const plan = planUpdateOperation(
      planInput({ fleet: [machine({ id: 'laptop', online: false })] }),
    )
    expect(stepIds(plan)).not.toContain(UPDATE_STEP_MACHINES)
    expect(plan.deferred).toHaveLength(1)
  })

  /** Supervisor presence owns the installed payload and advertises its delivery path. */
  it('includes a capable supervisor in the ordinary fleet wave', () => {
    const plan = planUpdateOperation(
      planInput({
        fleet: [machine({ id: 'macbook', presenceSource: 'supervisor', deliveryCaps: FEED_CAPS })],
      }),
    )
    expect(stepIds(plan)).toContain(UPDATE_STEP_MACHINES)
    expect(plan.steps.find((step) => step.id === UPDATE_STEP_MACHINES)?.places?.[0]?.id).toBe(
      'macbook',
    )
    expect(plan.deferred).toEqual([])
  })

  /**
   * A MACHINE THAT JOINED AFTER THE RELEASE WAS BUILT (POD-2783).
   *
   * `fleetHeadlessPlatforms` fixes a release's platform list from the fleet as
   * it stood at mint time. A Mac enrolling into a Linux-only fleet is therefore
   * offered a release that contains nothing it could run, and the release is
   * immutable, so no retry and no reconnect will ever change that. Planning it
   * into the machines step spends the operation's whole silence budget to
   * arrive at a refusal that was knowable before the first grant.
   */
  it('defers a machine the release predates when nothing here can build one', async () => {
    const plan = planUpdateOperation(
      planInput({
        canPrepare: false,
        target: releaseFor(['linux-x86_64']),
        fleet: [machine({ id: 'mac', platform: 'darwin-aarch64', deliveryCaps: FEED_CAPS })],
      }),
    )
    expect(stepIds(plan)).not.toContain(UPDATE_STEP_MACHINES)
    expect(plan.deferred?.[0]).toMatchObject({ id: 'mac', reason: 'platform-not-in-release' })
  })

  /**
   * …and a server that CAN build does not rescue it either, which is the fact
   * the copy has to carry. A published release is immutable: adding a platform
   * to it would be a different release. The Mac's bytes arrive at the next
   * MINT, not from this operation, so it is deferred here rather than waved
   * towards a build nothing is going to run.
   */
  it('defers it on a publishing server too, because a release is immutable', async () => {
    const plan = planUpdateOperation(
      planInput({
        canPrepare: true,
        target: releaseFor(['linux-x86_64']),
        fleet: [machine({ id: 'mac', platform: 'darwin-aarch64', deliveryCaps: FEED_CAPS })],
      }),
    )
    expect(stepIds(plan)).not.toContain(UPDATE_STEP_MACHINES)
    expect(plan.deferred?.[0]).toMatchObject({ id: 'mac', reason: 'platform-not-in-release' })
  })

  /**
   * An IDENTITY target is a different case and must not borrow this vocabulary:
   * nothing is published for anybody yet, and the pack this plan commits to
   * reads the fleet as it stands NOW — so a Mac that joined yesterday is in the
   * platform list by construction and belongs in the wave.
   */
  it('waves a late-joining machine towards a pack that will cover it', async () => {
    const plan = planUpdateOperation(
      planInput({
        target: identityTarget(),
        fleet: [machine({ id: 'mac', platform: 'darwin-aarch64', deliveryCaps: FEED_CAPS })],
      }),
    )
    expect(stepIds(plan)).toContain(UPDATE_STEP_PREPARE)
    expect(stepIds(plan)).toContain(UPDATE_STEP_MACHINES)
    expect(plan.deferred).toEqual([])
  })

  /**
   * The other half of the platform split: no build will ever produce these
   * bytes, so promising one by planning a prepare step would be the same lie in
   * a new place.
   */
  it('defers a platform no release will ever carry, however much it could build', async () => {
    const plan = planUpdateOperation(
      planInput({
        target: identityTarget(),
        fleet: [machine({ id: 'win', platform: 'windows-x86_64', deliveryCaps: FEED_CAPS })],
      }),
    )
    expect(stepIds(plan)).not.toContain(UPDATE_STEP_MACHINES)
    expect(plan.deferred?.[0]).toMatchObject({ id: 'win', reason: 'platform-not-published' })
  })

  /** A machine that has never said what it is stays visible, as with unknown caps. */
  it('keeps a machine that has reported no platform in the wave', async () => {
    const plan = planUpdateOperation(
      planInput({
        canPrepare: false,
        target: releaseFor(['linux-x86_64']),
        fleet: [machine({ id: 'mute', deliveryCaps: FEED_CAPS })],
      }),
    )
    expect(stepIds(plan)).toContain(UPDATE_STEP_MACHINES)
  })

  it('defers a machine that cannot take the packed artifact', async () => {
    const plan = planUpdateOperation(
      planInput({
        target: packedTarget(),
        fleet: [machine({ id: 'src', deliveryCaps: ['machine.queries.v1'] })],
      }),
    )
    expect(stepIds(plan)).not.toContain(UPDATE_STEP_MACHINES)
    expect(plan.deferred?.[0]).toMatchObject({ id: 'src', reason: 'cannot-take-delivery' })
  })

  it('defers a legacy verifier without pretending another pack can repair it', async () => {
    const target = { ...packedTarget(), trust: 'instance' as const }
    const legacy = machine({
      id: 'flatblock',
      deliveryCaps: ['update.delivery.feed', 'update.delivery.bundle'],
    })
    const plan = planUpdateOperation(planInput({ target, fleet: [legacy] }))

    expect(stepIds(plan)).not.toContain(UPDATE_STEP_PREPARE)
    expect(stepIds(plan)).not.toContain(UPDATE_STEP_MACHINES)
    expect(plan.deferred).toEqual([
      { id: 'flatblock', name: 'flatblock', reason: 'legacy-instance-trust' },
    ])
  })

  it('names the permanent verifier mismatch when it is the only pending work', async () => {
    const target = { ...packedTarget(), trust: 'instance' as const }
    const verdict = updateStartability(
      planInput({
        target,
        appVersion: target.version,
        servedWebDigest: target.artifacts.web?.digest,
        fleet: [
          machine({
            id: 'flatblock',
            deliveryCaps: ['update.delivery.feed', 'update.delivery.bundle'],
          }),
        ],
      }),
    )
    expect(verdict).toMatchObject({ startable: false })
    expect(verdict).toHaveProperty(
      'reason',
      expect.stringMatching(/baked release key.*pinned instance key/i),
    )
  })

  it('records an online no-capability supervisor as a non-blocking wave result', () => {
    const plan = planUpdateOperation(
      planInput({
        target: packedTarget(),
        fleet: [
          machine({
            id: 'macbook',
            presenceSource: 'supervisor',
            deliveryCaps: [],
            deliveryUnavailableReason: 'managed by Desktop updater',
          }),
        ],
      }),
    )
    const machines = plan.steps.find((step) => step.id === UPDATE_STEP_MACHINES)
    expect(machines?.places).toEqual([
      {
        id: 'macbook',
        name: 'macbook',
        state: 'cannot-take-delivery',
        detail: 'managed by Desktop updater',
      },
    ])
    expect(machines?.progress).toEqual({ done: 0, total: 1 })
    expect(plan.deferred).toEqual([])
  })

  it('does not build bytes an authoritative no-capability supervisor cannot use', () => {
    const plan = planUpdateOperation(
      planInput({
        target: identityTarget(),
        fleet: [
          machine({
            id: 'source',
            presenceSource: 'supervisor',
            deliveryCaps: [],
            deliveryUnavailableReason: 'source install',
          }),
        ],
      }),
    )

    expect(stepIds(plan)).not.toContain(UPDATE_STEP_PREPARE)
    const machines = plan.steps.find((step) => step.id === UPDATE_STEP_MACHINES)
    expect(machines?.places?.[0]).toMatchObject({
      id: 'source',
      state: 'cannot-take-delivery',
      detail: 'source install',
    })
  })

  /** The all-in-one host is the first ordinary member of its own fleet. */
  it('plans an all-in-one payload through the machine step without a desktop ask', async () => {
    const plan = planUpdateOperation(
      planInput({
        serverPlacement: { kind: 'fleet', machineId: 'macbook' },
        fleet: [
          machine({
            id: 'macbook',
            presenceSource: 'supervisor',
            deliveryCaps: FEED_CAPS,
            name: 'macbook',
          }),
        ],
      }),
    )
    expect(stepIds(plan)).toEqual([UPDATE_STEP_PREPARE, UPDATE_STEP_MACHINES])
    expect(plan.awaiting?.find((ask) => ask.id === DESKTOP_INSTALL_ASK)).toBeUndefined()
  })

  it('updates the all-in-one host alongside its other connected machines', async () => {
    const plan = planUpdateOperation(
      planInput({
        serverPlacement: { kind: 'fleet', machineId: 'macbook' },
        fleet: [
          machine({
            id: 'macbook',
            presenceSource: 'supervisor',
            deliveryCaps: FEED_CAPS,
            name: 'macbook',
          }),
          machine({ id: 'linux-a', name: 'linux-a' }),
          machine({ id: 'linux-b', name: 'linux-b' }),
        ],
      }),
    )
    expect(stepIds(plan)).toEqual([UPDATE_STEP_PREPARE, UPDATE_STEP_MACHINES])
    expect(plan.steps[1]?.places?.map((place) => place.id)).toEqual([
      'macbook',
      'linux-a',
      'linux-b',
    ])
    expect(plan.awaiting?.find((ask) => ask.id === DESKTOP_INSTALL_ASK)).toBeUndefined()
    expect(plan.deferred).toEqual([])
  })

  it('plans the coordinator server step after the fleet when its desktop host is absent', () => {
    const plan = planUpdateOperation(
      planInput({
        serverPlacement: { kind: 'fleet', machineId: 'desktop-server' },
        desktopSupervised: true,
        fleet: [machine({ id: 'linux-a', name: 'linux-a' })],
      }),
    )
    expect(stepIds(plan)).toEqual([UPDATE_STEP_PREPARE, UPDATE_STEP_MACHINES, UPDATE_STEP_SERVER])
    expect(plan.steps[1]?.places?.map((place) => place.id)).toEqual(['linux-a'])
    expect(plan.awaiting?.find((ask) => ask.id === DESKTOP_INSTALL_ASK)).toBeUndefined()
  })

  it('never mints the legacy desktop ask for named or unnamed all-in-one hosts', async () => {
    for (const host of [
      machine({
        id: 'm_01jhost',
        presenceSource: 'supervisor',
        deliveryCaps: FEED_CAPS,
        name: 'ludovico',
      }),
      machine({
        id: 'm_01jhost',
        presenceSource: 'supervisor',
        deliveryCaps: FEED_CAPS,
        name: undefined,
      }),
    ]) {
      const plan = planUpdateOperation(
        planInput({
          serverPlacement: { kind: 'fleet', machineId: host.id },
          fleet: [host],
        }),
      )
      expect(plan.awaiting?.find((ask) => ask.id === DESKTOP_INSTALL_ASK)).toBeUndefined()
    }
  })

  /**
   * The mirror image, and the distinction the whole `required` flag exists for:
   * an idle tab that has not reloaded is a straggler who self-serves on their
   * next load, so it must NOT hold the operation open (§3.5).
   */
  it('asks open tabs to reload without letting that ask hold the operation open', async () => {
    const plan = planUpdateOperation(planInput())
    const reload = plan.awaiting?.find((ask) => ask.id === RELOAD_SURFACES_ASK)
    expect(reload).toBeDefined()
    expect(reload?.required).toBe(false)
  })

  it('plans only the remainder when a retry names one', async () => {
    const plan = planUpdateOperation(
      planInput({
        fleet: [machine({ id: 'vmi' }), machine({ id: 'ludovico' })],
        onlyMachines: ['ludovico'],
        retryOf: 'op_1',
      }),
    )
    const machines = plan.steps.find((step) => step.id === UPDATE_STEP_MACHINES)
    expect(machines?.places?.map((place) => place.id)).toEqual(['ludovico'])
    expect(plan.retryOf).toBe('op_1')
  })

  it('carries the target and the version it is updating FROM into details', async () => {
    const plan = planUpdateOperation(planInput())
    expect(plan.details).toMatchObject({
      target: expect.objectContaining({ version: 'dev+abc1234' }),
      channel: 'dev',
      fromVersion: '0.4.1',
    })
  })
})

// ────────────────────── §3.4 / §8 reconciliation ─────────────────────

describe('reconcileUpdateOperation', () => {
  const operation = (steps: Operation['steps']): Operation => ({
    id: 'op_1',
    kind: UPDATE_OPERATION_KIND,
    state: 'running',
    details: { target: devTarget(), channel: 'dev' },
    steps,
  })

  const reality = (over: Partial<Parameters<typeof reconcileUpdateOperation>[1]> = {}) => ({
    appVersion: 'dev+abc1234',
    servedWebDigest: WEB_DIGEST,
    machineDirectory: [] as WaveMachine[],
    now: 1_000,
    ...over,
  })

  it('§8: the successor booted at the target, so the server step is done', async () => {
    const next = reconcileUpdateOperation(
      operation([{ id: UPDATE_STEP_SERVER, state: 'running' }]),
      reality(),
    )
    expect(next.steps?.[0]?.state).toBe('done')
    expect(next.state).toBe('running')
  })

  /**
   * The case that today silently produces a FRESH DIALOG offering the same
   * update again, with nothing anywhere saying the swap failed.
   */
  it('§8: the successor booted on the wrong version, so the operation failed', async () => {
    const next = reconcileUpdateOperation(
      operation([{ id: UPDATE_STEP_SERVER, state: 'running' }]),
      reality({ appVersion: '0.4.2' }),
    )
    expect(next.state).toBe('failed')
    expect(next.error?.code).toBe('server-did-not-reach-target')
    expect(next.error?.message).toContain('0.4.2')
    expect(next.finishedAt).toBe(1_000)
  })

  /**
   * POD-2505 decision 4. When the supervising parent rolled the machine back —
   * or refused to and had to say why — "came back on the wrong version" is true
   * but reads as an unexplained failure. The parent's own sentence is the report
   * the spec requires, and this is the only place it can reach a person: the
   * process that asked for the update died with it.
   */
  it('carries the supervising parent’s account of the rollback into the failure', async () => {
    const next = reconcileUpdateOperation(
      operation([{ id: UPDATE_STEP_SERVER, state: 'running' }]),
      reality({
        appVersion: '0.4.2',
        parentReport:
          'rollback unavailable: release carried schema migrations — forward-fix required',
      }),
    )
    expect(next.state).toBe('failed')
    expect(next.error?.code).toBe('server-did-not-reach-target')
    expect(next.error?.message).toContain('schema migrations')
    expect(next.error?.detail, 'the version comparison is still there').toContain('0.4.2')
  })

  /**
   * POD-2732, the settle-as-done half. The sandbox sequence: the successor's
   * server booted mid-handover, adopted this operation, observed itself on the
   * target, and blessed the server step `done` — then failed its health gate
   * and the parent rolled the machine back. The next boot adopts again holding
   * the parent's own rollback sentence, and a finished step must not shield the
   * operation from that evidence: an update that was attempted and reverted
   * must never settle as clean success.
   */
  it('a rollback report reopens a server step a doomed successor blessed done', async () => {
    const next = reconcileUpdateOperation(
      operation([{ id: UPDATE_STEP_SERVER, state: 'done', finishedAt: 500 }]),
      reality({
        appVersion: '0.4.1',
        parentReport:
          'the update was rolled back because the successor parent never became healthy on dev+abc1234; the machine is running 0.4.1 again',
      }),
    )
    expect(next.state).toBe('failed')
    expect(next.error?.code).toBe('server-did-not-reach-target')
    expect(next.error?.message).toContain('rolled back')
    expect(next.steps?.[0]?.state).toBe('failed')
  })

  /**
   * The sandbox topology has NO server step at all — the coordinator converges
   * as a place in the machines step, which settled done while the successor was
   * briefly live at the target. The rollback evidence must fail the operation
   * whichever step carried the host.
   */
  it('a rollback report fails an operation whose host converged through the machines step', async () => {
    const next = reconcileUpdateOperation(
      operation([
        {
          id: UPDATE_STEP_MACHINES,
          state: 'done',
          finishedAt: 500,
          places: [{ id: 'source', state: 'current' }],
        },
      ]),
      reality({
        appVersion: '0.4.1',
        parentReport:
          'the update was rolled back because the successor parent never became healthy on dev+abc1234; the machine is running 0.4.1 again',
      }),
    )
    expect(next.state).toBe('failed')
    expect(next.error?.code).toBe('server-did-not-reach-target')
    expect(next.error?.message).toContain('rolled back')
  })

  /** The reopen needs BOTH facts: a machine actually on the target keeps its blessing. */
  it('a stale parent report does not reopen a server genuinely on the target', async () => {
    const next = reconcileUpdateOperation(
      operation([{ id: UPDATE_STEP_SERVER, state: 'done', finishedAt: 500 }]),
      reality({
        parentReport: 'the update was rolled back because of an earlier failed handover',
      }),
    )
    expect(next.steps?.[0]?.state).toBe('done')
    expect(next.state).toBe('running')
  })

  it('leaves a server step that had not started yet alone', async () => {
    const next = reconcileUpdateOperation(
      operation([{ id: UPDATE_STEP_SERVER, state: 'pending' }]),
      reality({ appVersion: '0.4.1' }),
    )
    expect(next.steps?.[0]?.state).toBe('pending')
    expect(next.state).toBe('running')
  })

  it('§8: re-derives a wave mid-flight from the machine directory, not from memory', async () => {
    const next = reconcileUpdateOperation(
      operation([
        {
          id: UPDATE_STEP_MACHINES,
          state: 'running',
          progress: { done: 0, total: 2 },
          places: [
            { id: 'vmi', state: 'downloading' },
            { id: 'ludovico', state: 'granted' },
          ],
        },
      ]),
      reality({
        machineDirectory: [
          machine({ id: 'vmi', version: 'dev+abc1234' }),
          machine({ id: 'ludovico', version: '0.4.1', online: false }),
        ],
      }),
    )
    const step = next.steps?.[0]
    expect(step?.places).toEqual([
      expect.objectContaining({ id: 'vmi', state: 'current' }),
      expect.objectContaining({ id: 'ludovico', state: 'offline' }),
    ])
    expect(step?.progress).toEqual({ done: 1, total: 2 })
    // Not `done` — the runner re-ensures on resume and is the one place that
    // decides a wave has finished.
    expect(step?.state).toBe('pending')
  })

  it('finishes a wave whose every machine reports the target', async () => {
    const next = reconcileUpdateOperation(
      operation([
        { id: UPDATE_STEP_MACHINES, state: 'running', places: [{ id: 'vmi', state: 'granted' }] },
      ]),
      reality({ machineDirectory: [machine({ id: 'vmi', version: 'dev+abc1234' })] }),
    )
    expect(next.steps?.[0]?.state).toBe('done')
  })

  it('takes a served website at the target digest as proof the web step is done', async () => {
    const next = reconcileUpdateOperation(
      operation([{ id: UPDATE_STEP_WEB, state: 'running' }]),
      reality(),
    )
    expect(next.steps?.[0]?.state).toBe('done')
  })

  it('re-queues a build that died with its process rather than waiting for its report', async () => {
    for (const stepId of [UPDATE_STEP_WEB, UPDATE_STEP_PREPARE]) {
      const next = reconcileUpdateOperation(
        operation([{ id: stepId, state: 'running' }]),
        reality({ servedWebDigest: 'older99' }),
      )
      expect(next.steps?.[0]?.state).toBe('pending')
    }
  })

  /**
   * An operation whose payload names no target cannot be reconciled against
   * anything. Failing it is what stops it wedging the lifecycle group forever.
   */
  it('fails bytes that do not name a target instead of leaving the group wedged', async () => {
    const next = reconcileUpdateOperation(
      { id: 'op_1', kind: UPDATE_OPERATION_KIND, state: 'running', steps: [] },
      reality(),
    )
    expect(next.state).toBe('failed')
  })
})

// ───────────────────────── §7 typed errors ───────────────────────────

describe('the error taxonomy', () => {
  const rows: Array<[string | undefined, string]> = [
    ['git delivery refused: dirty-working-tree', 'machine-dirty-checkout'],
    ['cannot converge: unsupported-delivery', 'machine-unsupported'],
    // POD-2783 split these two apart from `machine-unsupported`: one says the
    // release predates the machine and the next one carries it, the other says
    // Podium publishes nothing for that platform and none ever will.
    ['unsupported-platform', 'machine-platform-absent'],
    [
      'cannot converge: platform-not-published — Podium publishes no package for windows-x86_64',
      'machine-platform-unpublished',
    ],
    ['no-artifact for linux-x64', 'machine-unsupported'],
    ['fetch failed', 'download-failed'],
    ['ECONNREFUSED 127.0.0.1:18787', 'download-failed'],
    [
      'artifact address unreachable: https://missing.example/a.tgz — ECONNREFUSED',
      'artifact-unreachable',
    ],
    ['The machine stopped reporting progress while updating.', 'machine-unreachable'],
    [undefined, 'machine-unreachable'],
    // POD-2210: the daemon that declined ON PURPOSE, because finishing would
    // have stopped the server sharing its process. Landing in the
    // `machine-unreachable` default would tell the operator to go and check
    // whether a machine that just answered them is running.
    [
      'cannot converge: foreground-all-in-one — this daemon shares its process with the ' +
        'Podium server and nothing would start that process again',
      'machine-cannot-restart',
    ],
  ]
  for (const [detail, code] of rows) {
    it(`reads ${JSON.stringify(detail)} as ${code}`, () => {
      expect(classifyMachineFailure(detail)).toBe(code)
    })
  }

  it('names the machine in the sentence a human reads', async () => {
    const error = describeUpdateOperationFailure({
      code: 'machine-dirty-checkout',
      places: ['m_a'],
      names: ['vmi'],
      detail: 'dirty-working-tree',
    })
    expect(error.message).toContain('vmi')
    expect(error.places).toEqual(['m_a'])
    expect(error.detail).toBe('dirty-working-tree')
  })

  it('surfaces an unexpected local error without inventing a connectivity failure', async () => {
    const detail = 'ENOENT: no such file or directory, open /state/runtime/pending-update.json.tmp'
    const code = classifyMachineFailure(detail)
    const error = describeUpdateOperationFailure({
      code: 'machine-update-failed',
      places: ['m_a'],
      names: ['fleet-a'],
      detail,
    })

    expect(code).toBe('machine-update-failed')
    expect(error).toMatchObject({
      code: 'machine-update-failed',
      places: ['m_a'],
      detail,
    })
    expect(error.message).toMatch(/fleet-a.*unexpected update failure/i)
    expect(error.message).not.toMatch(/stopped responding|check (?:that )?it'?s running/i)
  })

  it('tells a foreground Podium what was NOT done, and the two ways out', async () => {
    const error = describeUpdateOperationFailure({
      code: 'machine-cannot-restart',
      places: ['m_a'],
      names: ['ludovico'],
      detail: 'cannot converge: foreground-all-in-one — …',
    })
    expect(error.message).toContain('ludovico')
    expect(error.message).toMatch(/single foreground process/i)
    expect(error.message).toMatch(/nothing was changed/i)
    expect(error.message).toMatch(/start it again/i)
    expect(error.message).toMatch(/podium setup/i)
    // Never the sentence the default would have produced.
    expect(error.message).not.toMatch(/stopped responding/i)
  })

  /**
   * POD-2239. The three schema refusals, on the path a real update takes.
   *
   * The detail strings below are the daemon's OWN sentences, copied from
   * `refuseSchemaRegression` and `createSchemaGate` in apps/daemon — not
   * paraphrases. A classifier fixture that invents its input proves the
   * classifier reads the fixture, which is not the question.
   *
   * The previous version of this block had no schema row at all, so all three
   * landed in the `machine-unreachable` default and the suite ratified it.
   * These rows exist to make that collapse impossible to reintroduce quietly.
   */
  const SCHEMA_ADVANCED_DETAIL =
    "cannot converge: schema-advanced — this machine's database has applied migration " +
    "'0042_add_operations' (and 2 more), which 0.1.3 does not define, so that build would " +
    'refuse to open the database and the server would not come back. Nothing was fetched and ' +
    'nothing was swapped; this machine stays on 0.1.7, which is the version that works here. ' +
    'Going back across a migration is not something Podium can do for you — it needs a ' +
    'database restore by hand (docs/data-and-upgrades.md), because restoring silently would ' +
    'discard every write made since the schema advanced.'
  const SCHEMA_UNKNOWN_DETAIL =
    'cannot converge: schema-unknown — 0.1.5 does not declare which schema migrations it can ' +
    'open, it is not a version this machine can prove is newer than the dev+abc1234 it runs, ' +
    "and this machine's database has 12 applied, so nothing here can tell whether that build " +
    'would start against it. Nothing was fetched and nothing was swapped; this machine stays ' +
    'on dev+abc1234, which is the version that works here.'
  const SCHEMA_UNREADABLE_DETAIL =
    "cannot converge: schema-unreadable — this machine's database could not be read " +
    '(SQLITE_BUSY: database is locked), so there is no way to tell whether 0.1.5 could open ' +
    'it. Nothing was fetched and nothing was swapped; this machine stays on 0.1.7.'

  it('reads the three schema refusals as three DISTINCT codes, none of them unreachable', async () => {
    const advanced = classifyMachineFailure(SCHEMA_ADVANCED_DETAIL)
    const unknown = classifyMachineFailure(SCHEMA_UNKNOWN_DETAIL)
    const unreadable = classifyMachineFailure(SCHEMA_UNREADABLE_DETAIL)

    // The defect: all three fell through to the machine that stopped answering.
    for (const code of [advanced, unknown, unreadable]) {
      expect(code).not.toBe('machine-unreachable')
    }
    // Three states of knowledge, three codes. Asserting the SET is what the
    // previous suite could not do: it asserted one collapsed sentence, which a
    // single arm matching all three satisfies just as well as three arms do.
    expect(new Set([advanced, unknown, unreadable]).size).toBe(3)
    expect(advanced).toBe('machine-schema-advanced')
    expect(unknown).toBe('machine-schema-unknown')
    expect(unreadable).toBe('machine-schema-unreadable')
  })

  const schemaCopy = (code: UpdateErrorCode, detail: string) =>
    describeUpdateOperationFailure({
      code,
      places: ['m_a'],
      names: ['vmi'],
      detail,
    } as UpdateFailure)

  it('never tells the operator a machine that answered on purpose stopped responding', async () => {
    const messages = [
      schemaCopy('machine-schema-advanced', SCHEMA_ADVANCED_DETAIL).message,
      schemaCopy('machine-schema-unknown', SCHEMA_UNKNOWN_DETAIL).message,
      schemaCopy('machine-schema-unreadable', SCHEMA_UNREADABLE_DETAIL).message,
    ]
    for (const message of messages) {
      expect(message).toContain('vmi')
      // The two false claims this issue exists to delete.
      expect(message).not.toMatch(/stopped responding/i)
      expect(message).not.toMatch(/resume when it reconnects/i)
      // What is true of all three, and the first thing an operator asks.
      expect(message).toMatch(/nothing was changed/i)
    }
    // Three sentences, not one repeated three times.
    expect(new Set(messages).size).toBe(3)
  })

  it('tells a schema-advanced refusal the target is older and names the one way back', async () => {
    const { message } = schemaCopy('machine-schema-advanced', SCHEMA_ADVANCED_DETAIL)
    expect(message).toMatch(/older version/i)
    expect(message).toMatch(/cannot open the data it already has/i)
    expect(message).toMatch(/at least as new/i)
    expect(message).toMatch(/restore/i)
  })

  it('names the verified snapshot that actually exists in schema-advanced guidance', async () => {
    const databaseSnapshotPath =
      '/var/lib/podium/podium.db.backup-vupdate-0.4.1-to-0.4.2-2026-08-17'
    const { message } = describeUpdateOperationFailure({
      code: 'machine-schema-advanced',
      places: ['m_a'],
      names: ['vmi'],
      detail: SCHEMA_ADVANCED_DETAIL,
      databaseSnapshotPath,
    })
    expect(message).toContain(databaseSnapshotPath)
    expect(message).toMatch(/pre-upgrade database snapshot/i)
  })

  /**
   * The arm that must assert LESS than the others. A coordinator on a source
   * build reports `dev+<sha>`, which orders against nothing published — so
   * "pick something newer" names a version that does not exist and every
   * choice returns here. The action that exists belongs to the release.
   */
  it('asserts nothing about age for a schema-unknown refusal', async () => {
    const { message } = schemaCopy('machine-schema-unknown', SCHEMA_UNKNOWN_DETAIL)
    expect(message).toMatch(/does not say which data it can open/i)
    expect(message).not.toMatch(/older/i)
    expect(message).not.toMatch(/at least as new/i)
    expect(message).toMatch(/ask the server operator/i)
    expect(message).toMatch(/declares which data it can open/i)
  })

  it('sends a schema-unreadable refusal to the database file, and only there', async () => {
    const { message } = schemaCopy('machine-schema-unreadable', SCHEMA_UNREADABLE_DETAIL)
    expect(message).toMatch(/could not read its own database/i)
    // It knows nothing about the target, so it must claim nothing about it.
    expect(message).not.toMatch(/older/i)
    expect(message).not.toMatch(/at least as new/i)
    expect(message).toMatch(/try again/i)
  })

  /**
   * THE GATE THAT MAKES A HALF-FIX IMPOSSIBLE ON THIS SIDE (POD-2241).
   *
   * The class this issue closes is "an arm added to one reader and not the
   * other". The classification now happens once, in `@podium/protocol`, so what
   * this side still has to prove is that every code that table can produce has
   * a §7 sentence here. Without this, a token added to the protocol would
   * classify fine and then render as a code with no copy — the same silence in
   * a new costume.
   *
   * Driven off `UPDATE_FAILURE_TOKENS` rather than a list written here, so
   * adding a row to the table is what makes it fail. apps/web has the mirror of
   * this test over the same list; between them, a token cannot exist on one
   * side only.
   */
  it('answers every token the shared table can produce with a sentence and a code', async () => {
    expect(UPDATE_FAILURE_TOKENS.length).toBeGreaterThan(0)
    for (const token of UPDATE_FAILURE_TOKENS) {
      const code = CODE_FOR_UPDATE_FAILURE_TOKEN[token]
      // In this kind's taxonomy, so `UpdateErrorCode` consumers can switch on it.
      expect(UPDATE_ERROR_CODES).toContain(code)

      const error = describeUpdateOperationFailure({
        code,
        places: ['m_a'],
        names: ['vmi'],
        detail: `synthetic ${token}`,
      } as UpdateFailure)
      expect(error.code).toBe(code)
      // A typed error whose message is its own code — or absent — is the
      // failure mode the taxonomy exists to prevent.
      expect(error.message, token).toBeDefined()
      expect(error.message?.length, token).toBeGreaterThan(20)
      expect(error.message, token).not.toContain(code)
    }
  })

  /**
   * The unreachable default is now for ONE input: a machine that said nothing.
   * Every token in the table names something more specific, and reading any of
   * them as "stopped responding, it will resume when it reconnects" is the
   * exact harm POD-2210 and POD-2240 both were.
   */
  it('reserves the unreachable default for the machine that actually went quiet', async () => {
    const unreachable = UPDATE_FAILURE_TOKENS.filter(
      (token) => CODE_FOR_UPDATE_FAILURE_TOKEN[token] === 'machine-unreachable',
    )
    expect(unreachable).toEqual(['stopped-reporting-progress'])
    expect(classifyMachineFailure(undefined)).toBe('machine-unreachable')
  })

  /**
   * THE SUBSTANCE, PINNED ON THIS SIDE TOO (POD-2241).
   *
   * §7 gives the server its OWN sentence — one line that carries what happened
   * and the next action, because a client too old to know the code still owes
   * the user words. apps/web renders the same failure in its own two layers.
   * The two are allowed to differ in shape; what they may NOT do is differ in
   * what they CLAIM, and the claim that did the damage is a specific one.
   *
   * apps/web has the mirror of this over its copy table, so a future arm cannot
   * reintroduce the sentence on either side alone.
   */
  it('never tells the operator a machine that answered on purpose stopped responding', async () => {
    for (const token of UPDATE_FAILURE_TOKENS) {
      const code = CODE_FOR_UPDATE_FAILURE_TOKEN[token]
      if (code === 'machine-unreachable') continue
      const { message } = describeUpdateOperationFailure({
        code,
        places: ['m_a'],
        names: ['vmi'],
        detail: UPDATE_FAILURE_EXAMPLES[token],
      } as UpdateFailure)
      expect(message, token).not.toMatch(/stopped responding/i)
      expect(message, token).not.toMatch(/resume when it reconnects/i)
    }
  })

  it('quotes the publisher‘s public reason for a preparation failure', async () => {
    const error = describeUpdateOperationFailure({
      code: 'preparation-failed',
      detail: 'The website has not been built for HEAD yet.',
    })
    expect(error.message).toContain('The website has not been built for HEAD yet.')
  })
})

// ──────────────────────── the driven operation ───────────────────────

function fakeClock() {
  let now = 0
  let seq = 0
  const pending = new Map<number, { at: number; fn: () => void }>()
  const clock: OperationClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const handle = ++seq
      pending.set(handle, { at: now + ms, fn })
      return handle
    },
    clearTimeout: (handle: OperationTimerHandle) => {
      pending.delete(handle as number)
    },
  }
  return {
    clock,
    advance(ms: number) {
      const target = now + ms
      for (;;) {
        const due = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (!due || due[1].at > target) break
        pending.delete(due[0])
        now = due[1].at
        due[1].fn()
      }
      now = target
    },
  }
}

interface HarnessOptions {
  observeOperationChanges?: boolean
  recordGrant?: UpdatesDeps['recordGrant']
  resolveTarget?: (channel: UpdateChannel) => Promise<UpdateTarget>
  approvedTarget?: () => Promise<UpdateTarget | undefined>
  durableRecovery?: boolean
  machines?: WaveMachine[]
  target?: UpdateTarget
  appVersion?: string
  servedWebDigest?: () => string | undefined
  requestDestBundle?: () => Promise<unknown>
  requestWebRebuild?: () => void
  requestCoordinatorRestart?: UpdateOperationContext['requestCoordinatorRestart']
  prepareCoordinatorUpdate?: UpdateOperationContext['prepareCoordinatorUpdate']
  preflightDatabaseBackup?: UpdateOperationContext['preflightDatabaseBackup']
  seedDatabaseBackup?: UpdateOperationContext['seedDatabaseBackup']
  discardDatabaseBackupSeed?: UpdateOperationContext['discardDatabaseBackupSeed']
  latestDatabaseSnapshot?: UpdateOperationContext['latestDatabaseSnapshot']
  legacyTransferActive?: () => boolean
  preparation?: () => { webReady: boolean; bundleReady: boolean; failureDetail?: string }
  serverPlacement?: UpdateOperationContext['serverPlacement']
  /** POD-2101: how often a watched step says it is still there. */
  heartbeatIntervalMs?: number
}

/**
 * One store, one registry, and a REAL `UpdatesService` over fake transport —
 * the wave planner, the grant protocol and the convergence bookkeeping are the
 * muscle this issue drives, so they are exercised rather than mocked.
 */
async function harness(options: HarnessOptions = {}) {
  const db = openDatabase(':memory:')
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
  const queries = selfHostedQueriesOver(db)
  const store = new OperationStore(queries)
  const recoveryStore = new UpdateRecoveryStore(queries)
  const clock = fakeClock()
  const sent: Array<{ machineId: string; message: UpdateGrantMessage }> = []
  const fleet = options.machines ?? [machine({ id: 'vmi' })]
  /**
   * Declared before the service that reads it: seeding a target runs
   * `setTarget`, which now asks the engine what is running, and `relay.ts` has
   * the same shape — `operations?.engine` is optional there for the same reason.
   */
  let issuedGrants = 0
  let engine: OperationEngine | undefined
  let targetChanged: ((channel: UpdateChannel) => void | Promise<void>) | undefined
  /**
   * WHAT A FIRE-AND-FORGET NOTIFICATION LEFT BEHIND.
   *
   * The composition root awaits the fleet bridge from this port; the service
   * owns deferring it. The harness must return that same promise, or it hides
   * circular waits between target withdrawal and an operation's serial queue.
   * Keep the promise here as well so tests can await the resulting observation.
   */
  const targetNotifications: Promise<void>[] = []
  const requireEngine = (): OperationEngine => {
    if (!engine) throw new Error('harness engine is not constructed yet')
    return engine
  }
  /**
   * SINGLE-FLIGHT IS WIRED HERE BECAUSE IT IS WIRED IN `relay.ts` (POD-2228).
   *
   * The harness used to leave both of these out, so every publication in every
   * drill landed unconditionally — no test in this file could observe a target
   * being queued behind the running operation, which is exactly the half that
   * deadlocked a restart. A harness that cannot reproduce production's guards
   * cannot say no to a bug in them.
   */
  const newUpdatesService = async (
    driver: () => OperationEngine | undefined,
    seed?: UpdateTarget,
    seedProvided = false,
  ) => {
    const initialTarget = seedProvided ? seed : (options.target ?? devTarget())
    const savedRecovery = options.durableRecovery ? await recoveryStore.read() : undefined
    const service = updatesWithTargets({
      machines: async () => fleet,
      send: (machineId, message) => sent.push({ machineId, message }),
      now: () => clock.clock.now(),
      nextGrantId: () => `grant_${++issuedGrants}`,
      concurrency: 3,
      ...(options.approvedTarget ? { approvedTarget: options.approvedTarget } : {}),
      ...(options.durableRecovery
        ? {
            recovery: {
              read: () => savedRecovery,
              write: async (snapshot: () => import('./recovery-store').UpdateRecoverySnapshot) =>
                await recoveryStore.write(snapshot),
            },
          }
        : {}),
      fleetChannel: () => 'dev',
      ...(options.resolveTarget ? { resolveTarget: options.resolveTarget } : {}),
      ...(options.recordGrant ? { recordGrant: options.recordGrant } : {}),
      exclusiveOperationActive: async () =>
        (await driver()?.active(LIFECYCLE_EXCLUSION_GROUP)) !== undefined,
      exclusiveOperationVersion: async (channel) =>
        exclusiveUpdateVersion(await driver()?.active(LIFECYCLE_EXCLUSION_GROUP), channel),
      // Match relay.ts: return the bridge's promise, leaving deferral to the service.
      onTargetChanged: async (channel) => {
        const settled = targetChanged?.(channel)
        if (settled !== undefined) targetNotifications.push(settled)
        await settled
      },
    })
    if (initialTarget) await service.targets.setTarget('dev', initialTarget)
    return service
  }
  const updates = await newUpdatesService(() => engine)

  /** Deferred work the watchers schedule; drained explicitly, never slept on. */
  const scheduled: Array<() => void | Promise<void>> = []
  const contextOver = (
    service: UpdatesService,
    driver: () => OperationEngine,
  ): UpdateOperationContext => ({
    updates: service,
    channel: 'dev',
    appVersion: () => options.appVersion ?? '0.4.1',
    serverPlacement: options.serverPlacement ?? { kind: 'fleet', machineId: 'test-server' },
    preflightDatabaseBackup: options.preflightDatabaseBackup ?? (async () => ({ ok: true })),
    ...(options.seedDatabaseBackup ? { seedDatabaseBackup: options.seedDatabaseBackup } : {}),
    ...(options.discardDatabaseBackupSeed
      ? { discardDatabaseBackupSeed: options.discardDatabaseBackupSeed }
      : {}),
    latestDatabaseSnapshot: options.latestDatabaseSnapshot ?? (() => undefined),
    ...(options.legacyTransferActive ? { legacyTransferActive: options.legacyTransferActive } : {}),
    // Wired exactly as `updateOperationContext` wires it: the `…Locked` form,
    // because a runner already holds the chain this context is used from.
    recordOperationDetails: async (id, patch) => {
      await driver().recordDetailsLocked(id, patch)
    },
    ...(options.servedWebDigest ? { servedWebDigest: options.servedWebDigest } : {}),
    ...(options.requestDestBundle ? { requestDestBundle: options.requestDestBundle } : {}),
    ...(options.requestWebRebuild ? { requestWebRebuild: options.requestWebRebuild } : {}),
    ...(options.prepareCoordinatorUpdate
      ? { prepareCoordinatorUpdate: options.prepareCoordinatorUpdate }
      : {}),
    ...(options.requestCoordinatorRestart
      ? { requestCoordinatorRestart: options.requestCoordinatorRestart }
      : {}),
    ...(options.preparation ? { preparation: options.preparation } : {}),
    report: (id, stepId, patch) => {
      void driver().recordProgress(id, stepId, patch)
    },
    // Wired exactly as `updateOperationContext` wires it, because a watcher
    // that cannot be stopped is precisely what POD-2173 was about: a harness
    // that left this out would prove the fix nothing.
    stepActive: async (id, stepId) => await driver().watching(id, stepId),
    schedule: (fn) => {
      scheduled.push(fn)
    },
    // The watchers' own clock is the fake one, so a heartbeat is earned by the
    // clock being advanced and never by a test sleeping (POD-2101).
    now: () => clock.clock.now(),
    ...(options.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
      : {}),
  })
  const context = (): UpdateOperationContext => contextOver(updates, requireEngine)

  const registry = new OperationKindRegistry()
  registry.register(updateOperationKind())
  let minted = 0
  engine = new OperationEngine({
    store,
    registry,
    clock: clock.clock,
    newId: () => `op_${++minted}`,
    ...(options.observeOperationChanges
      ? { onChanged: updateOperationObserver(updates, () => undefined) }
      : {}),
  })

  return {
    store,
    registry,
    updates,
    clock,
    sent,
    context,
    setTargetChanged(listener: (channel: UpdateChannel) => void | Promise<void>): void {
      targetChanged = listener
    },
    /** Await every listener the target changes above have started. */
    async settleTargetChanges(): Promise<void> {
      for (let guard = 0; guard < 20 && targetNotifications.length > 0; guard++) {
        await Promise.all(targetNotifications.splice(0, targetNotifications.length))
      }
    },
    get engine() {
      return requireEngine()
    },
    /** Run everything the watchers queued, and whatever that queues in turn. */
    async drain(): Promise<void> {
      // AWAITED, ONE TICK AT A TIME. A watcher's tick is async now — it awaits
      // the engine's `stepActive` fence, which is a real store read — so firing
      // it and moving on returns here BEFORE the tick has decided anything and,
      // crucially, before it has re-armed itself. The queue then reads empty and
      // the drain stops on a wave that was still mid-step. Awaiting each fn is
      // what makes "everything the watchers queued" true again.
      for (let guard = 0; guard < 20 && scheduled.length > 0; guard++) {
        const due = scheduled.splice(0, scheduled.length)
        for (const fn of due) await fn()
      }
    },
    async read(id = 'op_1'): Promise<Operation> {
      const operation = (await store.get(id))?.operation
      if (!operation) throw new Error(`operation ${id} is not readable`)
      return operation
    },
    /** A second engine over the SAME store — the successor process (§3.4). */
    successor(): OperationEngine {
      return new OperationEngine({ store, registry, clock: clock.clock })
    },
    /**
     * THE WHOLE PROCESS, REPLACED. `successor()` keeps the `UpdatesService` the
     * dead engine was using, which is fine for a drill about the operation ROW —
     * but a real restart loses every in-memory grant with the process, and a
     * successor that still believes a machine is mid-download will never plan
     * one. This is the boundary reconciliation actually crosses: same store,
     * same fleet, nothing else.
     */
    async reboot(opts: { seedTarget?: UpdateTarget | undefined } = {}): Promise<{
      engine: OperationEngine
      updates: UpdatesService
      context: () => UpdateOperationContext
      setTargetChanged: (listener: (channel: UpdateChannel) => void | Promise<void>) => void
    }> {
      const nextEngine = new OperationEngine({ store, registry, clock: clock.clock })
      // `seedTarget: undefined` is the honest shape of a successor that has not
      // published yet: `targets` is EMPTY across a restart, and pre-seeding it
      // is what hid POD-2228 from every adoption drill in this file.
      const nextUpdates =
        'seedTarget' in opts
          ? await newUpdatesService(() => nextEngine, opts.seedTarget, true)
          : await newUpdatesService(() => nextEngine)
      return {
        engine: nextEngine,
        updates: nextUpdates,
        context: () => contextOver(nextUpdates, () => nextEngine),
        setTargetChanged(listener: (channel: UpdateChannel) => void | Promise<void>): void {
          targetChanged = listener
        },
      }
    },
  }
}

const stepState = (operation: Operation, id: string): string | undefined =>
  operation.steps?.find((step) => step.id === id)?.state

describe('the update operation, driven', () => {
  it('fails promptly when a selected supervisor coordinator has no operation handler', async () => {
    const target = { ...packedTarget(), version: '0.4.1-dev.20+bbbbbbb' }
    const peer = machine({ id: 'peer', version: '0.4.1-dev.18+ddddddd' })
    const h = await harness({
      machines: [
        peer,
        machine({
          id: 'host',
          name: 'server-host',
          version: '0.4.1-dev.19+aaaaaaa',
          state: 'current',
          coordinator: true,
          presenceSource: 'supervisor',
          deliveryCaps: FEED_CAPS,
        }),
      ],
      serverPlacement: { kind: 'fleet', machineId: 'host' },
      appVersion: '0.4.1-dev.19+aaaaaaa',
      target,
      servedWebDigest: () => WEB_DIGEST,
    })
    try {
      await h.engine.start(UPDATE_OPERATION_KIND, h.context())
      await h.engine.whenSettled('op_1')
      expect((await h.read()).state).toBe('running')
      expect(h.sent.map(({ machineId }) => machineId)).toEqual(['peer'])

      peer.version = target.version
      await h.updates.onStatus(asMachineId('peer'), {
        type: 'updateStatus',
        grantId: 'grant_1',
        targetVersion: target.version,
        version: target.version,
        state: 'current',
      })
      await createUpdateFleetBridge({
        engine: h.engine,
        updates: h.updates,
        now: () => h.clock.clock.now(),
      }).onFleetChanged()
      await h.engine.whenSettled('op_1')
      const operation = await h.read()
      expect(operation.state).toBe('failed')
      expect(operation.error).toMatchObject({
        code: 'coordinator-update-inactive',
        places: ['host'],
        detail: expect.stringContaining('coordinator-handler-missing'),
      })
      expect(h.sent.map(({ machineId }) => machineId)).toEqual(['peer'])
      expect(operation.steps?.find((step) => step.id === UPDATE_STEP_MACHINES)?.stalls ?? 0).toBe(0)
    } finally {
      h.engine.stop()
    }
  })

  it('runs the plan in order and reaches its first blocking step', async () => {
    const restart = vi.fn()
    const h = await harness({
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      requestCoordinatorRestart: restart,
    })
    const started = await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    expect(started.started).toBe(true)
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(stepIds({ steps: operation.steps ?? [] })).toEqual([
      UPDATE_STEP_MACHINES,
      UPDATE_STEP_SERVER,
    ])
    // The wave is in flight, so the server step has NOT been reached: the old
    // choreography expressed this ordering as a 250 ms poll loop; it is now
    // simply the order of the plan.
    expect(stepState(operation, UPDATE_STEP_MACHINES)).toBe('running')
    expect(stepState(operation, UPDATE_STEP_SERVER)).toBe('pending')
    expect(restart).not.toHaveBeenCalled()
    expect(h.sent).toHaveLength(1)
  })

  /**
   * SINGLE-FLIGHT (P6, §8's "two tabs / two users click Update"). The second
   * caller is handed the SAME operation, not an error: both tabs then render one
   * panel, which is the behaviour the whole spec is built around.
   */
  it('gives two concurrent starts one operation', async () => {
    const h = await harness({ target: packedTarget(), servedWebDigest: () => WEB_DIGEST })
    const [first, second] = await Promise.all([
      h.engine.start(UPDATE_OPERATION_KIND, h.context()),
      h.engine.start(UPDATE_OPERATION_KIND, h.context()),
    ])
    const ids = [first, second].map((r) =>
      r.started ? r.operation.id : 'alreadyRunning' in r ? r.alreadyRunning : 'refused',
    )
    expect(new Set(ids).size).toBe(1)
    expect((await h.store.history(UPDATE_OPERATION_KIND)).length).toBe(1)
  })

  it('keeps an all-in-one operation running on its ordinary machine step', async () => {
    const h = await harness({
      machines: [machine({ id: 'macbook', presenceSource: 'supervisor', deliveryCaps: FEED_CAPS })],
      serverPlacement: { kind: 'fleet', machineId: 'macbook' },
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const operation = await h.read()
    expect(operation.state).toBe('running')
    expect(stepState(operation, UPDATE_STEP_MACHINES)).toBe('running')
    expect(operation.awaiting?.find((ask) => ask.id === DESKTOP_INSTALL_ASK)).toBeUndefined()
  })

  it('does not turn a pending all-in-one machine grant into a desktop ask', async () => {
    const h = await harness({
      machines: [
        machine({
          id: 'macbook',
          presenceSource: 'supervisor',
          deliveryCaps: FEED_CAPS,
          name: 'macbook',
        }),
      ],
      serverPlacement: { kind: 'fleet', machineId: 'macbook' },
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('running')
    expect((await h.read()).awaiting?.find((ask) => ask.id === DESKTOP_INSTALL_ASK)).toBeUndefined()
  })

  /**
   * …and the other side of the same rule: a plan that DID something keeps the
   * framework's answer. The wave updated the fleet; a browser tab that never
   * reloaded is not a reason to call that a failure.
   */
  it('still completes a plan whose steps succeeded, whatever went unanswered', async () => {
    const asked = (steps: Operation['steps']): Operation =>
      ({
        steps,
        awaiting: [{ id: DESKTOP_INSTALL_ASK, surface: 'desktop-all-in-one', required: true }],
      }) as Operation

    // The wave updated the fleet. A surface that never answered is not a reason
    // to call that a failure.
    expect(
      describeUpdateWaitingExpiry({
        operation: asked([{ id: UPDATE_STEP_MACHINES, state: 'done' }]),
      }),
    ).toBeUndefined()
    // A step that did not apply is not work achieved either — and the rule is
    // "did anything get done", not "is this the all-in-one plan", because the
    // question the framework asks is whether completing would be honest.
    expect(
      describeUpdateWaitingExpiry({
        operation: asked([{ id: UPDATE_STEP_MACHINES, state: 'skipped' }]),
      })?.code,
    ).toBe(UPDATE_NOT_INSTALLED_ERROR_CODE)
  })

  it('completes rather than waiting on a voluntary reload ask', async () => {
    const h = await harness({
      machines: [],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    // Nothing is behind except the ask itself; the plan is empty and the
    // voluntary ask must not hold it open.
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('done')
  })

  it('completes with a visible result when a supervisor advertises no delivery path', async () => {
    const h = await harness({
      machines: [
        machine({
          id: 'desktop',
          presenceSource: 'supervisor',
          deliveryCaps: [],
          deliveryUnavailableReason: 'managed by Desktop updater',
        }),
      ],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    const operation = h.read()
    expect((await operation).state).toBe('done')
    expect((await operation).steps).toEqual([
      expect.objectContaining({
        id: UPDATE_STEP_MACHINES,
        state: 'done',
        progress: { done: 1, total: 1 },
        places: [
          expect.objectContaining({
            id: 'desktop',
            state: 'cannot-take-delivery',
            detail: 'managed by Desktop updater',
          }),
        ],
      }),
    ])
    expect((await operation).deferred).toEqual([])
    expect(h.sent).toEqual([])
  })
})

describe('the step runners', () => {
  it('does not restart an external server when resuming an old server step', async () => {
    const restart = vi.fn()
    const preflight = vi.fn(async () => ({ ok: true as const }))
    const prepare = vi.fn()
    const h = await harness({
      serverPlacement: { kind: 'external' },
      target: packedTarget(),
      requestCoordinatorRestart: restart,
      preflightDatabaseBackup: preflight,
      prepareCoordinatorUpdate: prepare,
    })
    const step = {
      id: UPDATE_STEP_SERVER,
      title: 'Updating your server',
      state: 'running' as const,
    }
    const operation: Operation = {
      id: 'old-fleet-operation',
      kind: UPDATE_OPERATION_KIND,
      state: 'running',
      details: { target: packedTarget(), channel: 'dev' },
      steps: [step],
    }
    const outcome = await updateOperationKind().runners[UPDATE_STEP_SERVER]!.ensure({
      operation,
      step,
      context: h.context(),
    })
    expect(outcome).toEqual({ state: 'skipped' })
    expect(restart).not.toHaveBeenCalled()
    expect(preflight).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })

  it('prepare: packs once however many times ensure() runs', async () => {
    let resolvePack: (() => void) | undefined
    const requestDestBundle = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePack = resolve
        }),
    )
    // A machine that can only take a bundle is what makes a pack necessary at
    // all (POD-2195); with nobody needing one the plan would not contain the
    // step this test is about.
    const h = await harness({
      machines: [machine({ id: 'vmi' })],
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
      requestDestBundle,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_PREPARE)).toBe('running')
    expect(requestDestBundle).toHaveBeenCalledTimes(1)

    // The engine re-enters `ensure()` on a stall retry; idempotence means the
    // second call joins the build in flight rather than starting a second one.
    h.clock.advance(21 * 60_000)
    await h.engine.whenSettled('op_1')
    expect(requestDestBundle).toHaveBeenCalledTimes(1)

    resolvePack?.()
    await h.engine.whenSettled('op_1')
  })

  it('prepare: does nothing at all when the package already exists', async () => {
    const requestDestBundle = vi.fn(() => Promise.resolve())
    const h = await harness({
      machines: [],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
      requestDestBundle,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).steps?.some((step) => step.id === UPDATE_STEP_PREPARE)).toBe(false)
    expect(requestDestBundle).not.toHaveBeenCalled()
  })

  it('prepare: a refused pack fails the operation with the publisher‘s own words', async () => {
    const refusal = Object.assign(new Error('internal diagnostic with paths'), {
      publicReason: 'The website has not been built for HEAD (abc1234) yet.',
    })
    const h = await harness({
      machines: [machine({ id: 'vmi' })],
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
      requestDestBundle: () => Promise.reject(refusal),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('preparation-failed')
    expect(operation.error?.message).toContain('The website has not been built for HEAD')
    expect(operation.error?.message).not.toContain('internal diagnostic')
  })

  it('prepare: refuses a legacy transfer before packaging or machine delivery', async () => {
    const requestDestBundle = vi.fn(() => Promise.resolve())
    const h = await harness({
      machines: [machine({ id: 'vmi', deliveryCaps: FEED_CAPS })],
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
      requestDestBundle,
      legacyTransferActive: () => true,
    })

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    expect(await h.read()).toMatchObject({
      state: 'failed',
      error: { code: 'legacy-transfer-in-progress' },
    })
    expect(requestDestBundle).not.toHaveBeenCalled()
    expect(h.sent).toEqual([])
  })

  /**
   * POD-6255. The old server copies nothing before it restarts: the successor's
   * boot backup is the recovery point. What still has to happen first is the
   * free-space preflight, so a full disk refuses while the old server serves.
   */
  it('server: runs the backup preflight BEFORE the restart is requested and copies nothing', async () => {
    const order: string[] = []
    const h = await harness({
      machines: [],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      preflightDatabaseBackup: async () => {
        order.push('preflight')
        return { ok: true }
      },
      requestCoordinatorRestart: async () => {
        const operation = await h.read()
        order.push(`restart:${stepState(operation, UPDATE_STEP_SERVER) ?? 'absent'}`)
      },
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(order).toEqual(['preflight', 'restart:running'])
    // No snapshot was made, so none is recorded beyond what planning found.
    expect((await h.read()).details?.databaseSnapshotPath).toBeUndefined()
  })

  /**
   * POD-7576. The successor's boot backup sits in the handover gap, so the old
   * server copies the database into its seed while it still serves: after the
   * free-space preflight (a full disk still refuses first) and before the
   * restart. The seed is best effort, and an attempt that does not restart
   * removes it.
   */
  it('server: seeds the boot backup after the preflight and before the restart', async () => {
    const order: string[] = []
    const discard = vi.fn()
    const h = await harness({
      machines: [],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      preflightDatabaseBackup: async () => {
        order.push('preflight')
        return { ok: true }
      },
      seedDatabaseBackup: async (target) => {
        order.push(`seed:${target.version}`)
      },
      discardDatabaseBackupSeed: discard,
      requestCoordinatorRestart: async () => {
        order.push('restart')
      },
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(order).toEqual(['preflight', `seed:${packedTarget().version}`, 'restart'])
    expect(discard).not.toHaveBeenCalled()
  })

  it('server: a seed that fails still restarts, and the boot backup copies in full', async () => {
    const atRestart: string[] = []
    const h = await harness({
      machines: [],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      seedDatabaseBackup: async () => {
        throw new Error('ENOSPC: no space left on device')
      },
      requestCoordinatorRestart: async () => {
        const operation = await h.read()
        atRestart.push(
          `${stepState(operation, UPDATE_STEP_SERVER) ?? 'absent'}:${operation.error?.code ?? 'no-error'}`,
        )
      },
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(atRestart).toEqual(['running:no-error'])
  })

  it('server: no seed when the disk is too full for the boot backup', async () => {
    const seed = vi.fn(async () => {})
    const discard = vi.fn()
    const h = await harness({
      machines: [],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      preflightDatabaseBackup: async () => ({ ok: false, detail: 'Not enough disk space' }),
      seedDatabaseBackup: seed,
      discardDatabaseBackupSeed: discard,
      requestCoordinatorRestart: async () => {},
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('failed')
    expect(seed).not.toHaveBeenCalled()
    // Whatever an earlier attempt left is removed too: no restart is coming.
    expect(discard).toHaveBeenCalled()
  })

  it('server: a refused restart removes the seed it wrote', async () => {
    const seed = vi.fn(async () => {})
    const discard = vi.fn()
    const h = await harness({
      machines: [],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      seedDatabaseBackup: seed,
      discardDatabaseBackupSeed: discard,
      requestCoordinatorRestart: async () => {
        throw new Error('supervisor refused the restart')
      },
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('failed')
    expect(seed).toHaveBeenCalledTimes(1)
    expect(discard).toHaveBeenCalled()
  })

  it('server: places the exact installed target before the preflight and restart', async () => {
    const order: string[] = []
    const h = await harness({
      machines: [],
      durableRecovery: true,
      approvedTarget: async () => packedTarget(),
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      prepareCoordinatorUpdate: async (target) => {
        order.push(`deliver:${target.version}`)
      },
      preflightDatabaseBackup: async () => {
        order.push('preflight')
        return { ok: true }
      },
      requestCoordinatorRestart: async () => {
        order.push('restart')
      },
    })

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    expect(order).toEqual(['deliver:dev+abc1234', 'preflight', 'restart'])
  })

  it('server: fails without preflight or restart when exact-target delivery fails', async () => {
    const preflight = vi.fn(async () => ({ ok: true as const }))
    const restart = vi.fn()
    const h = await harness({
      machines: [],
      durableRecovery: true,
      approvedTarget: async () => packedTarget(),
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      prepareCoordinatorUpdate: async () => {
        throw new Error('signature verification FAILED')
      },
      preflightDatabaseBackup: preflight,
      requestCoordinatorRestart: restart,
    })

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    expect((await h.read()).state).toBe('failed')
    expect((await h.read()).error?.code).toBe('download-failed')
    expect((await h.read()).error?.detail).toContain('signature verification FAILED')
    expect(preflight).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
  })

  it('server: reports missing supervisor control without claiming a download failed', async () => {
    const h = await harness({
      machines: [],
      durableRecovery: true,
      approvedTarget: async () => packedTarget(),
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      prepareCoordinatorUpdate: async () => {
        throw new Error('supervisor control endpoint missing')
      },
      preflightDatabaseBackup: async () => ({ ok: true }),
      requestCoordinatorRestart: async () => {},
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).error?.code).toBe('supervisor-control-endpoint-missing')
    expect((await h.read()).error?.message).toContain('Supervisor control endpoint missing')
  })

  it.each([
    'ENOENT',
    'ECONNREFUSED',
  ])('server: reports a supervisor socket %s without claiming a download failed', async (cause) => {
    const runtimeDir = mkdtempSync(join(tmpdir(), 'update-control-failure-'))
    const socketPath = join(runtimeDir, 'parent.sock')
    writeFileSync(
      join(runtimeDir, 'machine-update-control.json'),
      JSON.stringify({ socketPath, token: 'test-token', pid: process.pid }),
    )
    if (cause === 'ECONNREFUSED') writeFileSync(socketPath, '')
    const preflight = vi.fn(async () => ({ ok: true as const }))
    const restart = vi.fn()
    try {
      const h = await harness({
        machines: [],
        durableRecovery: true,
        approvedTarget: async () => packedTarget(),
        target: packedTarget(),
        servedWebDigest: () => WEB_DIGEST,
        prepareCoordinatorUpdate: async (_target, grant) => {
          await requestMachineUpdate(runtimeDir, '/prepare', grant)
        },
        preflightDatabaseBackup: preflight,
        requestCoordinatorRestart: restart,
      })
      await h.engine.start(UPDATE_OPERATION_KIND, h.context())
      await h.engine.whenSettled('op_1')
      const error = (await h.read()).error
      expect(error?.code).toBe('supervisor-control-unavailable')
      expect(error?.message).toContain('supervisor update control endpoint')
      expect(error?.message).not.toMatch(/download/i)
      expect(error?.detail).toContain(cause)
      expect(error?.detail).toContain(socketPath)
      expect(preflight).not.toHaveBeenCalled()
      expect(restart).not.toHaveBeenCalled()
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true })
    }
  })

  // POD-6618: the supervisor's slow-boot handover timeout, and the rollback it
  // then could not do, both reached the download default and withdrew the
  // target fleet-wide as "couldn't be downloaded" with the new version running.
  it.each([
    ['handover-timeout', 'handover-timeout'],
    ['rollback-refused-migrations', 'handover-failed'],
    ['daemon-silent', 'handover-failed'],
    ['update-failed', 'download-failed'],
  ])('server: names a supervisor verdict %s as %s', async (reasonCode, expected) => {
    const detail =
      reasonCode === 'update-failed'
        ? 'fetch failed'
        : 'rollback unavailable: this update applied migrations 20261104144533_accounts-per-user-owner — forward-fix required'
    const h = await harness({
      machines: [],
      durableRecovery: true,
      approvedTarget: async () => packedTarget(),
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      prepareCoordinatorUpdate: async () => {
        throw new SupervisorUpdateFailure(detail, reasonCode)
      },
      preflightDatabaseBackup: async () => ({ ok: true }),
      requestCoordinatorRestart: async () => {},
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const error = (await h.read()).error
    expect(error?.code).toBe(expected)
    expect(error?.detail).toContain(detail)
    if (expected !== 'download-failed') expect(error?.message).not.toMatch(/download/i)
  })

  it('server: keeps the cause in the detail without moving the failure code', async () => {
    // POD-3824. The DETAIL half is what this guards: flattening the throw back
    // to `error.message` reds it.
    //
    // The CODE half is asserted and deliberately not claimed as a guard. The one
    // code this site distinguishes comes from a `^`-anchored matcher, so no
    // cause can reach it and classifying the chain instead would leave this
    // green — stated here so nobody reads the pass as proof that the classifier
    // input is load-bearing. It is insurance against the token table being
    // unanchored later, and `refusal.test.ts` is where the table's own patterns
    // are pinned.
    const preflight = vi.fn(async () => ({ ok: true as const }))
    const restart = vi.fn()
    const h = await harness({
      machines: [],
      durableRecovery: true,
      approvedTarget: async () => packedTarget(),
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      prepareCoordinatorUpdate: async () => {
        throw new Error('signature verification FAILED', {
          cause: new Error('artifact address unreachable: https://missing.example/a.tgz'),
        })
      },
      preflightDatabaseBackup: preflight,
      requestCoordinatorRestart: restart,
    })

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    // NOT 'artifact-unreachable': the cause says so, the failure does not.
    expect((await h.read()).error?.code).toBe('download-failed')
    expect((await h.read()).error?.detail).toBe(
      'signature verification FAILED ← artifact address unreachable: https://missing.example/a.tgz',
    )
    expect(preflight).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
  })

  it('server: reports an unpublished named artifact as retry-later without restarting', async () => {
    const preflight = vi.fn(async () => ({ ok: true as const }))
    const restart = vi.fn()
    const h = await harness({
      machines: [],
      durableRecovery: true,
      approvedTarget: async () => packedTarget(),
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      prepareCoordinatorUpdate: async () => {
        throw new Error('artifact download returned 404 — not published yet; retry later')
      },
      preflightDatabaseBackup: preflight,
      requestCoordinatorRestart: restart,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).error?.code).toBe('artifact-not-published')
    expect((await h.read()).error?.message).toContain('not published yet')
    expect((await h.read()).error?.message).toContain('retry')
    expect(preflight).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
  })

  it('server: records an unreachable published artifact as permanent', async () => {
    const preflight = vi.fn(async () => ({ ok: true as const }))
    const restart = vi.fn()
    const h = await harness({
      machines: [],
      durableRecovery: true,
      approvedTarget: async () => packedTarget(),
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      prepareCoordinatorUpdate: async () => {
        throw new Error(
          'artifact address unreachable: https://missing.example/a.tgz — ECONNREFUSED',
        )
      },
      preflightDatabaseBackup: preflight,
      requestCoordinatorRestart: restart,
    })

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    expect((await h.read()).state).toBe('failed')
    expect((await h.read()).error?.code).toBe('artifact-unreachable')
    expect((await h.read()).error?.detail).toContain('https://missing.example/a.tgz')
    expect((await h.read()).error?.message).not.toMatch(/try again|connection/iu)
    expect(preflight).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
  })

  it('server: fails closed without requesting restart when the backup preflight throws', async () => {
    const restart = vi.fn()
    const h = await harness({
      machines: [],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      preflightDatabaseBackup: async () => {
        throw new Error('EACCES: permission denied, statfs')
      },
      requestCoordinatorRestart: restart,
    })

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    expect(restart).not.toHaveBeenCalled()
    expect((await h.read()).state).toBe('failed')
    expect((await h.read()).error?.message).toContain('Database backup preflight failed')
    expect((await h.read()).error?.message).toContain('EACCES')
  })

  it('server: a disk too full for the boot backup leaves the old server running', async () => {
    const restart = vi.fn()
    const h = await harness({
      machines: [],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      preflightDatabaseBackup: async () => ({
        ok: false,
        detail:
          'Not enough disk space for the pre-migration backup in /state: need ~1452000000 bytes ' +
          '(database + sidecars + 10% margin), only 500000000 bytes free.',
      }),
      requestCoordinatorRestart: restart,
    })

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    expect(restart).not.toHaveBeenCalled()
    expect((await h.read()).state).toBe('failed')
    expect((await h.read()).error?.code).toBe('preparation-failed')
    expect((await h.read()).error?.message).toContain('Database backup preflight failed')
    expect((await h.read()).error?.message).toContain('1452000000')
  })

  it('server: a machine-only plan never runs the backup preflight', async () => {
    const preflight = vi.fn(async () => ({ ok: true as const }))
    const latest = vi.fn(() => undefined)
    const h = await harness({
      machines: [machine({ id: 'vmi', version: '0.4.0' })],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
      preflightDatabaseBackup: preflight,
      latestDatabaseSnapshot: latest,
    })

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())

    expect(preflight).not.toHaveBeenCalled()
  })

  it('server: a server already on the target does not restart', async () => {
    const restart = vi.fn()
    const h = await harness({
      machines: [],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
      requestCoordinatorRestart: restart,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(restart).not.toHaveBeenCalled()
    expect((await h.read()).state).toBe('done')
  })

  it('web: rebuilds once and finishes when the served stamp catches up', async () => {
    let served = 'older99'
    const requestWebRebuild = vi.fn(() => {
      /* the builder is asynchronous; the stamp flips below */
    })
    const h = await harness({
      machines: [],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => served,
      requestWebRebuild,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_WEB)).toBe('running')
    expect(requestWebRebuild).toHaveBeenCalledTimes(1)

    // Still building: the watcher re-reads and re-arms, it does not conclude.
    await h.drain()
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_WEB)).toBe('running')

    served = WEB_DIGEST
    await h.drain()
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('done')
  })

  it('web: a failed build is a typed failure, not an indefinite wait', async () => {
    const h = await harness({
      machines: [],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => 'older99',
      requestWebRebuild: () => {},
      preparation: () => ({
        webReady: false,
        bundleReady: false,
        failureDetail: 'The website could not be rebuilt for dev+abc1234. See the server log.',
      }),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    await h.drain()
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('web-build-failed')
  })

  it('machines: a rejected machine fails the operation with a typed, named error', async () => {
    const h = await harness({
      machines: [machine({ id: 'vmi', name: 'vmi3407763' })],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'rejected',
      version: '0.4.1',
      detail: 'cannot converge: dirty-working-tree',
    })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('machine-dirty-checkout')
    expect(operation.error?.message).toContain('vmi3407763')
  })

  /**
   * A packaged daemon can be down long enough for the coordinator to replace
   * its grant before the rolled-back process reads the durable marker. The
   * marker still names grant_1; the live operation is now waiting on grant_2.
   * That exact mismatch made the terminal crash report disappear.
   *
   * The assertion is the persisted operation row a person sees, not only the
   * fleet cache: the crash must settle it as failed and leave it in history.
   */
  it('machines: a packaged crash after grant replacement remains a failed operation', async () => {
    const target = packedTarget()
    const h = await harness({
      machines: [machine({ id: 'vmi', name: 'vmi3407763' })],
      target,
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    const originalGrantId = h.sent[0]?.message.grantId
    expect(originalGrantId).toBe('grant_1')
    expect(
      await h.updates.reissueGrants('dev', undefined, {
        initiator: { kind: 'operation-retry', operationId: 'op_1', step: 'machines' },
        eligibility: 'a grant went silent and the step stalled',
      }),
    ).toEqual(['vmi'])
    expect(h.sent[1]?.message.grantId).toBe('grant_2')

    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: originalGrantId,
      targetVersion: target.version,
      state: 'rejected',
      version: '0.4.1',
      detail:
        'attempt 2 of 2 did not reach dev+abc1234 (running 0.4.1); applying again will retry it',
    })
    await createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    }).onFleetChanged()
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.state).toBe('failed')
    expect(stepState(operation, UPDATE_STEP_MACHINES)).toBe('failed')
    expect(operation.error?.code).toBe('machine-update-not-confirmed')
    expect(operation.error?.message).toContain('vmi3407763')
    expect(
      (await h.store.history(UPDATE_OPERATION_KIND)).some(
        (entry) => entry.operation?.id === operation.id,
      ),
    ).toBe(true)
  })

  /**
   * A packaged all-in-one rollback reports through its one parent-backed
   * participant before the reconnecting machine is back in the directory and
   * before the successor resolves its feed target. The terminal report must
   * survive both gaps without a duplicate server step.
   */
  it('server: settles a packaged all-in-one rollback before target resolution', async () => {
    const target = packedTarget()
    const fleet = [machine({ id: 'podium', name: 'podium' })]
    const h = await harness({
      machines: fleet,
      target,
      appVersion: '0.4.1',
      servedWebDigest: () => WEB_DIGEST,
      requestCoordinatorRestart: vi.fn(),
      serverPlacement: { kind: 'fleet', machineId: 'podium' },
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_MACHINES)).toBe('running')
    expect(stepState(await h.read(), UPDATE_STEP_SERVER)).toBeUndefined()
    h.engine.stop()

    fleet.length = 0
    const boot = await h.reboot({ seedTarget: undefined })
    await boot.engine.adoptOnBoot(
      () => ({
        appVersion: '0.4.1',
        servedWebDigest: WEB_DIGEST,
        machineDirectory: fleet,
        now: h.clock.clock.now(),
      }),
      () => boot.context(),
    )
    await boot.engine.whenSettled('op_1')
    expect(boot.updates.target('dev')).toBeUndefined()
    expect((await h.read()).state).toBe('running')
    expect(stepState(await h.read(), UPDATE_STEP_MACHINES)).toBe('running')
    expect(stepState(await h.read(), UPDATE_STEP_SERVER)).toBeUndefined()

    const bridge = createUpdateFleetBridge({
      engine: boot.engine,
      updates: boot.updates,
      now: () => h.clock.clock.now(),
    })
    boot.setTargetChanged(() => bridge.onFleetChanged())
    expect(fleet).toHaveLength(0)
    await boot.updates.onStatus(asMachineId('podium'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      targetVersion: target.version,
      state: 'stuck',
      version: '0.4.1',
      detail: `did not reach ${target.version} after 2 attempt(s); running 0.4.1, pinned to last-known-good`,
    })
    await bridge.onFleetChanged()
    expect((await h.read()).state).toBe('running')
    fleet.push(machine({ id: 'podium', name: 'podium' }))

    await boot.updates.targets.setTargetFromProducer('dev', target)
    await h.settleTargetChanges()
    await boot.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.state).toBe('failed')
    expect(stepState(operation, UPDATE_STEP_MACHINES)).toBe('failed')
    expect(stepState(operation, UPDATE_STEP_SERVER)).toBeUndefined()
    expect(operation.error?.code).toBe('machine-update-not-confirmed')
    expect(
      (await h.store.history(UPDATE_OPERATION_KIND)).some(
        (entry) => entry.operation?.id === operation.id,
      ),
    ).toBe(true)
  })

  it('machines: carries the recorded snapshot into schema-advanced failure copy', async () => {
    const snapshotPath = '/state/podium.db.backup-vupdate-0.4.1-to-0.4.2-2026-08-17'
    const h = await harness({
      machines: [machine({ id: 'vmi', name: 'vmi3407763' })],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
      latestDatabaseSnapshot: async () => snapshotPath,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'rejected',
      version: '0.4.1',
      detail: 'cannot converge: schema-advanced — target missing an applied migration',
    })
    await createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    }).onFleetChanged()
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.details?.databaseSnapshotPath).toBe(snapshotPath)
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('machine-schema-advanced')
    expect(operation.error?.message).toContain(snapshotPath)
  })

  /**
   * TRY AGAIN HAS TO BE ABLE TO CLEAR A REFUSAL (POD-2201, spec §6.2 "the
   * failure is never a dead end", §7's retry semantics).
   *
   * The panel's answer to the failure above is **Try again**, which is a NEW
   * operation — and a new operation is a new human decision. It was not one:
   * the step settled on the machine's last word before it authorized anything,
   * so `updates.start` and `updates.retry` alike failed in ten milliseconds
   * having issued zero grants and asked the machine nothing (the POD-2200 live
   * drills measured both with the grant counter). The operator was left holding
   * a button that could not work, and the only escape found on that drive was
   * publishing a different commit.
   *
   * THE GRANT COUNTER IS THE ASSERTION, not the step state: "it asked the
   * machine again" is the claim, and a step that merely stays `running` while
   * granting nobody would satisfy a weaker one.
   */
  it('machines: a new operation asks a machine that refused an earlier one again', async () => {
    const h = await harness({
      machines: [machine({ id: 'vmi', name: 'vmi3407763' })],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(h.sent).toHaveLength(1)

    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'rejected',
      version: '0.4.1',
      detail: 'cannot converge: dirty-working-tree',
    })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('failed')

    // Try again: the remainder, as its own operation (§3.2).
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_2')

    const retry = await h.read('op_2')
    expect(h.sent.map((grant) => grant.machineId)).toEqual(['vmi', 'vmi'])
    expect(retry.state).toBe('running')
    expect(stepState(retry, UPDATE_STEP_MACHINES)).toBe('running')
  })

  /**
   * …AND THE MACHINE THAT IS STILL REFUSING IS ASKED EXACTLY ONCE.
   *
   * One grant per human decision: the retry that gets refused fails like any
   * other operation, rather than the refusal being cleared by the very thing
   * that was told about it.
   */
  it('machines: refusing the retry fails it, after exactly one new grant', async () => {
    const h = await harness({
      machines: [machine({ id: 'vmi', name: 'vmi3407763' })],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    const refuse = async (grantId: string): Promise<void> => {
      await h.updates.onStatus(asMachineId('vmi'), {
        type: 'updateStatus',
        grantId,
        state: 'rejected',
        version: '0.4.1',
        detail: 'cannot converge: dirty-working-tree',
      })
      await bridge.onFleetChanged()
    }

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    await refuse('grant_1')
    await h.engine.whenSettled('op_1')

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_2')
    await refuse('grant_2')
    await h.engine.whenSettled('op_2')

    const retry = await h.read('op_2')
    expect(retry.state).toBe('failed')
    expect(retry.error?.code).toBe('machine-dirty-checkout')
    expect(h.sent).toHaveLength(2)
  })

  /**
   * THE LOOP GUARD, ARMED (POD-2105).
   *
   * The reason the fix above is per-place and not "forget every verdict on
   * every pass": the step is re-entered while it is still running, and a runner
   * that cleared indiscriminately would erase a refusal THIS operation was just
   * given and hand the machine another grant with no human involved — the hot
   * loop POD-2105's terminal guard exists to prevent, moved into the one path
   * that is allowed to grant.
   *
   * The re-entry here is a real one and not a contrivance: a deferred machine
   * reconnecting admits itself into the running step (§3.6), and the bridge
   * RETURNS on that path — the admission drives the runner, so it is the
   * runner's own settle that has to hold. `vmi`'s refusal is recorded without a
   * fleet event, which is what leaves the verdict standing when `laptop` walks
   * in with it.
   *
   * Proven able to fire: with the verdict cleared unconditionally instead of
   * per-place, the refusal is erased, the operation carries on as though it had
   * never been given one, and the wave grants the next machine.
   */
  it('machines: keeps the refusal THIS operation was given, across a re-entry', async () => {
    const fleet = [
      machine({ id: 'vmi', name: 'vmi3407763' }),
      machine({ id: 'laptop', online: false }),
    ]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(h.sent.map((grant) => grant.machineId)).toEqual(['vmi'])

    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'rejected',
      version: '0.4.1',
      detail: 'cannot converge: dirty-working-tree',
    })
    fleet[1] = machine({ id: 'laptop' })
    await createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    }).onFleetChanged()
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(h.sent.map((grant) => grant.machineId)).toEqual(['vmi'])
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('machine-dirty-checkout')
  })

  /**
   * THE SEVERE ONE: A CANCEL LEFT THE OPERATOR UNABLE TO START ANOTHER UPDATE.
   *
   * A cancel does not recall a grant already sent, so the machines that held one
   * are marked `stuck` — a terminal verdict, and by the same defect the verdict
   * decided the next operation before anyone asked the machine anything. Cancel
   * is a thing an operator is invited to do; it must not be a one-way door.
   *
   * The two service calls after the cancel are the composition root's terminal
   * transition (`relay.ts`), which the kind under test does not own and this
   * harness does not wire — spelled out here rather than mocked so the state the
   * next operation meets is the state a real cancel leaves behind.
   */
  it('machines: an operation started after a cancel asks the stuck machine again', async () => {
    const h = await harness({
      machines: [machine({ id: 'vmi', name: 'vmi3407763' })],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(h.sent).toHaveLength(1)

    expect((await h.engine.cancel('op_1')).canceled).toBe(true)
    await h.engine.whenSettled('op_1')
    h.updates.withdrawAuthorization()
    expect(
      await h.updates.releaseInFlightGrants(
        'The update was canceled while this machine was updating.',
      ),
    ).toEqual(['vmi'])

    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_2')

    expect(h.sent.map((grant) => grant.machineId)).toEqual(['vmi', 'vmi'])
    expect(stepState(await h.read('op_2'), UPDATE_STEP_MACHINES)).toBe('running')
  })

  /**
   * POD-2195's GATE, which survives the retirement of the delivery kind that
   * motivated it. It says: never tick this step towards a grant while the
   * machines it is waiting on cannot take what is published. It used to have a
   * counterpart arm — a git-capable machine granted a bare identity without
   * waiting for any package — and that arm is gone, because no machine can take
   * a bare identity any more.
   *
   * A machine that can take a feed is not handed one to refuse.
   */
  it('machines: waits for the package when no awaited machine can take the identity', async () => {
    const h = await harness({
      machines: [machine({ id: 'vmi' })],
      target: identityTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
      // The pack "succeeds" without publishing a packed descriptor — which is
      // the window this gate exists for: the step after it must not hand the
      // machine a bare identity it can only refuse.
      requestDestBundle: () => Promise.resolve(),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    await h.engine.whenSettled('op_1')

    expect(stepState(await h.read(), UPDATE_STEP_PREPARE)).toBe('done')
    expect((await h.read()).steps?.find((step) => step.id === UPDATE_STEP_MACHINES)?.detail).toBe(
      'Waiting for the update package.',
    )
    expect(h.sent).toEqual([])
  })

  it('machines: a daemon reporting the target advances the step to done', async () => {
    const fleet = [machine({ id: 'vmi' })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_MACHINES)).toBe('running')

    // The daemon reconnects on the new build: the machine DIRECTORY is the proof.
    fleet[0] = machine({ id: 'vmi', version: 'dev+abc1234' })
    await createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    }).onFleetChanged()
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('done')
  })
})

// ───────────────────── §3.4 the kill-and-adopt drill ─────────────────

describe('surviving the coordinator restart', () => {
  /**
   * THE ACCEPTANCE DRILL. An operation is started, the server step is marked
   * running, the engine driving it is torn down as the process would be, and a
   * NEW engine over the same store adopts it against successor reality.
   */
  async function killAfterServerStep(appVersion: string) {
    const h = await harness({
      machines: [],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      requestCoordinatorRestart: async () => {},
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_SERVER)).toBe('running')
    // The process ends here. Nothing in memory survives; the row does.
    h.engine.stop()

    const successor = h.successor()
    await successor.adoptOnBoot(
      () => ({
        appVersion,
        servedWebDigest: WEB_DIGEST,
        machineDirectory: [] as WaveMachine[],
        now: h.clock.clock.now(),
      }),
      () => h.context(),
    )
    await successor.whenSettled('op_1')
    return await h.read()
  }

  it('resumes and completes when the successor is at the target', async () => {
    const operation = await killAfterServerStep('dev+abc1234')
    expect(stepState(operation, UPDATE_STEP_SERVER)).toBe('done')
    expect(operation.state).toBe('done')
  })

  it('fails with server-did-not-reach-target when the successor is not', async () => {
    const operation = await killAfterServerStep('0.4.1')
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('server-did-not-reach-target')
  })

  it('adopts across a restart that happened mid-wave and finishes the wave', async () => {
    const fleet = [machine({ id: 'vmi' })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    h.engine.stop()

    fleet[0] = machine({ id: 'vmi', version: 'dev+abc1234' })
    const successor = h.successor()
    await successor.adoptOnBoot(
      () => ({
        appVersion: 'dev+abc1234',
        servedWebDigest: WEB_DIGEST,
        machineDirectory: fleet,
        now: h.clock.clock.now(),
      }),
      () => h.context(),
    )
    await successor.whenSettled('op_1')
    expect((await h.read()).state).toBe('done')
  })

  /** Simulate parent self-handover while retaining the same fleet operation. */
  async function restartAllInOneAt(appVersion: string) {
    const h = await harness({
      machines: [machine({ id: 'macbook', presenceSource: 'supervisor', deliveryCaps: FEED_CAPS })],
      serverPlacement: { kind: 'fleet', machineId: 'macbook' },
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('running')
    // The grant swapped the payload and asked the parent to self-handover.
    h.engine.stop()

    const successor = h.successor()
    await successor.adoptOnBoot(
      () => ({
        appVersion,
        servedWebDigest: WEB_DIGEST,
        machineDirectory: [
          machine({
            id: 'macbook',
            presenceSource: 'supervisor',
            deliveryCaps: FEED_CAPS,
            version: appVersion,
          }),
        ],
        now: h.clock.clock.now(),
      }),
      () => h.context(),
    )
    await successor.whenSettled('op_1')
    return await h.read()
  }

  it('completes the all-in-one machine step when the parent came back at the target', async () => {
    const operation = await restartAllInOneAt('dev+abc1234')
    expect(operation.state).toBe('done')
    expect(operation.awaiting ?? []).toEqual([])
  })

  /**
   * The shell restarted without installing (a crash, a declined dialog, a
   * failed swap). Answering the ask here would tell the user an update they
   * never got had been applied, and the panel would stop offering the one
   * button that could still finish it.
   */
  it('keeps the machine step running when the parent came back on the old version', async () => {
    const operation = await restartAllInOneAt('0.4.1')
    expect(operation.state).toBe('running')
    expect(operation.awaiting?.find((ask) => ask.id === DESKTOP_INSTALL_ASK)).toBeUndefined()
  })

  /**
   * THE WINDOW THE OTHER DRILLS STEP OVER (POD-2167).
   *
   * Every case above hands the successor a machine that is already at the
   * target — so the wave has nothing left to do and adoption looks complete.
   * The real boot is not like that: `adoptOnBoot` is awaited BEFORE the daemon
   * gateway listens (`server.ts`), so the resumed `machines` step runs its
   * `ensure()` against a fleet in which every machine is offline. It grants
   * nobody, answers `running`, and the daemons arrive seconds later.
   *
   * Until now nothing carried that arrival back into the step. The reconnect
   * reached the bridge, which recorded progress and re-armed a deadline, and the
   * wave sat at zero grants for its whole ten-minute silence budget — the STALL
   * RETRY was what issued the first grant. An update resumed, but not restarted.
   */
  it('re-drives the wave when the daemons reconnect, instead of waiting out the stall', async () => {
    const fleet = [machine({ id: 'vmi', name: 'vmi3407763' })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(h.sent).toHaveLength(1)
    h.engine.stop()

    // The wave had been running a while when the coordinator went down — long
    // enough that the places carry stamps older than the whole silence budget.
    // A successor judged on those would stall the instant it resumed, on the
    // predecessor's silence rather than on any of its own.
    h.clock.advance((UPDATE_STEP_DEADLINES[UPDATE_STEP_MACHINES]?.silenceMs ?? 0) + 60_000)

    // The coordinator restarts. The daemon gateway is not listening yet, so the
    // machine directory this boot reads says everyone is unreachable.
    fleet[0] = machine({ id: 'vmi', name: 'vmi3407763', online: false })
    const boot = await h.reboot()
    const sentBefore = h.sent.length
    await boot.engine.adoptOnBoot(
      () => ({
        appVersion: 'dev+abc1234',
        servedWebDigest: WEB_DIGEST,
        machineDirectory: fleet,
        now: h.clock.clock.now(),
      }),
      () => boot.context(),
    )
    await boot.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_MACHINES)).toBe('running')
    expect(h.sent).toHaveLength(sentBefore)

    // …and now the daemon reconnects, well inside the silence budget.
    const bridge = createUpdateFleetBridge({
      engine: boot.engine,
      updates: boot.updates,
      now: () => h.clock.clock.now(),
    })
    h.clock.advance(3_000)
    fleet[0] = machine({ id: 'vmi', name: 'vmi3407763' })
    await bridge.onFleetChanged()
    await boot.engine.whenSettled('op_1')

    // A grant, three seconds after the reconnect — not ten minutes after it.
    expect(h.sent.length).toBeGreaterThan(sentBefore)
    expect(h.sent.at(-1)?.machineId).toBe('vmi')
    expect((await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)?.stalls ?? 0).toBe(0)
  })

  /**
   * THE OTHER HALF OF POD-2227, WHERE A PERSON CAN SEE IT.
   *
   * A source coordinator with a paired machine and no configured address knows
   * exactly what is wrong. It wrote it to its own log, packed the tarball
   * anyway, reported "The update package is ready." and left the `machines`
   * step on "Waiting for the update package." with nothing to click. §6.2 says
   * a failure is never a dead end; §7 says it names itself and the next action.
   */
  it('fails the update with the configuration remedy instead of waiting for a package', async () => {
    const h = await harness({
      machines: [machine({ id: 'vmi' })],
      servedWebDigest: () => WEB_DIGEST,
      appVersion: 'dev+abc1234',
      requestDestBundle: () =>
        Promise.reject(
          new DevBundleUnavailableError(
            'development artifact publishing requires PODIUM_DEV_ARTIFACT_BASE_URL or ' +
              'config.publicUrl while remote update consumers are registered',
            ARTIFACT_ORIGIN_UNCONFIGURED_REASON,
          ),
        ),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    await h.drain()
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(stepState(operation, UPDATE_STEP_PREPARE)).toBe('failed')
    expect(operation.state).toBe('failed')
    // The remedy is in the sentence the panel shows, not only in the log.
    expect(operation.error?.message).toMatch(/Public URL/)
    expect(operation.error?.message).toMatch(/PODIUM_DEV_ARTIFACT_BASE_URL/)
    // It gave up rather than granting anything it could not deliver.
    expect(h.sent).toHaveLength(0)
  })

  /**
   * THE DEADLOCK THIS EPIC'S CENTRAL CLAIM WAS HIDING (POD-2228).
   *
   * Adoption across a restart is proven; what was not proven is that an adopted
   * operation can still be COMPLETED. The successor's `targets` map is empty, so
   * when the resumed `prepare` finished its pack and the publisher offered the
   * tarball, single-flight read that publication as a rival version and queued
   * it. The `machines` step then waited for a package this very process was
   * holding back, forever, and no other version could be published on the
   * channel until a human cancelled the operation.
   *
   * Measured live on 2026-08-17: `/version` served `dev+a094223` with its full
   * bundle while `updates.fleet` reported `targetVersion: null`, and cancelling
   * the operation published it instantly with nothing else changed.
   */
  it('completes an operation adopted across a restart, package and all', async () => {
    const fleet = [machine({ id: 'vmi' })]
    // The publisher republishes into whichever process is alive — which is the
    // whole point: after the restart that is the successor, with no memory.
    let publisher: UpdatesService | undefined
    const packed = packedTarget()
    const h = await harness({
      machines: fleet,
      servedWebDigest: () => WEB_DIGEST,
      appVersion: 'dev+abc1234',
      requestDestBundle: async () => {
        await publisher?.targets.setTargetFromProducer('dev', packed)
      },
    })
    publisher = h.updates
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    expect((await h.read()).steps?.map((step) => step.id)).toContain(UPDATE_STEP_PREPARE)

    // Down mid-update, before the pack was published.
    h.engine.stop()
    const sentBefore = h.sent.length

    const boot = await h.reboot({ seedTarget: undefined })
    publisher = boot.updates
    await boot.engine.adoptOnBoot(
      () => ({
        appVersion: 'dev+abc1234',
        servedWebDigest: WEB_DIGEST,
        machineDirectory: fleet,
        now: h.clock.clock.now(),
      }),
      () => boot.context(),
    )
    await boot.engine.whenSettled('op_1')
    await h.drain()
    await boot.engine.whenSettled('op_1')

    // The package the adopted operation was waiting for is PUBLISHED, not
    // parked behind it…
    expect(boot.updates.target('dev')?.artifacts.headless).toBeDefined()
    expect(boot.updates.targets.nextTarget('dev')).toBeUndefined()
    // …the step it was blocking got its grant…
    expect(stepState(await h.read(), UPDATE_STEP_PREPARE)).toBe('done')
    expect(h.sent.length).toBeGreaterThan(sentBefore)
    // …and it is not still saying it has nothing to hand anyone.
    expect((await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)?.detail).not.toBe(
      'Waiting for the update package.',
    )
  })
})

// ────────────────── §3.2 single-flight and nextTarget ────────────────

describe('a version published mid-operation', () => {
  function service(active: () => boolean, deliveringVersion?: () => string | undefined) {
    const sent: string[] = []
    const updates = updatesWithTargets({
      machines: async () => [machine({ id: 'vmi' })],
      send: (machineId) => sent.push(machineId),
      now: () => 0,
      nextGrantId: () => 'grant_1',
      concurrency: 3,
      fleetChannel: () => 'dev',
      exclusiveOperationActive: async () => active(),
      ...(deliveringVersion
        ? {
            exclusiveOperationVersion: async (channel: UpdateChannel) =>
              channel === 'dev' ? deliveringVersion() : undefined,
          }
        : {}),
    })
    return { updates, sent }
  }

  it('queues a NEW version instead of mutating the running wave', async () => {
    let running = false
    const { updates } = service(() => running)
    await updates.targets.setTargetFromProducer('dev', devTarget({ version: '0.4.3' }))
    expect(updates.target('dev')?.version).toBe('0.4.3')

    await updates.authorize('dev')
    running = true
    await updates.targets.setTargetFromProducer('dev', devTarget({ version: '0.4.4' }))
    // The running wave is untouched…
    expect(updates.target('dev')?.version).toBe('0.4.3')
    // …and the newcomer is waiting its turn, visibly.
    expect(updates.targets.nextTarget('dev')?.version).toBe('0.4.4')
  })

  it('publishes the queued version when the operation terminates, as an OFFER', async () => {
    let running = false
    const { updates, sent } = service(() => running)
    await updates.targets.setTargetFromProducer('dev', devTarget({ version: '0.4.3' }))
    await updates.authorize('dev')
    const grantsBefore = sent.length

    running = true
    await updates.targets.setTargetFromProducer('dev', devTarget({ version: '0.4.4' }))
    running = false
    expect(await updates.targets.publishNextTargets()).toEqual(['dev'])

    expect(updates.target('dev')?.version).toBe('0.4.4')
    expect(updates.targets.nextTarget('dev')).toBeUndefined()
    // An offer, not an operation: nothing was granted by the publication.
    expect(sent.length).toBe(grantsBefore)
  })

  /**
   * The one publication that must NOT be queued: the development identity
   * acquiring the tarball it is about to deliver. It is the SAME version, and
   * the running operation is waiting for exactly those bytes.
   */
  it('lets the same version gain its packed artifact mid-operation', async () => {
    let running = false
    const { updates } = service(() => running)
    await updates.targets.setTargetFromProducer('dev', devTarget())
    running = true
    await updates.targets.setTargetFromProducer('dev', packedTarget())
    expect(updates.target('dev')?.artifacts.headless).toBeDefined()
    expect(updates.targets.nextTarget('dev')).toBeUndefined()
  })

  /**
   * THE SAME PUBLICATION, AFTER A RESTART (POD-2228).
   *
   * The test above is the whole of what the guard could recognise: it matched
   * the arriving version against the target already in memory. A successor
   * process has no such memory — `targets` is empty — so the operation it just
   * adopted was starved of the very bytes it was waiting for, and the channel
   * was blocked for everyone else until a human cancelled it. The operation
   * knows the version it is delivering; that is the fact the guard must ask.
   */
  it('lets an ADOPTED operation gain its packed artifact with nothing in memory', async () => {
    const { updates } = service(
      () => true,
      () => 'dev+abc1234',
    )
    expect(updates.target('dev')).toBeUndefined()
    await updates.targets.setTargetFromProducer('dev', packedTarget())
    expect(updates.target('dev')?.artifacts.headless).toBeDefined()
    expect(updates.targets.nextTarget('dev')).toBeUndefined()
  })

  /** …and a version the running operation is NOT delivering is still queued. */
  it('still queues a version the running operation is not delivering', async () => {
    const { updates } = service(
      () => true,
      () => 'dev+abc1234',
    )
    await updates.targets.setTargetFromProducer('dev', devTarget({ version: '0.4.4' }))
    expect(updates.target('dev')).toBeUndefined()
    expect(updates.targets.nextTarget('dev')?.version).toBe('0.4.4')
  })

  /**
   * THE DELETED BEHAVIOUR (spec §10.2). Re-publishing a descriptor used to also
   * tick an authorized wave, which made publishing a way to start granting.
   * Sequencing belongs to the operation now.
   */
  it('does not grant anything just because a descriptor was re-published', async () => {
    const { updates, sent } = service(() => false)
    await updates.targets.setTargetFromProducer('dev', devTarget())
    await updates.markAuthorized('dev')
    const before = sent.length
    await updates.targets.setTargetFromProducer('dev', packedTarget())
    expect(sent.length).toBe(before)
  })

  it('drops a queued version for a channel that can no longer advertise one', async () => {
    const { updates } = service(() => true)
    await updates.targets.setTargetFromProducer('dev', devTarget({ version: '0.4.3' }))
    await updates.targets.setTargetFromProducer('dev', devTarget({ version: '0.4.4' }))
    expect(updates.targets.nextTarget('dev')).toBeDefined()
    await updates.targets.setTargetUnavailable('dev', 'nothing published for this commit')
    expect(updates.targets.nextTarget('dev')).toBeUndefined()
  })
})

describe('the fleet bridge', () => {
  it('is silent when no update operation is running', async () => {
    const h = await harness()
    const recordProgress = vi.fn(() => Promise.resolve())
    const admitDeferred = vi.fn(() => Promise.resolve())
    await createUpdateFleetBridge({
      engine: {
        active: async () => undefined,
        recordProgress,
        admitDeferred,
        recordDeferred: () => Promise.resolve(),
        history: async () => [],
        reensure: () => Promise.resolve(),
        recordDetails: () => undefined,
      },
      updates: h.updates,
    }).onFleetChanged()
    expect(recordProgress).not.toHaveBeenCalled()
    expect(admitDeferred).not.toHaveBeenCalled()
  })

  it('stamps the heartbeat on every accepted fleet event', async () => {
    const h = await harness({
      machines: [machine({ id: 'vmi' })],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const before = (await h.read()).steps?.find(
      (s) => s.id === UPDATE_STEP_MACHINES,
    )?.lastProgressAt

    h.clock.advance(1_000)
    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'downloading',
      version: '0.4.1',
    })
    await createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    }).onFleetChanged()
    await h.engine.whenSettled('op_1')

    const step = (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)
    expect(step?.lastProgressAt).toBeGreaterThan(before ?? 0)
    expect(step?.places?.[0]).toMatchObject({ id: 'vmi', state: 'downloading' })
  })

  /**
   * §3.6, THE MID-OPERATION RECONNECT. A machine that was asleep at plan time is
   * `deferred` — the operation's honest note that it is not waiting for it. If
   * it wakes up while its own step is STILL RUNNING, that note stops being true,
   * and it has to stop being true in one move: a place in neither list is
   * invisible, and a place in both is counted twice by everyone reading the
   * operation.
   */
  it('admits a deferred machine that reconnects while the wave is still running', async () => {
    const fleet = [machine({ id: 'vmi' }), machine({ id: 'laptop', online: false })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).deferred).toEqual([{ id: 'laptop', name: 'laptop', reason: 'offline' }])

    fleet[1] = machine({ id: 'laptop' })
    await createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    }).onFleetChanged()
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.deferred).toEqual([])
    const step = operation.steps?.find((s) => s.id === UPDATE_STEP_MACHINES)
    expect(step?.places?.map((place) => place.id)).toEqual(['vmi', 'laptop'])
    expect(step?.progress).toEqual({ done: 0, total: 2 })
  })

  /**
   * …AND SOMETHING ACTUALLY ACTS ON IT (POD-2187).
   *
   * The case above asserts the place appears, which was the half that worked.
   * The missing half is this one, and it is the whole point of admitting a
   * machine at all: `machinesRunner.ensure` is the only thing in the system that
   * hands out a grant, and nothing on the admission path used to re-enter it.
   * The step then had a place it was counting and had asked nothing of.
   *
   * THREE MACHINES, not two, and that is the review's scenario rather than a
   * bigger version of it: the canary must already be PROVED when the laptop
   * wakes, or `planWave` is refusing to widen for its own good reason and the
   * missing drive is invisible behind it. So `vmi` converges first, `vps` is
   * still going — which is what keeps the step running — and the laptop arrives
   * into a wave that has room for it.
   *
   * NO CLOCK IS MOVED HERE, deliberately. The old code did eventually grant the
   * laptop — ten minutes later, when the step's silence budget stalled it and
   * the stall retry called `ensure()`. That is the defect stated exactly: a
   * "stalled" step shown to an operator for ten minutes for nothing, and the
   * operation's ONE permitted stall spent, so the next genuine silence failed
   * the update outright. Asserting the grant against an unmoved clock is what
   * separates "granted at admission" from "granted by the stall".
   */
  it('grants the machine it just admitted, instead of waiting out the silence budget', async () => {
    const fleet = [
      machine({ id: 'vmi' }),
      machine({ id: 'vps' }),
      machine({ id: 'laptop', online: false }),
    ]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(h.sent.map((grant) => grant.machineId)).toEqual(['vmi'])

    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    fleet[0] = machine({ id: 'vmi', version: 'dev+abc1234' })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')
    expect(h.sent.map((grant) => grant.machineId)).toEqual(['vmi', 'vps'])
    expect(stepState(await h.read(), UPDATE_STEP_MACHINES)).toBe('running')
    const before = h.clock.clock.now()

    fleet[2] = machine({ id: 'laptop' })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')

    expect(h.sent.map((grant) => grant.machineId)).toEqual(['vmi', 'vps', 'laptop'])
    expect(h.clock.clock.now()).toBe(before)
    const step = (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)
    // The place the panel names is a place with a grant against it, not one
    // still `pending` because its turn never came.
    expect(step?.places?.find((place) => place.id === 'laptop')?.state).not.toBe('pending')
    expect(step?.state).toBe('running')
  })

  /**
   * …and the other half of the same sentence: once the wave is over it stays
   * deferred, because the operation is no longer the thing that would carry it.
   * The standing reconciler is, and that is the honest outcome rather than a
   * fallback.
   */
  it('leaves a machine deferred when it reconnects after the wave finished', async () => {
    const fleet = [machine({ id: 'vmi' }), machine({ id: 'laptop', online: false })]
    // A server step AFTER the wave, so the operation is still RUNNING when the
    // laptop wakes up: that is what puts the finished-STEP guard under test
    // rather than the terminal-OPERATION one, which would refuse for a reason
    // this case is not about.
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      requestCoordinatorRestart: vi.fn(),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    // `vmi` arrives, which is the whole of the planned wave.
    fleet[0] = machine({ id: 'vmi', version: 'dev+abc1234' })
    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_MACHINES)).toBe('done')
    expect((await h.read()).state).toBe('running')

    fleet[1] = machine({ id: 'laptop' })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')

    expect((await h.read()).deferred).toEqual([{ id: 'laptop', name: 'laptop', reason: 'offline' }])
  })

  /** A reconnected supervisor resumes owning its deferred fleet payload. */
  it('admits a reconnected machine after supervisor presence returns', async () => {
    const fleet = [machine({ id: 'vmi' }), machine({ id: 'laptop', online: false })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    fleet[1] = machine({
      id: 'laptop',
      presenceSource: 'supervisor',
      deliveryCaps: FEED_CAPS,
    })
    await createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    }).onFleetChanged()
    await h.engine.whenSettled('op_1')

    expect((await h.read()).deferred).toEqual([])
    const step = (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)
    expect(step?.places?.map((place) => place.id)).toEqual(['vmi', 'laptop'])
  })
  /**
   * MIXED FLEET, ONE MACHINE ASLEEP (POD-3040).
   *
   * Publication no longer waits on the sleeping machine, so this is the shape
   * every dev release now lands in: the online machines are waved, the offline
   * one is deferred with its own reason, and the operation's outcome is a
   * statement about the machines it actually addressed.
   */
  it('waves the online machines and defers the sleeping one without holding the operation open', async () => {
    const fleet = [machine({ id: 'vmi' }), machine({ id: 'laptop', online: false })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      requestCoordinatorRestart: vi.fn(),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    const step = (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)
    expect(step?.places?.map((place) => place.id)).toEqual(['vmi'])
    expect((await h.read()).deferred).toEqual([{ id: 'laptop', name: 'laptop', reason: 'offline' }])
  })

  /**
   * …AND AN ONLINE MACHINE WHOSE ROUTE FAILS FAILS ONLY ITSELF, with the
   * diagnostic it always had. The sleeping machine is not blamed for it and
   * stays deferred: it was never asked.
   */
  it('fails the machine whose artifact route failed, naming it, and leaves the deferred one alone', async () => {
    const fleet = [
      machine({ id: 'vmi', name: 'vmi3407763' }),
      machine({ id: 'laptop', online: false }),
    ]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      requestCoordinatorRestart: vi.fn(),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'stuck',
      version: '0.4.1',
      detail: 'artifact address unreachable: https://source.test/a.tgz — ECONNREFUSED',
    })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('artifact-unreachable')
    expect(operation.error?.detail).toContain('https://source.test/a.tgz')
    // The offline machine is neither blamed nor silently swept into the failure.
    expect(operation.error?.places ?? []).not.toContain('laptop')
    expect(operation.deferred).toEqual([{ id: 'laptop', name: 'laptop', reason: 'offline' }])
  })

  /**
   * RETENTION IS FINITE, SO A DEFERRED TARGET CAN SIMPLY BE GONE (POD-3040).
   *
   * The machine slept through a newer publish and the sweep reclaimed the
   * tarballs of the release this operation planned. Admitting it now would
   * grant it whatever is published TODAY while every arrival check here is
   * fenced to this operation's version — bytes for another version, counted as
   * nothing. It is told instead, and converges on the current target as
   * ordinary work.
   */
  it('tells a deferred machine its target was superseded rather than granting it another version', async () => {
    const fleet = [machine({ id: 'laptop' })]
    const h = await harness({ machines: fleet, target: packedTarget() })
    const operation = {
      id: 'op_1',
      kind: UPDATE_OPERATION_KIND,
      state: 'running',
      deferred: [{ id: 'laptop', name: 'laptop', reason: 'offline' }],
    } as Operation
    const details = { target: packedTarget(), channel: 'dev' as const }

    // Reconnected, eligible, and it WOULD have been admitted a moment ago.
    expect(await admissibleDeferredPlaces(operation, details, h.updates)).toEqual([
      { id: 'laptop', name: 'laptop', state: 'pending' },
    ])

    // A newer release is published while it was away, and retention will sweep
    // the one this operation planned.
    await h.updates.targets.setTargetFromProducer('dev', {
      ...packedTarget(),
      version: 'dev+def5678',
    })

    expect(await admissibleDeferredPlaces(operation, details, h.updates)).toEqual([])
    expect(supersededDeferredPlaces(operation, details, h.updates)).toEqual([
      { id: 'laptop', name: 'laptop', reason: 'target-superseded' },
    ])
  })

  it('restates a superseded deferred reason once, not on every fleet event', async () => {
    const h = await harness({ machines: [machine({ id: 'laptop' })], target: packedTarget() })
    const details = { target: packedTarget(), channel: 'dev' as const }
    await h.updates.targets.setTargetFromProducer('dev', {
      ...packedTarget(),
      version: 'dev+def5678',
    })
    const restated = {
      id: 'op_1',
      kind: UPDATE_OPERATION_KIND,
      state: 'running',
      deferred: [{ id: 'laptop', name: 'laptop', reason: 'target-superseded' }],
    } as Operation

    expect(supersededDeferredPlaces(restated, details, h.updates)).toBeUndefined()
  })

  /**
   * THE ALL-OFFLINE FLEET, END TO END (POD-3040) — and it is the common shape,
   * not an edge one.
   *
   * Every behind machine asleep plans NO wave at all: `planUpdateOperation`
   * puts them all in `deferred` and creates no machines step, so the operation
   * is terminal within a tick. Its promise — "laptop will update when it
   * reconnects" — then outlives it by days. When a newer release supersedes the
   * one it was made against, that sentence is simply false, and the operation
   * nothing is driving any more is exactly the thing that cannot correct it on
   * its own. The target change is what corrects it.
   */
  it('settles a failed update without deadlocking its target notification', async () => {
    // Keep the lane timeout: migrating this real database fixture can itself
    // exceed two seconds on an agent VM, before the deadlock check begins.
    const h = await harness({
      machines: [machine({ id: 'online' }), machine({ id: 'laptop', online: false })],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      observeOperationChanges: true,
    })
    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    h.setTargetChanged(() => bridge.onTargetChanged())
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    // Failure withdraws the target while holding this operation's serial queue.
    // Restating its offline promise must queue behind it without being awaited.
    await h.engine.recordProgress('op_1', UPDATE_STEP_MACHINES, {
      state: 'failed',
      error: { code: 'download-failed', message: 'artifact download timed out' },
    })
    await h.settleTargetChanges()
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('failed')
    expect((await h.read()).deferred).toEqual([
      { id: 'laptop', name: 'laptop', reason: 'target-unavailable' },
    ])

    // The next build's feed refresh must not inherit the blocked old queue.
    await h.updates.targets.setTargetFromProducer('dev', {
      ...packedTarget(),
      version: 'dev+def5678',
    })
    await h.settleTargetChanges()
    expect(h.updates.target('dev')?.version).toBe('dev+def5678')
  })

  it('restates an all-offline update promise once a newer target supersedes it', async () => {
    const fleet = [machine({ id: 'laptop', online: false })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    // No wave, no steps, already finished — with the promise standing.
    expect((await h.read()).steps ?? []).toEqual([])
    expect((await h.read()).state).toBe('done')
    expect((await h.read()).deferred).toEqual([{ id: 'laptop', name: 'laptop', reason: 'offline' }])
    const finishedAt = (await h.read()).finishedAt

    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    h.setTargetChanged(() => bridge.onTargetChanged())

    // Retention will sweep this operation's tarballs under the ordinary window.
    await h.updates.targets.setTargetFromProducer('dev', {
      ...packedTarget(),
      version: 'dev+def5678',
    })
    await h.settleTargetChanges()
    await h.engine.whenSettled('op_1')

    expect((await h.read()).deferred).toEqual([
      { id: 'laptop', name: 'laptop', reason: 'target-superseded' },
    ])
    // Restating a note is not reanimating an operation.
    expect((await h.read()).state).toBe('done')
    expect((await h.read()).finishedAt).toBe(finishedAt)
    expect((await h.read()).steps ?? []).toEqual([])

    // …and when it finally wakes, nothing grants it the old target under this
    // operation's name. The ordinary reconciler owns it from here.
    fleet[0] = machine({ id: 'laptop' })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')
    expect(h.sent).toEqual([])
    expect((await h.read()).deferred).toEqual([
      { id: 'laptop', name: 'laptop', reason: 'target-superseded' },
    ])
  })

  /**
   * THE STALE PROMISE IS ON THE OLDER ROW (POD-3040).
   *
   * A deferred promise belongs to the operation that made it, and operations
   * keep happening. An all-offline update finishes owing the laptop a sentence;
   * a second update then runs on the machines that were awake and finishes
   * owing nobody anything. Looking only at the newest — or only at the active —
   * row finds that second operation, has nothing to correct, and leaves the
   * first still promising a release that no longer exists.
   */
  it('restates a stale promise on an older retained operation, not just the newest', async () => {
    const fleet = [machine({ id: 'laptop', online: false })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })

    // op_1: every behind machine asleep. No wave, terminal, promise standing.
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read('op_1')).deferred).toEqual([
      { id: 'laptop', name: 'laptop', reason: 'offline' },
    ])

    // op_2: a later update with nothing to defer, which is what a naive
    // "newest operation" reader would find and pass over.
    fleet.length = 0
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_2')
    const untouched = await h.read('op_2')
    expect(untouched.deferred).toEqual([])
    expect((await h.engine.history(UPDATE_OPERATION_KIND, 1))[0]?.id).toBe('op_2')

    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    h.setTargetChanged(() => bridge.onTargetChanged())

    h.clock.advance(5_000)
    await h.updates.targets.setTargetFromProducer('dev', {
      ...packedTarget(),
      version: 'dev+def5678',
    })
    await h.settleTargetChanges()
    await h.engine.whenSettled('op_1')
    await h.engine.whenSettled('op_2')

    // The older row is corrected…
    expect((await h.read('op_1')).deferred).toEqual([
      { id: 'laptop', name: 'laptop', reason: 'target-superseded' },
    ])
    expect((await h.read('op_1')).state).toBe('done')

    // …and the row with nothing to promise is not written at all.
    expect(await h.read('op_2')).toEqual(untouched)
  })

  it('restates the same promise as unavailable when the channel is withdrawn instead', async () => {
    const fleet = [machine({ id: 'laptop', online: false })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect((await h.read()).deferred).toEqual([{ id: 'laptop', name: 'laptop', reason: 'offline' }])

    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    h.setTargetChanged(() => bridge.onTargetChanged())

    await h.updates.targets.setTargetUnavailable('dev', 'the source checkout moved')
    await h.settleTargetChanges()
    await h.engine.whenSettled('op_1')

    expect((await h.read()).deferred).toEqual([
      { id: 'laptop', name: 'laptop', reason: 'target-unavailable' },
    ])
    expect((await h.read()).state).toBe('done')
  })

  it("leaves the promise alone while the operation's own target is still the published one", async () => {
    const fleet = [machine({ id: 'laptop', online: false })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    h.setTargetChanged(() => bridge.onTargetChanged())

    // A re-resolve of the SAME version also fires the target hook. The machine
    // really will update when it reconnects, so the note must not be touched.
    await h.updates.targets.setTargetFromProducer('dev', packedTarget())
    await h.settleTargetChanges()
    await h.engine.whenSettled('op_1')

    expect((await h.read()).deferred).toEqual([{ id: 'laptop', name: 'laptop', reason: 'offline' }])
  })

  it('refuses to admit a deferred place while the channel is offering nothing', async () => {
    const fleet = [machine({ id: 'laptop' })]
    const h = await harness({ machines: fleet, target: packedTarget() })
    const operation = {
      id: 'op_1',
      kind: UPDATE_OPERATION_KIND,
      state: 'running',
      deferred: [{ id: 'laptop', name: 'laptop', reason: 'offline' }],
    } as Operation
    const details = { target: packedTarget(), channel: 'dev' as const }

    await h.updates.targets.setTargetUnavailable('dev', 'the source checkout moved')

    expect(await admissibleDeferredPlaces(operation, details, h.updates)).toEqual([])
    expect(supersededDeferredPlaces(operation, details, h.updates)).toEqual([
      { id: 'laptop', name: 'laptop', reason: 'target-unavailable' },
    ])
  })

  it('does not re-admit a source checkout from a persisted deferred place', async () => {
    const fleet = [machine({ id: 'source', installKind: 'source' })]
    const h = await harness({ machines: fleet })
    const operation = {
      id: 'op_1',
      kind: UPDATE_OPERATION_KIND,
      state: 'running',
      deferred: [{ id: 'source', name: 'source', reason: 'offline' }],
    } as Operation

    expect(
      await admissibleDeferredPlaces(operation, { target: devTarget(), channel: 'dev' }, h.updates),
    ).toEqual([])
  })

  /**
   * A target identity with no delivery descriptor does not filter any machine.
   * The supervisor's empty capability list is irrelevant when the target itself
   * has no machine delivery descriptor to select.
   */
  it('admits a supervisor when a target offers no delivery filter yet', async () => {
    const fleet = [machine({ id: 'laptop', presenceSource: 'supervisor', deliveryCaps: [] })]
    const h = await harness({ machines: fleet })
    const operation = {
      id: 'op_1',
      kind: UPDATE_OPERATION_KIND,
      state: 'running',
      deferred: [{ id: 'laptop', name: 'laptop', reason: 'offline' }],
    } as Operation

    expect(offeredDeliveries(devTarget())).toEqual([])
    expect(
      await admissibleDeferredPlaces(operation, { target: devTarget(), channel: 'dev' }, h.updates),
    ).toEqual([{ id: 'laptop', name: 'laptop', state: 'pending' }])
  })
})

describe('§3.2 the cancel boundary', () => {
  it('allows cancel while the wave is the step in flight', async () => {
    const h = await harness({ target: packedTarget(), servedWebDigest: () => WEB_DIGEST })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_MACHINES)).toBe('running')
    expect(await h.engine.cancel('op_1')).toMatchObject({ canceled: true })
  })

  it('refuses cancel from the server swap onward', async () => {
    const h = await harness({
      machines: [],
      target: packedTarget(),
      servedWebDigest: () => WEB_DIGEST,
      requestCoordinatorRestart: async () => {},
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_SERVER)).toBe('running')
    expect(await h.engine.cancel('op_1')).toMatchObject({
      canceled: false,
      refused: 'irreversible',
      step: UPDATE_STEP_SERVER,
    })
  })
})

describe('the exclusion group', () => {
  it('is the one a server move will join, not one per kind', async () => {
    expect(updateOperationKind().exclusionGroup).toBe(LIFECYCLE_EXCLUSION_GROUP)
    expect(LIFECYCLE_EXCLUSION_GROUP).toBe('lifecycle')
  })
})

// ──────────────────── §3.3 liveness (POD-2101) ────────────────────

/**
 * ONE TABLE, AND IT HAS TO NEST. Every number below belongs to a different
 * process — a daemon's download timeout, its git budget, this server's step
 * deadlines — and the only thing that keeps them coherent is that somebody
 * asserts the order they have to be in.
 */
describe('the budgets nest', () => {
  const machines = UPDATE_STEP_DEADLINES[UPDATE_STEP_MACHINES]
  const prepare = UPDATE_STEP_DEADLINES[UPDATE_STEP_PREPARE]
  const web = UPDATE_STEP_DEADLINES[UPDATE_STEP_WEB]
  const server = UPDATE_STEP_DEADLINES[UPDATE_STEP_SERVER]

  it('lets a daemon fail on its OWN deadline before the coordinator gives up on it', async () => {
    // Otherwise the machine's real reason — a dead remote, a refused checkout —
    // is replaced by the coordinator's guess that it went quiet.
    expect(UPDATE_BUDGETS.downloadStallTimeoutMs).toBeLessThan(machines?.silenceMs ?? 0)
    expect(UPDATE_BUDGETS.machineDeliverySilenceMs).toBeLessThan(machines?.silenceMs ?? 0)
  })

  it('measures the wave against the daemon stall bound, not the cadence', async () => {
    // Judging the step on the heartbeat cadence would stall and re-grant a
    // machine mid-transfer over one lost tick; judging it on the whole download
    // deadline held a dead transfer for fourteen minutes (POD-6240).
    expect(machines?.silenceMs).toBe(
      UPDATE_BUDGETS.machineDeliverySilenceMs + UPDATE_BUDGETS.machineSilenceMarginMs,
    )
    expect(UPDATE_BUDGETS.machineDeliverySilenceMs).toBe(UPDATE_BUDGETS.downloadStallTimeoutMs)
    expect(UPDATE_BUDGETS.downloadHeartbeatMs).toBeLessThan(machines?.silenceMs ?? 0)
  })

  it('keeps the server HTTP idle limit above the daemon stall bound', async () => {
    // Otherwise the server cuts a paused download before the machine can name
    // the stall itself, and the operator reads a socket error (POD-6240).
    expect(HTTP_IDLE_TIMEOUT_S * 1000).toBeGreaterThan(UPDATE_BUDGETS.downloadStallTimeoutMs)
  })

  it('fails a quiet machine within a few minutes, its one retry included', async () => {
    // The engine re-grants once after the first silence, so a machine that
    // never answers is failed after two budgets. Before POD-6240 that was
    // fourteen minutes of a stuck update.
    expect(2 * (machines?.silenceMs ?? Number.POSITIVE_INFINITY)).toBeLessThanOrEqual(5 * 60_000)
  })

  it('keeps every silence budget inside its own step total', async () => {
    for (const budget of [machines, prepare, web, server]) {
      if (budget?.silenceMs === undefined || budget.totalMs === undefined) continue
      expect(budget.silenceMs).toBeLessThan(budget.totalMs)
    }
  })

  it('beats faster than the panel calls a step stale', async () => {
    // The panel's threshold is sixty seconds (POD-2102); four beats inside it
    // means one lost tick never reads as trouble.
    expect(STEP_HEARTBEAT_INTERVAL_MS).toBeLessThanOrEqual(60_000 / 4)
    for (const budget of [prepare, web]) {
      expect(STEP_HEARTBEAT_INTERVAL_MS).toBeLessThan(budget?.silenceMs ?? Infinity)
    }
  })
})

describe('a step that hands work off still says it is there', () => {
  it('prepare: heartbeats with elapsed time while the pack runs', async () => {
    // A pack is quiet for minutes; the panel calls sixty seconds of quiet
    // trouble. Both were true before this, which is why it said "stuck".
    const h = await harness({ requestDestBundle: () => new Promise(() => {}) })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const before =
      (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_PREPARE)?.lastProgressAt ?? 0

    h.clock.advance(STEP_HEARTBEAT_INTERVAL_MS)
    await h.drain()
    await h.engine.whenSettled('op_1')

    const step = (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_PREPARE)
    expect(step?.state).toBe('running')
    expect(step?.lastProgressAt).toBeGreaterThan(before)
    expect(step?.detail).toContain('15s')
  })

  it('prepare: says nothing more once the pack has answered', async () => {
    let settle = (): void => {}
    const h = await harness({
      requestDestBundle: () => new Promise<void>((resolve) => (settle = resolve)),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    settle()
    await Promise.resolve()
    await h.engine.whenSettled('op_1')
    const settledAt =
      (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_PREPARE)?.lastProgressAt ?? 0

    h.clock.advance(STEP_HEARTBEAT_INTERVAL_MS * 4)
    await h.drain()
    await h.engine.whenSettled('op_1')

    // The outcome came from the pack settling, not from a watcher still ticking.
    expect((await h.read()).steps?.find((s) => s.id === UPDATE_STEP_PREPARE)?.lastProgressAt).toBe(
      settledAt,
    )
  })

  it('web: heartbeats with elapsed time while the rebuild runs', async () => {
    const h = await harness({
      machines: [],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => 'older99',
      requestWebRebuild: () => {},
      preparation: () => ({ webReady: false, bundleReady: false }),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_WEB)).toBe('running')

    h.clock.advance(STEP_HEARTBEAT_INTERVAL_MS)
    await h.drain()
    await h.engine.whenSettled('op_1')

    const step = (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_WEB)
    expect(step?.state).toBe('running')
    expect(step?.detail).toContain('Rebuilding the app')
    expect(step?.detail).toContain('15s')
  })
})

/**
 * THE DRILL THE OLD DESIGN COULD NOT PASS. Nothing here reads `fleet()`, no
 * panel is open, no poller exists: the only thing that happens is that time
 * passes. The grant deadline used to age inside a `fleet()` read, so this whole
 * sequence would have produced exactly nothing.
 */
describe('a silent grant, with nobody watching', () => {
  const silentWave = async () =>
    await harness({
      machines: [machine({ id: 'vmi', name: 'vmi3407763' })],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
  const silenceMs = UPDATE_STEP_DEADLINES[UPDATE_STEP_MACHINES]?.silenceMs ?? 0

  it('stalls visibly, re-issues the grant once, then fails', async () => {
    const h = await silentWave()
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(h.sent).toHaveLength(1)

    h.clock.advance(silenceMs)
    await h.engine.whenSettled('op_1')

    // ONE retry, and a retry here MEANS re-issuing the grant: the wave planner
    // skips a machine it believes is mid-grant, so a plain tick would have
    // granted nobody and changed nothing.
    const step = (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)
    expect(step?.stalls).toBe(1)
    expect(step?.state).toBe('running')
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]?.machineId).toBe('vmi')

    h.clock.advance(silenceMs)
    await h.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.state).toBe('failed')
    // AND IT SAYS WHO (POD-2167). This used to be a bare `stalled` with no
    // places — the generic sentence, on the one failure §7 invented `places`
    // for. The machine whose own clock ran out is named, in the code, in the
    // list, and in the sentence a human reads.
    expect(operation.error?.code).toBe('machine-unreachable')
    expect(operation.error?.places).toEqual(['vmi'])
    expect(operation.error?.message).toContain('vmi3407763')
    // And the coordinator stops believing in the grant it was waiting on, so
    // the machine is not excluded from every future wave (POD-2101).
    expect(await h.updates.releaseInFlightGrants()).toEqual(['vmi'])
  })

  it('a heartbeat re-arms the deadline, so a slow download is not a stalled one', async () => {
    const h = await silentWave()
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })

    for (const percent of [20, 55, 91]) {
      h.clock.advance(silenceMs - 60_000)
      await h.updates.onStatus(asMachineId('vmi'), {
        type: 'updateStatus',
        grantId: 'grant_1',
        state: 'downloading',
        version: '0.4.1',
        percent,
      })
      await bridge.onFleetChanged()
      await h.engine.whenSettled('op_1')

      const step = (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)
      expect(step?.state).toBe('running')
      expect(step?.stalls ?? 0).toBe(0)
      // "vmi3407763 downloading 62%" (§6.2) — the number the panel renders.
      expect(step?.places?.[0]).toMatchObject({ id: 'vmi', state: 'downloading', percent })
    }
    // Three quarters of an hour of a healthy download, never once stalled.
    expect((await h.read()).state).toBe('running')
  })

  it('drops the percentage from a place that is no longer moving', async () => {
    const h = await silentWave()
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })

    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'downloading',
      version: '0.4.1',
      percent: 62,
    })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')
    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'restarting',
      version: '0.4.1',
    })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')

    const place = (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)?.places?.[0]
    expect(place).toMatchObject({ state: 'restarting' })
    expect(place).not.toHaveProperty('percent')
  })
})

it('stays closed before the canary handover reconnects and widens after it does', async () => {
  const fleet = [machine({ id: 'a-canary' }), machine({ id: 'b' })]
  const h = await harness({
    machines: fleet,
    target: packedTarget(),
    appVersion: 'dev+abc1234',
    servedWebDigest: () => WEB_DIGEST,
  })
  const bridge = createUpdateFleetBridge({
    engine: h.engine,
    updates: h.updates,
    now: () => h.clock.clock.now(),
  })

  await h.engine.start(UPDATE_OPERATION_KIND, h.context())
  await h.engine.whenSettled('op_1')
  expect(h.sent.map(({ machineId }) => machineId)).toEqual(['a-canary'])

  // Boot reconciliation can emit this before the successor's raw handshake
  // updates the machine directory. It is evidence to keep waiting, not health.
  await h.updates.onStatus(asMachineId('a-canary'), {
    type: 'updateStatus',
    grantId: 'grant_1',
    state: 'current',
    version: 'dev+abc1234',
  })
  await bridge.onFleetChanged()
  await h.engine.whenSettled('op_1')

  const machinesStep = (await h.read()).steps?.find((step) => step.id === UPDATE_STEP_MACHINES)
  expect.soft(h.sent.map(({ machineId }) => machineId)).toEqual(['a-canary'])
  expect.soft(machinesStep).toMatchObject({
    state: 'running',
    progress: { done: 0, total: 2 },
  })
  expect.soft(machinesStep?.places?.find((place) => place.id === 'a-canary')).toMatchObject({
    state: 'restarting',
  })
  expect.soft((await h.read()).state).toBe('running')

  const canary = fleet[0]
  if (canary) canary.version = 'dev+abc1234'
  await bridge.onFleetChanged()
  await h.engine.whenSettled('op_1')

  expect(h.sent.map(({ machineId }) => machineId)).toEqual(['a-canary', 'b'])
})

/**
 * THE FLEET SIZE THE OLD DESIGN COULD NOT SEE (POD-2167).
 *
 * Every stall case above has ONE machine — the only fleet size where the step's
 * silence and a machine's silence are the same number. With two, the difference
 * is the whole defect: the step's single `lastProgressAt` was stamped by any
 * fleet event from anyone, so a healthy machine's two-second heartbeats held the
 * budget open over a dead one for as long as the healthy one kept working.
 */
describe('two machines, one of them dead', () => {
  const silenceMs = UPDATE_STEP_DEADLINES[UPDATE_STEP_MACHINES]?.silenceMs ?? 0
  const machinesStep = async (h: Awaited<ReturnType<typeof harness>>) =>
    (await h.read()).steps?.find((s) => s.id === UPDATE_STEP_MACHINES)

  /**
   * A wave grants a CANARY alone and only widens once it is healthy, so the
   * fleet that can have two machines in flight at once needs three: `canary`
   * converges, then `busy` and `silent` are granted together — the shape the
   * whole defect lives in.
   */
  const trio = async () => {
    const fleet = [
      machine({ id: 'a-canary', name: 'macbook' }),
      machine({ id: 'busy', name: 'ludovico' }),
      machine({ id: 'silent', name: 'vmi3407763' }),
    ]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    return {
      ...h,
      bridge,
      /** Take the canary all the way to the target — proof, not optimism. */
      async openTheWave(): Promise<void> {
        await h.engine.start(UPDATE_OPERATION_KIND, h.context())
        await h.engine.whenSettled('op_1')
        const canary = fleet[0]
        if (canary) canary.version = 'dev+abc1234'
        await h.updates.onStatus(asMachineId('a-canary'), {
          type: 'updateStatus',
          grantId: 'grant_1',
          state: 'current',
          version: 'dev+abc1234',
        })
        // The canary's own frame goes through the bridge in production, and it
        // is what first projects the widened wave — so this is where the two
        // newly granted machines get their clocks.
        await bridge.onFleetChanged()
        await h.engine.whenSettled('op_1')
      },
    }
  }

  /**
   * WHICH MACHINES HAVE BEEN GRANTED SOMETHING, once each.
   *
   * Deliberately a set rather than the message sequence: `tick()` reads
   * `fleet()`, `fleet()` continues a ready wave by calling `tick()` back, and the
   * outer call then plans against the snapshot it took before the inner one
   * granted anything — so widening past the canary sends every newly selected
   * machine a second grant. That is a coordinator defect of its own (filed), it
   * predates this work, and the daemon supersedes the duplicate; asserting on the
   * raw sequence here would only tie these cases to it.
   */
  const grantedMachines = (h: { sent: Array<{ machineId: string }> }): string[] => [
    ...new Set(h.sent.map((grant) => grant.machineId)),
  ]

  /** The grant this machine is actually holding — a status quoting any other is inert. */
  const grantIdFor = (
    h: { sent: Array<{ machineId: string; message: { grantId?: string } }> },
    id: string,
  ) => [...h.sent].reverse().find((grant) => grant.machineId === id)?.message.grantId

  /** One machine reports a fresh percentage; the others say nothing, ever. */
  const reports = async (
    h: Awaited<ReturnType<typeof harness>>,
    bridge: { onFleetChanged: () => Promise<void> },
    id: string,
    percent: number,
  ) => {
    await h.updates.onStatus(asMachineId(id), {
      type: 'updateStatus',
      ...(grantIdFor(h, id) ? { grantId: grantIdFor(h, id) } : {}),
      state: 'downloading',
      version: '0.4.1',
      percent,
    })
    await bridge.onFleetChanged()
  }
  const busyReports = async (
    h: Awaited<ReturnType<typeof harness>>,
    bridge: { onFleetChanged: () => Promise<void> },
    percent: number,
  ) => await reports(h, bridge, 'busy', percent)

  it('stalls on the silent one while the other is still talking', async () => {
    const h = await trio()
    await h.openTheWave()
    // The canary, then both of the others: two machines in flight at once.
    expect(grantedMachines(h)).toEqual(['a-canary', 'busy', 'silent'])
    const bridge = h.bridge

    // One-minute steps of a perfectly healthy download on the other machine,
    // just past ONE silence budget. Under the step's single clock every one of
    // these re-armed the budget, and `silent` could not be noticed until `busy`
    // had finished.
    //
    // DERIVED from the budget rather than a round number of minutes: the
    // budget moved when git convergence retired and took its eight-minute
    // bound with it, and a hardcoded ten minutes silently became "long enough
    // to stall TWICE and fail the step", which is a different test.
    const minutes = Math.ceil(
      (UPDATE_STEP_DEADLINES[UPDATE_STEP_MACHINES]?.silenceMs ?? 0) / 60_000,
    )
    for (let minute = 1; minute <= minutes; minute++) {
      h.clock.advance(60_000)
      await busyReports(h, bridge, minute * 9)
      await h.engine.whenSettled('op_1')
    }

    const step = await machinesStep(h)
    expect(step?.stalls).toBe(1)
    // The retry is a RE-ISSUED grant, and it went to the machine that stopped —
    // the wave planner skips a machine it believes is mid-grant, so a plain tick
    // would have selected nobody and changed nothing.
    expect(h.sent.at(-1)?.machineId).toBe('silent')
    // …and the wave was never failed out from under the healthy machine.
    expect((await h.read()).state).toBe('running')
  })

  it('gives the retry its own window instead of failing it on inherited silence', async () => {
    const h = await trio()
    await h.openTheWave()
    const bridge = h.bridge

    h.clock.advance(silenceMs)
    await h.engine.whenSettled('op_1')
    expect((await machinesStep(h))?.stalls).toBe(1)
    expect((await machinesStep(h))?.state).toBe('running')

    // Just short of a second full budget: the retry is judged from when it was
    // made, not from the silence that provoked it.
    h.clock.advance(silenceMs - 1000)
    await busyReports(h, bridge, 40)
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('running')

    h.clock.advance(2000)
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('failed')
  })

  it('fails naming the machine that stopped, and not the one that was fine', async () => {
    const h = await trio()
    await h.openTheWave()
    const bridge = h.bridge

    for (let round = 0; round < 3; round++) {
      h.clock.advance(silenceMs - 1000)
      await busyReports(h, bridge, 20 + round * 20)
      await h.engine.whenSettled('op_1')
    }
    h.clock.advance(silenceMs)
    await h.engine.whenSettled('op_1')

    const error = (await h.read()).error
    expect((await h.read()).state).toBe('failed')
    // §7's promise, kept on the most likely machine failure there is: the panel
    // can say "vmi3407763 stopped responding" instead of "a machine failed".
    expect(error?.code).toBe('machine-unreachable')
    expect(error?.places).toEqual(['silent'])
    expect(error?.message).toContain('vmi3407763')
    expect(error?.message).not.toContain('ludovico')
  })

  it('does not start a clock on a machine whose turn has not come', async () => {
    // A canary plus four, at a concurrency of three: once the canary is through,
    // `waiting` is granted nothing, so it reports nothing — and a per-place clock
    // that counted it would stall a wave that is working perfectly well, on every
    // fleet larger than its own concurrency.
    const fleet = [
      machine({ id: 'a-canary' }),
      machine({ id: 'b' }),
      machine({ id: 'c' }),
      machine({ id: 'd' }),
      machine({ id: 'waiting' }),
    ]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const canary = fleet[0]
    if (canary) canary.version = 'dev+abc1234'
    await h.updates.onStatus(asMachineId('a-canary'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'current',
      version: 'dev+abc1234',
    })
    // A raw directory mutation is only observable once the reconnect event
    // reaches the operation bridge. That proof opens the wave; the optimistic
    // status above never does so by itself.
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')
    expect(grantedMachines(h)).toEqual(['a-canary', 'b', 'c', 'd'])

    const claimed = (await machinesStep(h))?.places
      ?.filter((place) => place.lastProgressAt !== undefined)
      .map((place) => place.id)
    expect(claimed).toEqual(['b', 'c', 'd'])

    for (let round = 0; round < 3; round++) {
      h.clock.advance(silenceMs - 1000)
      for (const id of ['b', 'c', 'd']) await reports(h, bridge, id, 20 + round * 20)
      await h.engine.whenSettled('op_1')
    }
    expect((await h.read()).state).toBe('running')
    expect((await machinesStep(h))?.stalls ?? 0).toBe(0)
  })
})

/**
 * A VERDICT IS NOT A CONNECTION (POD-2172).
 *
 * `offline` describes reachability. `rejected` and `stuck` describe what the
 * machine SAID, and a machine that has said one of those has already told the
 * operator everything §7 exists to tell them. Testing reachability first threw
 * that away and left the wave to guess from silence instead.
 */
describe('a machine that says why, and then goes quiet', () => {
  const dirtyThenGone = async (order: 'reported first' | 'both at once') => {
    const fleet = [machine({ id: 'vmi', name: 'vmi3407763' })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: () => h.clock.clock.now(),
    })

    await h.updates.onStatus(asMachineId('vmi'), {
      type: 'updateStatus',
      grantId: 'grant_1',
      state: 'stuck',
      version: '0.4.1',
      detail: 'dirty-working-tree',
    })
    if (order === 'reported first') {
      await bridge.onFleetChanged()
      await h.engine.whenSettled('op_1')
    }
    // The operator restarts that daemon to go and look at the checkout.
    fleet[0] = machine({ id: 'vmi', name: 'vmi3407763', online: false })
    await bridge.onFleetChanged()
    await h.engine.whenSettled('op_1')
    return await h.read()
  }

  it('keeps the reason when the disconnect follows the report', async () => {
    const operation = await dirtyThenGone('reported first')
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('machine-dirty-checkout')
  })

  /**
   * The case the ordering actually broke: nothing had projected the wave between
   * the daemon's last frame and its disconnect, so `offline` was the first thing
   * written about a machine that had already given its verdict — and `offline`
   * is not a state {@link settleMachines} fails on. The wave then waited out ten
   * minutes of silence and ended with a nameless stall.
   */
  it('keeps the reason when the report and the disconnect arrive together', async () => {
    const operation = await dirtyThenGone('both at once')
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('machine-dirty-checkout')
    expect(operation.error?.places).toEqual(['vmi'])
    // The sentence that says what to do, instead of "it stopped responding".
    expect(operation.error?.message).toContain('Commit or stash them there')
  })

  /**
   * WHERE THE ORDERING BIT ON EVERY ADOPTION. `adoptOnBoot` is awaited before
   * the daemon gateway listens, so no machine is connected when the successor
   * reconciles — and rewriting every unfinished place to `offline` erased the
   * verdict of anyone who had already given one, every single time.
   */
  it('survives the coordinator restart, where no daemon is connected at all', async () => {
    const fleet = [machine({ id: 'vmi', name: 'vmi3407763' })]
    const h = await harness({
      machines: fleet,
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    // The verdict is persisted onto the place, and then this process dies
    // before anything can settle the operation on it.
    const store = (await h.store.get('op_1'))?.operation
    const stuckPlaces = (store?.steps ?? []).map((step) =>
      step.id === UPDATE_STEP_MACHINES
        ? {
            ...step,
            places: [
              { id: 'vmi', name: 'vmi3407763', state: 'stuck', detail: 'dirty-working-tree' },
            ],
          }
        : step,
    )
    await h.store.update({
      ...(store as NonNullable<typeof store>),
      steps: stuckPlaces,
      exclusionGroup: LIFECYCLE_EXCLUSION_GROUP,
      createdAt: 0,
      updatedAt: 0,
    })
    h.engine.stop()

    // Nobody is connected: `adoptOnBoot` is awaited before the daemon gateway
    // listens, so this is the whole fleet as the successor can see it.
    fleet[0] = machine({ id: 'vmi', name: 'vmi3407763', online: false })
    const boot = await h.reboot()
    await boot.engine.adoptOnBoot(
      () => ({
        appVersion: 'dev+abc1234',
        servedWebDigest: WEB_DIGEST,
        machineDirectory: fleet,
        now: h.clock.clock.now(),
      }),
      () => boot.context(),
    )
    await boot.engine.whenSettled('op_1')

    const operation = await h.read()
    expect(operation.state).toBe('failed')
    expect(operation.error?.code).toBe('machine-dirty-checkout')
  })
})

/**
 * THE WATCHER THAT COULD NOT BE STOPPED (POD-2173).
 *
 * `web`'s poll only ends when the digest matches or the publisher reports a
 * failure, and once the step has run out of time neither can happen. Its
 * heartbeat came from the watcher itself, so the short silence budget could not
 * fire while it lived — and every re-entry started another one that
 * `engine.stop()` had no way to sweep, because the timer belongs to the kind.
 */
describe('the web rebuild watcher stops when its step does', () => {
  const stuckRebuild = async () => {
    let reads = 0
    const h = await harness({
      machines: [],
      target: packedTarget(),
      appVersion: 'dev+abc1234',
      // Never reaches the expected digest, and the publisher never says why:
      // the step can only end on its own deadline.
      servedWebDigest: () => {
        reads++
        return 'older99'
      },
      requestWebRebuild: () => {},
      preparation: () => ({ webReady: false, bundleReady: false }),
    })
    return { h, reads: () => reads }
  }

  it('polls no more once the step has failed, watchers and retry alike', async () => {
    const { h, reads } = await stuckRebuild()
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    expect(stepState(await h.read(), UPDATE_STEP_WEB)).toBe('running')

    const silenceMs = UPDATE_STEP_DEADLINES[UPDATE_STEP_WEB]?.silenceMs ?? 0
    // Silence, a stall, its one retry (which starts a SECOND watcher), then the
    // failure. Nothing is drained in between, so no heartbeat rescues it.
    h.clock.advance(silenceMs)
    await h.engine.whenSettled('op_1')
    h.clock.advance(silenceMs)
    await h.engine.whenSettled('op_1')
    expect((await h.read()).state).toBe('failed')

    // Both watchers are still queued at this point — the fix is that each one
    // now finds the step gone and declines to reschedule itself.
    await h.drain()
    const settled = reads()
    await h.drain()
    h.clock.advance(60_000)
    await h.drain()
    expect(reads()).toBe(settled)
  })

  it('is still watching while the step is genuinely in flight', async () => {
    // The guard must not be a watcher that never runs: a live step keeps
    // polling, which is the behaviour the exit condition has to leave alone.
    const { h, reads } = await stuckRebuild()
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const before = reads()
    await h.drain()
    expect(reads()).toBeGreaterThan(before)
  })
})

/**
 * THE WAVE MUST RE-PLAN WHEN A MACHINE ARRIVES, NOT ONLY WHEN ONE ATTACHES
 * (POD-2741).
 *
 * Three things can advance a wave: the runner's own `ensure`, the operator's
 * first click, and `fleet()`'s read continuation — and that continuation only
 * fires for a machine it can judge `continuing`, which needs the pending grant
 * that says a grant is outstanding. `pendingGrants` is IN-MEMORY, so it does
 * not survive the coordinator replacing itself. After a self-handover the
 * successor therefore has no pending grant for the coordinator that just
 * converged, the continuation cannot fire, and the offline→online re-entry
 * cannot fire either because the machines still waiting were `pending` rather
 * than `offline`. Both drive paths are out at once and only the step's
 * seven-minute silence deadline is left — longer than any caller waits.
 *
 * Measured twice on the gate: `[source:current, fleet-a:pending,
 * fleet-b:pending]`, progress 1 of 3, and not one wave tick in the 300 s after
 * the handover while the harness polled `updates.fleet` every 100 ms.
 *
 * The fix is level-triggered on purpose. An edge can be missed; "the wave has
 * work left and nothing is in flight" is a state, and re-entering on it costs
 * nothing during a healthy wave because something is always in flight then.
 */
describe('a wave whose canary arrived without an attach', () => {
  const stalledOperation = (): Operation =>
    ({
      id: 'op_1',
      kind: UPDATE_OPERATION_KIND,
      state: 'running',
      details: {
        target: devTarget(),
        channel: 'dev',
        fromVersion: '0.4.1',
      },
      steps: [
        {
          id: UPDATE_STEP_MACHINES,
          title: 'Updating your machines',
          state: 'running',
          progress: { done: 1, total: 3 },
          places: [
            { id: 'source', name: 'source', state: 'current' },
            { id: 'fleet-a', name: 'fleet-a', state: 'pending' },
            { id: 'fleet-b', name: 'fleet-b', state: 'pending' },
          ],
        },
      ],
    }) as unknown as Operation

  it('re-enters the step so the remaining machines are granted', async () => {
    const operation = stalledOperation()
    const reensure = vi.fn(async () => {})
    const recordProgress = vi.fn(async () => {})
    const bridge = createUpdateFleetBridge({
      engine: {
        active: async () => ({ id: 'op_1', kind: UPDATE_OPERATION_KIND, operation }),
        recordProgress,
        admitDeferred: async () => {},
        recordDeferred: async () => {},
        history: async () => [],
        reensure,
        recordDetails: () => undefined,
      },
      updates: {
        target: () => devTarget(),
        approvedTarget: async () => devTarget(),
        // `source` is on the target; the two fleet machines are behind and were
        // never granted. Nothing is in flight — this is the stalled shape.
        fleet: () => [
          machine({ id: 'source', version: devTarget().version }),
          machine({ id: 'fleet-a' }),
          machine({ id: 'fleet-b' }),
        ],
        // The restart lost the in-memory grant, so neither of the two proofs
        // that would otherwise move `source` is available.
        machineBootedAtTarget: () => false,
        machineCrossedRestartBoundary: () => false,
        waveRounds: () => [],
      } as unknown as UpdatesService,
      now: () => 1_000,
    })

    await bridge.onFleetChanged()

    expect(reensure).toHaveBeenCalledWith('op_1', UPDATE_STEP_MACHINES, expect.anything())
  })
})

/**
 * THE WAVE, AS A RECORD RATHER THAN A MOMENT (POD-2754).
 *
 * The rollout gate used to prove the canary stage by SAMPLING the fleet and
 * hoping a sample landed inside the window where exactly one machine was in
 * flight. On a fast update that window closes before the first sample, so a
 * correct wave read as one that never gated — the row flipped about one run in
 * three with no product change between them. These cases are about the thing
 * that replaces the sampling: the rounds this wave actually issued, written into
 * the operation as they happen and readable long after the moment has passed.
 */
describe('the wave rounds an update writes down', () => {
  const twoMachines = () => [
    machine({ id: 'fleet-a', name: 'fleet-a' }),
    machine({ id: 'fleet-b', name: 'fleet-b' }),
  ]
  const waveHarness = async (fleet: WaveMachine[]) =>
    await harness({
      machines: fleet,
      target: packedTarget(),
      // The coordinator is already at the target, so this plan is the wave and
      // nothing else — no server step to restart underneath the assertions.
      appVersion: 'dev+abc1234',
      servedWebDigest: () => WEB_DIGEST,
    })
  const rounds = (operation: Operation) => updateOperationDetails(operation)?.waveRounds

  it('records the canary round: one machine granted, the other held for it', async () => {
    const h = await waveHarness(twoMachines())
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    expect(h.sent).toHaveLength(1)
    expect(rounds(await h.read())).toEqual([
      expect.objectContaining({
        gate: 'canary',
        targetVersion: 'dev+abc1234',
        granted: [{ id: 'fleet-a', name: 'fleet-a' }],
        held: [{ id: 'fleet-b', name: 'fleet-b', reason: 'canary-gated' }],
      }),
    ])
  })

  /**
   * THE WHOLE CLAIM THE GATE MAKES, in one value: a first round that granted one
   * machine while holding the other, and a second that widened to it. Neither
   * half is a state anybody has to be looking at when it happens.
   */
  it('records the widening round after the canary proves the bundle', async () => {
    const fleet = twoMachines()
    const h = await waveHarness(fleet)
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')

    // The canary reconnects on the target — the directory proof, which is what
    // makes the bundle proved and lets the planner widen.
    fleet[0] = machine({ id: 'fleet-a', name: 'fleet-a', version: 'dev+abc1234' })
    await h.engine.reensure('op_1', UPDATE_STEP_MACHINES)
    await h.engine.whenSettled('op_1')

    expect(rounds(await h.read())).toEqual([
      expect.objectContaining({ gate: 'canary', granted: [{ id: 'fleet-a', name: 'fleet-a' }] }),
      expect.objectContaining({
        gate: 'widen',
        granted: [{ id: 'fleet-b', name: 'fleet-b' }],
        // The canary is on the target now, so the widening round holds it for
        // the one reason that is not a wait at all.
        held: [{ id: 'fleet-a', name: 'fleet-a', reason: 'already-current' }],
      }),
    ])
  })

  /**
   * A COORDINATOR REPLACES ITSELF IN THE MIDDLE OF ITS OWN UPDATE, so a record
   * kept only in the service is a record that dies before anybody reads it. The
   * successor's service buffer is empty; the canary round is still there because
   * the operation carried it across, and it is APPENDED to rather than replaced.
   */
  it('keeps the rounds the dead process recorded when a successor adopts the wave', async () => {
    const fleet = twoMachines()
    const h = await waveHarness(fleet)
    await h.engine.start(UPDATE_OPERATION_KIND, h.context())
    await h.engine.whenSettled('op_1')
    const before = rounds(await h.read())
    expect(before).toHaveLength(1)
    h.engine.stop()

    // A whole new process: same store, same fleet, a service that remembers
    // nothing — and the canary has come back on the target meanwhile.
    fleet[0] = machine({ id: 'fleet-a', name: 'fleet-a', version: 'dev+abc1234' })
    const boot = await h.reboot()
    expect(boot.updates.waveRounds('dev')).toEqual([])
    await boot.engine.adoptOnBoot(
      () => ({
        appVersion: 'dev+abc1234',
        servedWebDigest: WEB_DIGEST,
        machineDirectory: fleet,
        now: h.clock.clock.now(),
      }),
      () => boot.context(),
    )
    await boot.engine.whenSettled('op_1')

    const after = rounds(await h.read()) ?? []
    expect(after.slice(0, 1)).toEqual(before)
    // The successor grants the machine still behind. Its gate reads `canary`
    // and not `widen`, because a process that has forgotten everything has
    // forgotten the proof too and earns it again — the honest answer, and the
    // reason this record says which gate each round came from.
    expect(after.at(-1)).toEqual(
      expect.objectContaining({ granted: [{ id: 'fleet-b', name: 'fleet-b' }] }),
    )
    expect(after.length).toBeGreaterThan(before?.length ?? 0)
  })

  /**
   * A ROUND BELONGS TO THE WAVE THAT ISSUED IT.
   *
   * The service buffer spans every wave this process has served, so an earlier
   * update's canary would otherwise read as this one's — and it would look
   * identical, because a re-run grants the same machines in the same order. Two
   * scopes keep them apart, and both are asked here.
   */
  it('takes only the rounds that belong to this operation', async () => {
    const round = (over: Partial<WaveRound>): WaveRound => ({
      at: 100,
      gate: 'canary',
      targetVersion: 'dev+abc1234',
      granted: [{ id: 'fleet-a' }],
      held: [{ id: 'fleet-b', reason: 'canary-gated' }],
      ...over,
    })
    const mine = round({ at: 100 })
    const buffer = [
      round({ at: 50 }), // an earlier update's, over before this one began
      round({ at: 120, targetVersion: 'dev+9999999' }), // a different rollout
      mine,
    ]
    const operation = {
      id: 'op_1',
      kind: UPDATE_OPERATION_KIND,
      state: 'running',
      createdAt: 90,
      startedAt: 90,
      details: { target: packedTarget(), channel: 'dev' },
    } as unknown as Operation
    const updates = { waveRounds: () => buffer } as unknown as UpdatesService

    expect(mergedWaveRounds(operation, updates)).toEqual([mine])
    // Written once and then nothing new to write, which is what stops a caller
    // rewriting the same value on every pass of the step.
    const written = { ...operation, details: { ...operation.details, waveRounds: [mine] } }
    expect(mergedWaveRounds(written as Operation, updates)).toBeUndefined()
  })
})

/** H1: real operation/store/service and authenticated local executor transport. */
describe('coordinator backup preflight activation boundary', () => {
  function latch<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  async function fixture(
    online = true,
    discardDatabaseBackupSeed?: UpdateOperationContext['discardDatabaseBackupSeed'],
  ) {
    const runtimeDir = mkdtempSync(join(tmpdir(), 'coordinator-barrier-'))
    const target = releaseFor(['linux-x64'])
    let approved: UpdateTarget | undefined = target
    let transfer = false
    const preparing = latch<void>()
    const releasePreparation = latch<void>()
    const preflighting = latch<void>()
    const releasePreflight = latch<void>()
    const activated = latch<void>()
    const receiptSettled = latch<void>()
    const fleet = online
      ? [
          machine({
            id: 'host',
            coordinator: true,
            presenceSource: 'supervisor',
            deliveryCaps: FEED_CAPS,
            platform: 'linux-x64',
          }),
        ]
      : []
    let failPreflight = false
    const preflight = vi.fn(async (): Promise<{ ok: true } | { ok: false; detail: string }> => {
      preflighting.resolve()
      await releasePreflight.promise
      if (failPreflight) {
        // The free-space refusal from backupSpaceShortfall (backup.ts): the
        // boot backup needs ~1.1x the database and the disk does not have it.
        return {
          ok: false,
          detail:
            'Not enough disk space for the pre-migration backup in /state: ' +
            'need ~1452000000 bytes (database + sidecars + 10% margin), only 500000000 bytes free. ' +
            'The server refuses to start the migration until disk space is freed.',
        }
      }
      return { ok: true }
    })
    const fallbackRestart = vi.fn()
    const prepare = createInstalledCoordinatorUpdate({
      runtimeDir,
      hasParent: () => true,
      env: { PODIUM_MACHINE_UPDATE_OWNER: 'supervisor' },
    })!
    const h = await harness({
      machines: fleet,
      target,
      serverPlacement: { kind: 'fleet', machineId: 'host' },
      durableRecovery: true,
      approvedTarget: async () => approved,
      servedWebDigest: () => WEB_DIGEST,
      legacyTransferActive: () => transfer,
      prepareCoordinatorUpdate: async (target, grant) => {
        const receipt = await prepare(target, grant)
        if (!receipt) throw new Error('Expected a supervisor preparation receipt')
        return {
          committed: receipt.committed,
          activate: async () => {
            await receipt.activate()
            receiptSettled.resolve()
          },
          cancel: async (reason) => {
            await receipt.cancel(reason)
            receiptSettled.resolve()
          },
        }
      },
      requestCoordinatorRestart: fallbackRestart,
      preflightDatabaseBackup: preflight,
      ...(discardDatabaseBackupSeed ? { discardDatabaseBackupSeed } : {}),
    })
    const adapter = {
      runningVersion: () => '0.4.1',
      prepare: vi.fn(async () => {
        preparing.resolve()
        await releasePreparation.promise
        return { digest: 'verified-artifact' }
      }),
      activate: vi.fn(async (grant: UpdateGrantMessage) => {
        // Read the actual SQLite operation row at the external activation boundary.
        expect((await h.read()).details?.coordinatorSnapshotGrantId).toBe(grant.grantId)
        activated.resolve()
      }),
      discard: vi.fn(async () => {}),
      restart: vi.fn(async () => 'handover-pending' as const),
    }
    const reports: UpdateStatusMessage[] = []
    const executor = new MachineUpdateExecutor({
      runtimeDir,
      adapter,
      report: (status) => reports.push(status),
    })
    const control = await startMachineUpdateControl(runtimeDir, executor)
    // Observable old-coordinator availability, separate from the control endpoint.
    const serving = createServer((_req, res) => res.end('old coordinator serving'))
    await new Promise<void>((resolve) => serving.listen(0, '127.0.0.1', resolve))
    const address = serving.address() as { port: number }
    const oldServer = () =>
      fetch(`http://127.0.0.1:${address.port}`).then((response) => response.text())
    const start = async () => {
      await h.engine.start(UPDATE_OPERATION_KIND, h.context())
      await preparing.promise
    }
    const repeat = async () => {
      const operation = await h.read()
      const step = operation.steps!.find(
        (candidate) => candidate.id === (online ? UPDATE_STEP_MACHINES : UPDATE_STEP_SERVER),
      )!
      return updateOperationKind().runners[step.id]!.ensure({
        operation,
        step,
        context: h.context(),
      })
    }
    return {
      h,
      target,
      executor,
      adapter,
      reports,
      preflight,
      preflighting,
      preparing,
      activated,
      receiptSettled,
      releasePreparation,
      releasePreflight,
      fallbackRestart,
      start,
      repeat,
      oldServer,
      runtimeDir,
      failPreflight: () => {
        failPreflight = true
      },
      transfer: () => {
        transfer = true
      },
      supersede: () => {
        approved = { ...target, artifacts: { ...target.artifacts, web: { digest: 'replaced' } } }
      },
      async close() {
        releasePreparation.resolve()
        releasePreflight.resolve()
        h.engine.stop()
        await control.close()
        await new Promise<void>((resolve) => serving.close(() => resolve()))
        rmSync(runtimeDir, { recursive: true, force: true })
      },
    }
  }

  it.each([
    true,
    false,
  ])('joins repeated ensures while preparing, preflighting and committed (online=%s)', async (online) => {
    const f = await fixture(online)
    try {
      await f.start()
      const grant = f.executor.snapshot()!.grant
      const repeats = [f.repeat(), f.repeat()]
      expect(f.adapter.prepare).toHaveBeenCalledTimes(1)
      expect(f.adapter.activate).not.toHaveBeenCalled()
      f.releasePreparation.resolve()
      await f.preflighting.promise
      repeats.push(f.repeat())
      expect(f.preflight).toHaveBeenCalledTimes(1)
      expect((await f.h.read()).details?.coordinatorSnapshotGrantId).toBeUndefined()
      expect(await f.oldServer()).toBe('old coordinator serving')
      f.releasePreflight.resolve()
      await f.activated.promise
      await f.receiptSettled.promise
      await Promise.all(repeats)
      await f.h.engine.whenSettled('op_1')
      await f.repeat()
      expect(f.executor.snapshot()!.grant).toEqual(grant)
      expect(f.adapter.prepare).toHaveBeenCalledTimes(1)
      expect(f.preflight).toHaveBeenCalledTimes(1)
      expect(f.adapter.activate).toHaveBeenCalledTimes(1)
      expect(f.h.sent).toEqual([])
      expect(f.fallbackRestart).not.toHaveBeenCalled()
    } finally {
      await f.close()
    }
  })

  it.each([
    'disk-space',
    'persistence',
    'transfer',
    'approval',
    'cancellation',
    'activation-refusal',
  ] as const)('keeps the old coordinator serving after %s while the grant is held', async (failure) => {
    const f = await fixture()
    try {
      await f.start()
      f.releasePreparation.resolve()
      await f.preflighting.promise
      if (failure === 'disk-space') f.failPreflight()
      if (failure === 'persistence')
        vi.spyOn(f.h.engine, 'recordDetailsLocked').mockImplementation(() => {
          throw new Error('preflight receipt disk full')
        })
      if (failure === 'transfer') f.transfer()
      if (failure === 'approval') f.supersede()
      if (failure === 'cancellation') expect((await f.h.engine.cancel('op_1')).canceled).toBe(true)
      if (failure === 'activation-refusal')
        await f.executor.cancel(f.executor.snapshot()!.grant.grantId)
      f.releasePreflight.resolve()
      await f.receiptSettled.promise
      // The machines runner reports its asynchronous coordinator failure to the engine.
      await new Promise<void>((resolve) => setImmediate(resolve))
      await f.h.engine.whenSettled('op_1')
      expect(f.adapter.activate).not.toHaveBeenCalled()
      expect(f.fallbackRestart).not.toHaveBeenCalled()
      expect(await f.oldServer()).toBe('old coordinator serving')
      expect(f.executor.snapshot()!.phase).toBe('canceled')
      if (failure === 'disk-space') {
        expect(f.executor.snapshot()!.detail).toContain('Not enough disk space')
        expect(f.executor.snapshot()!.reasonCode).toBe('coordinator-preparation-failed')
      }
      if (failure === 'persistence') {
        expect(f.executor.snapshot()!.detail).toContain('preflight receipt disk full')
        expect(f.executor.snapshot()!.reasonCode).toBe('coordinator-preparation-failed')
      }
      if (failure !== 'cancellation') expect((await f.h.read()).state).toBe('failed')
    } finally {
      vi.restoreAllMocks()
      await f.close()
    }
  })

  it('still cancels preparation when the database owner cannot discard its seed', async () => {
    const discard = vi.fn(async () => {
      throw new Error('database owner closed the lifecycle line')
    })
    const f = await fixture(true, discard)
    try {
      await f.start()
      f.releasePreparation.resolve()
      await f.preflighting.promise
      f.failPreflight()
      f.releasePreflight.resolve()
      await f.receiptSettled.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      await f.h.engine.whenSettled('op_1')
      expect(discard).toHaveBeenCalledTimes(1)
      expect(f.executor.snapshot()!.phase).toBe('canceled')
      expect(f.adapter.activate).not.toHaveBeenCalled()
      expect((await f.h.read()).error?.detail).toContain('Not enough disk space')
      expect(await f.oldServer()).toBe('old coordinator serving')
    } finally {
      await f.close()
    }
  })

  it('preserves a preflight failure when cancellation reports reach the fleet first [POD-5290]', async () => {
    const f = await fixture()
    try {
      await f.start()
      f.releasePreparation.resolve()
      await f.preflighting.promise
      f.failPreflight()
      // Prevent the detached runner report from winning: production can receive
      // the supervisor's cancellation report before /cancel returns to the runner.
      // The runner already captured its context; hold its report at the engine seam.
      const runnerReported = latch<void>()
      const report = vi.spyOn(f.h.engine, 'recordProgress').mockImplementation(async () => {
        runnerReported.resolve()
      })
      f.releasePreflight.resolve()
      await f.receiptSettled.promise
      await runnerReported.promise
      const canceled = f.reports.findLast((status) => status.phaseDetail === 'canceled')!
      await f.h.updates.onStatus(asMachineId('host'), canceled)
      report.mockRestore()
      await createUpdateFleetBridge({
        engine: f.h.engine,
        updates: f.h.updates,
        now: () => f.h.clock.clock.now(),
      }).onFleetChanged()
      await f.h.engine.whenSettled('op_1')
      expect((await f.h.read()).state).toBe('failed')
      expect((await f.h.read()).error?.detail).toContain('Not enough disk space')
      expect(f.adapter.activate).not.toHaveBeenCalled()
      expect(await f.oldServer()).toBe('old coordinator serving')
    } finally {
      vi.restoreAllMocks()
      await f.close()
    }
  })

  /**
   * POD-5289. When the boot backup cannot be made because the disk is too
   * full, the operator must read the disk-space reason — not `unexpected
   * update failure / canceled before activation`.
   *
   * The preflight returns the free-space refusal, the `finally` cancels the
   * prepared update (journal `canceled`), and a retry with a new grant starts
   * afterwards. That retry must still report the preflight reason rather than
   * the journal's canceled detail (or `coordinator-update-inactive` once the
   * first attempt already finished the operation).
   */
  it('reports the disk-space refusal instead of the cancel that follows it', async () => {
    const f = await fixture(false)
    try {
      await f.start()
      f.releasePreparation.resolve()
      await f.preflighting.promise
      f.failPreflight()
      f.releasePreflight.resolve()
      await f.receiptSettled.promise
      await f.h.engine.whenSettled('op_1')

      // The first attempt fails closed with the real reason and never restarts.
      expect(f.adapter.activate).not.toHaveBeenCalled()
      expect(f.fallbackRestart).not.toHaveBeenCalled()
      expect(await f.oldServer()).toBe('old coordinator serving')
      const first = await f.h.read()
      expect(first.state).toBe('failed')
      expect(first.error?.message).toContain('Database backup preflight failed')
      expect(first.error?.message).toContain('Not enough disk space')
      expect(first.error?.message).toContain('1452000000')
      expect(first.error?.message).toContain('500000000')
      expect(first.error?.message).not.toContain('canceled before activation')

      // A retry with a new grant (the stall retry, or a re-entry after the
      // cancel) must return the same preflight reason — not the journal's
      // `canceled` detail and not a bare inactive code.
      const retry = await f.repeat()
      expect(retry.state).toBe('failed')
      const detail =
        retry.error && 'detail' in retry.error
          ? String((retry.error as { detail?: unknown }).detail ?? '')
          : ''
      const message =
        retry.error && 'message' in retry.error
          ? String((retry.error as { message?: unknown }).message ?? '')
          : ''
      expect(`${message} ${detail}`).toContain('Not enough disk space')
      expect(`${message} ${detail}`).not.toContain('canceled before activation')
      expect(retry.error?.code).not.toBe('coordinator-update-inactive')
    } finally {
      await f.close()
    }
  })

  it('never cancels a replacement grant after authority changes during the backup preflight', async () => {
    const f = await fixture()
    try {
      await f.start()
      f.releasePreparation.resolve()
      await f.preflighting.promise
      const old = f.executor.snapshot()!.grant
      const replacement = { ...old, grantId: 'separate-owner', issuedAt: old.issuedAt! + 1 }
      await requestMachineUpdate(f.runtimeDir, '/prepare', replacement)
      f.releasePreflight.resolve()
      await f.receiptSettled.promise
      await f.repeat()
      await new Promise<void>((resolve) => setImmediate(resolve))
      await f.h.engine.whenSettled('op_1')
      expect(f.executor.snapshot()!.grant.grantId).toBe('separate-owner')
      expect(f.executor.snapshot()!.phase).toBe('prepared')
      expect(f.adapter.activate).not.toHaveBeenCalled()
      expect((await f.h.read()).state).toBe('failed')
    } finally {
      await f.close()
    }
  })

  it('restores the exact committed grant and preflight receipt through the production recovery store', async () => {
    const f = await fixture()
    try {
      await f.start()
      f.releasePreparation.resolve()
      await f.preflighting.promise
      f.releasePreflight.resolve()
      await f.activated.promise
      await f.receiptSettled.promise
      await f.repeat()
      const grant = f.executor.snapshot()!.grant
      f.h.engine.stop()
      resetUpdateOperationState()
      const boot = await f.h.reboot()
      await boot.engine.adoptOnBoot(
        () => ({
          appVersion: '0.4.1',
          servedWebDigest: WEB_DIGEST,
          machineDirectory: [],
          now: f.h.clock.clock.now(),
        }),
        () => boot.context(),
      )
      await boot.engine.whenSettled('op_1')
      expect(f.executor.snapshot()!.grant).toEqual(grant)
      expect(f.adapter.prepare).toHaveBeenCalledTimes(1)
      expect(f.adapter.activate).toHaveBeenCalledTimes(1)
      expect(f.preflight).toHaveBeenCalledTimes(1)
      expect(f.h.sent).toEqual([])
      boot.engine.stop()
    } finally {
      await f.close()
    }
  })

  it('holds boot and reconnect auto-grants before any plan or handler exists', async () => {
    const target = releaseFor(['linux-x64'])
    const fleet: WaveMachine[] = []
    const send = vi.fn()
    const service = updatesWithTargets({
      machines: async () => fleet,
      send,
      now: () => 1,
      nextGrantId: () => 'unheld',
      concurrency: 1,
      fleetChannel: () => 'dev',
      approvedTarget: async () => target,
    })
    await service.targets.setTarget('dev', target)
    await service.markAuthorized('dev')
    await service.tick('dev')
    fleet.push(
      machine({
        id: 'host',
        coordinator: true,
        presenceSource: 'supervisor',
        deliveryCaps: FEED_CAPS,
        platform: 'linux-x64',
      }),
    )
    await service.tick('dev')
    await service.fleet()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('boot target hydration observation boundary (POD-4257)', () => {
  async function checkAdoptedTarget(
    scenario: 'own target' | 'different version' | 'different fingerprint' | 'withdrawn channel',
  ) {
    const target = packedTarget()
    const fleet = [machine({ id: 'a' }), machine({ id: 'b' })]
    const hydrated =
      scenario === 'different version'
        ? { ...target, version: 'dev+def5678' }
        : scenario === 'different fingerprint'
          ? { ...target, critical: true }
          : target
    const resolveTarget = vi.fn(async () => hydrated)
    const recordGrant = vi.fn<NonNullable<UpdatesDeps['recordGrant']>>()
    let approvalStore: OperationStore | undefined
    const h = await harness({
      machines: fleet,
      target,
      durableRecovery: true,
      resolveTarget,
      recordGrant,
      approvedTarget: async () => approvalStore?.approvedTarget('dev'),
      serverPlacement: { kind: 'external' },
    })
    approvalStore = h.store
    let boot: Awaited<ReturnType<typeof h.reboot>> | undefined
    try {
      await h.engine.start(UPDATE_OPERATION_KIND, h.context(), { createdBy: 'user' })
      await h.engine.whenSettled('op_1')
      expect(h.sent.map((sent) => sent.machineId)).toEqual(['a'])
      const grant = h.sent[0]!.message
      fleet[0] = machine({ id: 'a', version: target.version })
      await h.updates.onStatus(asMachineId('a'), {
        type: 'updateStatus',
        state: 'current',
        version: target.version,
        targetVersion: target.version,
        grantId: grant.grantId,
      })
      h.engine.stop()
      fleet[0]!.online = false
      fleet[1]!.online = false
      boot = await h.reboot({ seedTarget: undefined })
      const successor = boot
      await successor.engine.adoptOnBoot(
        () => ({
          appVersion: target.version,
          servedWebDigest: WEB_DIGEST,
          machineDirectory: fleet,
          now: h.clock.clock.now(),
        }),
        () => successor.context(),
      )
      await successor.engine.whenSettled('op_1')
      expect(stepState(await h.read(), UPDATE_STEP_MACHINES)).toBe('running')
      if (scenario === 'withdrawn channel') {
        await successor.updates.targets.withdrawFailedTarget('dev', target, 'test withdrawal')
      }
      const bridge = createUpdateFleetBridge({
        engine: successor.engine,
        updates: successor.updates,
        now: h.clock.clock.now,
      })
      successor.setTargetChanged(() => bridge.onTargetChanged())
      const reconciler = new UpdateReconciler({
        updates: successor.updates,
        operationActive: async () =>
          (await successor.engine.active(LIFECYCLE_EXCLUSION_GROUP)) !== undefined,
      })
      // server.ts opens the listener before awaiting its feed. A directory can
      // already show a participant online when that feed finishes resolving.
      // Do not deliver a fleet-change event or advance the fake engine clock:
      // only the actual boot refresh and observation callbacks run below.
      fleet[1]!.online = true
      const before = await h.read()
      const grantsBefore = h.sent.length
      const states = (operation: Operation) =>
        operation.steps?.map(({ id, state }) => ({ id, state }))
      await refreshTargetsOnBoot({
        channels: ['dev'],
        refresh: (channel) => successor.updates.targets.refreshTarget(channel),
      })
      await h.settleTargetChanges()
      await reconciler.onBoot()
      await successor.engine.whenSettled('op_1')
      expect(resolveTarget).toHaveBeenCalledTimes(1)
      const issued = h.sent.slice(grantsBefore)
      if (scenario === 'own target') {
        expect(issued.map(({ machineId }) => machineId)).toEqual(['b'])
        for (const { message } of issued) {
          expect(message.target.version).toBe(target.version)
          expect(updateFingerprint(message.target)).toBe(updateFingerprint(target))
          expect(
            recordGrant.mock.calls.find(([record]) => record.grantId === message.grantId)?.[0],
          ).toMatchObject({
            initiator: { kind: 'operation', operationId: before.id, step: UPDATE_STEP_MACHINES },
          })
        }
      } else {
        expect.soft(issued, 'unapproved or withdrawn hydration must not issue grants').toEqual([])
      }
      if (scenario === 'different fingerprint') {
        const blocker = {
          code: 'published-target-changed',
          detail: 'published target changed under the running operation; approve again to continue',
        }
        expect((await h.read()).steps?.find(({ id }) => id === UPDATE_STEP_MACHINES)).toMatchObject(
          { state: 'running', detail: blocker.detail, error: blocker },
        )
        // Fleet events and explicit runner retries must not bypass the refusal.
        await bridge.onFleetChanged()
        await successor.engine.reensure(before.id, UPDATE_STEP_MACHINES)
        await successor.engine.whenSettled(before.id)
        expect(h.sent.slice(grantsBefore)).toEqual([])
        expect(
          (await h.read()).steps?.find(({ id }) => id === UPDATE_STEP_MACHINES)?.error,
        ).toEqual(blocker)
      }
      expect((await h.read()).id).toBe(before.id)
      expect(await h.store.history(UPDATE_OPERATION_KIND)).toHaveLength(1)
      expect
        .soft(states(await h.read()), 'boot hydration must not advance step states')
        .toEqual(states(before))
      expect(h.clock.clock.now()).toBe(0)
    } finally {
      h.engine.stop()
      boot?.engine.stop()
    }
  }

  it.each([
    'own target',
    'different version',
    'different fingerprint',
    'withdrawn channel',
  ] as const)('resumes only an adopted operation’s exact approved target: %s', checkAdoptedTarget)

  it('hydrates without starting an operation or granting when none is running', async () => {
    const target = packedTarget()
    let approvalStore: OperationStore | undefined
    const h = await harness({
      machines: [machine({ id: 'a' })],
      target,
      durableRecovery: true,
      resolveTarget: async () => target,
      approvedTarget: async () => approvalStore?.approvedTarget('dev'),
      serverPlacement: { kind: 'external' },
    })
    approvalStore = h.store
    const bridge = createUpdateFleetBridge({
      engine: h.engine,
      updates: h.updates,
      now: h.clock.clock.now,
    })
    h.setTargetChanged(() => bridge.onTargetChanged())
    const reconciler = new UpdateReconciler({
      updates: h.updates,
      operationActive: async () => (await h.engine.active(LIFECYCLE_EXCLUSION_GROUP)) !== undefined,
    })
    try {
      await refreshTargetsOnBoot({
        channels: ['dev'],
        refresh: (channel) => h.updates.targets.refreshTarget(channel),
      })
      await h.settleTargetChanges()
      await reconciler.onBoot()
      expect(h.updates.target('dev')).toEqual(target)
      expect(h.sent).toEqual([])
      expect(await h.store.history(UPDATE_OPERATION_KIND)).toEqual([])
      expect(h.clock.clock.now()).toBe(0)
    } finally {
      h.engine.stop()
    }
  })
})
