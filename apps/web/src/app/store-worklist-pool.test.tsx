import type { PodiumClientApi } from '@podium/client-core/api'
import { asClientPrincipal, type ClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider } from '@podium/client-core/react'
import { createKernelReplica, createSideCache, memoryStorage } from '@podium/client-core/replica'
import { ClientRuntime } from '@podium/client-core/runtime-root'
import type { MobxPool } from '@podium/client-graph'
import { screenOptions } from '@podium/client-graph/host'
import { here } from '@podium/client-graph/lookup'
import { MemberDirectory } from '@podium/client-graph/member-directory'
import { MemberRoster } from '@podium/client-graph/member-roster'
import * as runtimePool from '@podium/client-graph/runtime-pool'
import { asUserId } from '@podium/model'
import { observer } from 'mobx-react-lite'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { referenceState } from '../../../../tests/worklist/diagnostics/reference-state'
import { buildCorpus } from '../../../../tests/worklist/harness/src/fixture'
import { pickTargets, ScenarioCache } from '../../../../tests/worklist/shared/src/scenarios'
import { poolBackedScreens } from './pool-screens'
import { attachWorklistPool, useWorklistPool } from './store-worklist-pool'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const corpus = buildCorpus(1)
const id = pickTargets(corpus).visibleRootId
const config = { httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }
const api = {
  settings: { get: { query: async () => ({}) } },
  quota: { summary: { query: async () => [] } },
} as unknown as PodiumClientApi
const principal = (name: string) => asClientPrincipal(asUserId(name))
const alice = principal('pool-alice')
const bob = principal('pool-bob')
let root: Root
let container: HTMLDivElement
let shown: MobxPool | null
let runtime: ClientRuntime | null
const errors: Error[] = []

function Probe(): null {
  shown = useWorklistPool()
  return null
}

const PrivacyEmailProbe = observer(function PrivacyEmailProbe() {
  const pool = useWorklistPool()
  const member = pool ? here(pool.model('member', 'pool-alice')) : undefined
  return <p>{member?.email ?? 'No member email'}</p>
})

const replicaFactory = vi.fn(() => {
  const cache = new ScenarioCache()
  cache.put('issueProjection', id, corpus.issueProjections.find((row) => row.id === id)!)
  return createKernelReplica({
    cache,
    side: createSideCache({ storage: memoryStorage(), enumerateKeys: () => [] }),
  })
})

function binding(next: ClientRuntime): () => void {
  runtime = next
  return attachWorklistPool(next, (error) => errors.push(error))
}

function render(
  who: ClientPrincipal | null = alice,
  options: { config?: typeof config; strict?: boolean; privacy?: boolean } = {},
): void {
  const provider = (
    <StoreProvider
      principal={who}
      config={options.config ?? config}
      api={api}
      createReplicaFn={replicaFactory}
      onFatalError={() => {}}
      networkEnabled={false}
      attachRuntime={binding}
    >
      <Probe />
      {options.privacy && <PrivacyEmailProbe />}
    </StoreProvider>
  )
  act(() => root.render(options.strict ? <StrictMode>{provider}</StrictMode> : provider))
}

async function ready(): Promise<MobxPool> {
  await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(shown).not.toBeNull()
  })
  return shown!
}

beforeEach(() => {
  shown = null
  runtime = null
  errors.length = 0
  replicaFactory.mockClear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  shown = null
  runtime = null
  vi.restoreAllMocks()
})

describe('StoreProvider owns the sidebar pool', () => {
  it('builds exactly one pool from its own runtime and replica and reuses it on rerender', async () => {
    const create = vi.spyOn(runtimePool, 'createRuntimeWorklistPool')
    render()
    const pool = await ready()
    expect(create).toHaveBeenCalledTimes(1)
    // Both client transaction kinds belong to the pool.
    expect(create).toHaveBeenCalledExactlyOnceWith(runtime, {
      ...screenOptions(poolBackedScreens, runtime!),
      startup: { issueIds: [], yieldToHost: expect.any(Function) },
    })
    expect(replicaFactory).toHaveBeenCalledTimes(1)
    expect(runtime!.replica).toBe(referenceState(runtime!).replica)
    render()
    expect(await ready()).toBe(pool)
    expect(create).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([])
  })

  it('keeps both transaction owners when a retired revert URL is opened', async () => {
    const previous = window.location.href
    history.replaceState(null, '', '/?poolTransactions=0')
    const create = vi.spyOn(runtimePool, 'createRuntimeWorklistPool')
    try {
      render()
      await ready()
      const attached = create.mock.results[0]!.value
      expect(attached.transactions.pending.byRow('sessions')).toBeDefined()
      expect(attached.transactions.pending.byRow('issueProjections')).toBeDefined()
      expect(errors).toEqual([])
    } finally {
      history.replaceState(null, '', previous)
    }
  })

  it.each([
    'principal',
    'sign-out',
    'rebuild',
  ] as const)('disposes the old pool before runtime destruction on %s', async (change) => {
    render()
    const old = await ready()
    const dispose = vi.spyOn(old, 'dispose')
    const destroy = vi.spyOn(runtime!, 'dispose').mockImplementation(function (
      this: ClientRuntime,
    ) {
      expect(dispose).toHaveBeenCalledTimes(1)
      return originalDestroy.call(this)
    })
    const oldRuntime = runtime!
    render(
      change === 'sign-out' ? null : change === 'principal' ? bob : alice,
      change === 'rebuild' ? { config: { ...config } } : {},
    )
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(oldRuntime.isDisposed).toBe(true)
    if (change !== 'sign-out') expect(await ready()).not.toBe(old)
  })

  it('disposes the pool before runtime disposal on unmount', async () => {
    render()
    const pool = await ready()
    const disposePool = vi.spyOn(pool, 'dispose')
    vi.spyOn(runtime!, 'dispose').mockImplementation(function (this: ClientRuntime) {
      expect(disposePool).toHaveBeenCalledTimes(1)
      originalDispose.call(this)
    })
    act(() => root.render(null))
    expect(disposePool).toHaveBeenCalledTimes(1)
  })

  it('builds the workspace pool with retired overrides off', async () => {
    history.replaceState(
      null,
      '',
      '/?mobxSidebar=0&mobxPane=0&mobxHeader=0&mobxSessionPane=0&mobxBoard=0',
    )
    const create = vi.spyOn(runtimePool, 'createRuntimeWorklistPool')
    render()
    await ready()
    expect(create).toHaveBeenCalledTimes(1)
    expect(replicaFactory).toHaveBeenCalledTimes(1)
    history.replaceState(null, '', '/')
  })

  it('cancels an attachment disposed before its import resolves', async () => {
    const create = vi.spyOn(runtimePool, 'createRuntimeWorklistPool')
    render()
    render(null)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(create).not.toHaveBeenCalled()
    expect(errors).toEqual([])
  })

  it('StrictMode re-arms the attachment without keeping the discarded pool', async () => {
    const create = vi.spyOn(runtimePool, 'createRuntimeWorklistPool')
    render(alice, { strict: true })
    await ready()
    expect(create).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([])
  })
})

const originalDestroy = ClientRuntime.prototype.dispose
const originalDispose = ClientRuntime.prototype.dispose

it('keeps admin People email after refresh and erases it from models and screen on account switch', async () => {
  render(alice)
  const adminPool = await ready()
  const directory = new MemberDirectory(adminPool),
    roster = new MemberRoster(adminPool)
  await act(async () => {
    await directory.read(async () => ({
      members: [
        { id: 'pool-alice', displayName: 'Alice', role: 'admin', email: 'alice@example.com' },
      ],
      invites: [],
      currentMemberId: 'pool-alice',
    }))
    await roster.read(async () => ({
      members: [{ id: 'pool-alice', displayName: 'Alice', role: 'admin' }],
      currentMemberId: 'pool-alice',
    }))
  })
  expect(directory.members[0]?.email).toBe('alice@example.com')
  render(alice, { privacy: true })
  expect(container.textContent).toContain('alice@example.com')
  render(bob, { privacy: true })
  expect(container.textContent).not.toContain('alice@example.com')
  const memberPool = await ready()
  expect(memberPool).not.toBe(adminPool)
  const publicRoster = new MemberRoster(memberPool)
  await act(async () => {
    await publicRoster.read(async () => ({
      currentMemberId: 'pool-bob',
      members: [
        { id: 'pool-alice', displayName: 'Alice', role: 'admin' },
        { id: 'pool-bob', displayName: 'Bob', role: 'member' },
      ],
    }))
  })
  expect(here(memberPool.model('member', 'pool-alice'))?.email).toBeUndefined()
  expect(container.textContent).not.toContain('alice@example.com')
  expect(container.textContent).toContain('No member email')
  publicRoster.dispose()
  directory.dispose()
  roster.dispose()
})
