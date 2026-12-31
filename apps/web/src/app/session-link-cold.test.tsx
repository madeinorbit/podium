import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider, useClientRuntime } from '@podium/client-core/react'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import { emptyWorkspace, openTab } from '@podium/client-core/values'
import { asUserId } from '@podium/model/browser'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { StartupWorkspaceGate } from '@/app/StartupWorkspaceGate'
import { attachWorklistPool, useWorklistPool } from '@/app/store-worklist-pool'
import { PoolSidebarUnified } from '@/features/worklist/pool-sidebar'
import { openEmptyDevice } from '@/test-support/empty-device'
import * as startupScheduler from '../../../../packages/client-graph/src/host/startup-scheduler'
import {
  ISSUE,
  issueValue,
} from '../../../../packages/client-graph/src/test-support/device.test.fixture'
import {
  LONG_AGO,
  session as sessionValue,
} from '../../../../packages/sync/src/conformance/collection-server'
import { createSidebarFixture } from '../../test/sidebar-fixture'

// A link to a chat of an old task, on a device whose first download holds neither.
const LINKED = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'
/** The chat this browser showed last. */
const NEWEST = '00000000-0000-4000-8000-000000000003'

let runtime: ClientRuntime
let attached = false
let device: Awaited<ReturnType<typeof openEmptyDevice>> | undefined
const errors: Error[] = []

function Probe() {
  runtime = useClientRuntime()
  attached = useWorklistPool() !== null
  return null
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  device?.dispose()
  device = undefined
  attached = false
  errors.length = 0
  localStorage.clear()
  history.replaceState(null, '', '/')
})

const old = (id: string, fields: Record<string, unknown> = {}) =>
  issueValue(id, { stage: 'done', closedAt: LONG_AGO, updatedAt: LONG_AGO, ...fields })

const name = (pane: string | null): string =>
  pane === LINKED
    ? 'the linked chat'
    : pane === NEWEST || pane === OTHER
      ? 'another chat'
      : (pane ?? 'nothing')

/** What the person sees at every step. */
let seen: string[] = []

interface Start {
  /** The task of the linked chat, by its depth in the tree. */
  readonly task: 'root' | 'mid' | 'leaf'
  /** The task this browser showed last, and whether a chat was open in it. */
  readonly before: 'nothing' | 'another chat' | 'an empty task'
  /** The app opens while the device is empty and its first download runs. */
  readonly downloading?: boolean
  /** The pool is still being filled when the link's records arrive (a large install). */
  readonly filling?: boolean
}

async function openLink({ task: linkedIssue, before, downloading, filling }: Start) {
  seen = []
  let fill: (() => unknown) | undefined
  if (filling)
    vi.spyOn(startupScheduler, 'afterStartupPaint').mockImplementation((task) => {
      fill = task
      return () => {}
    })
  history.replaceState(null, '', `/workspace?pane=${LINKED}`)
  const fixture = createSidebarFixture(3, Date.parse('2026-10-05T12:00:00Z'), true, 'cold-viewer')
  device = await openEmptyDevice({
    startOffline: downloading,
    chunkRows: 2,
    world(server) {
      server.put(ISSUE, 'root', old('root'))
      server.put(ISSUE, 'mid', old('mid', { parentId: 'root' }))
      server.put(ISSUE, 'leaf', old('leaf', { parentId: 'mid' }))
      const put = (id: string, issueId: string) =>
        server.put(
          'session',
          id,
          sessionValue(id, { issueId, status: 'exited', cwd: '/old' }) as Record<string, unknown>,
        )
      for (let at = 0; at < 20; at++) server.put(ISSUE, `new-${at}`, issueValue(`new-${at}`))
      put(LINKED, linkedIssue)
      put(OTHER, 'root')
      server.put(
        'session',
        NEWEST,
        sessionValue(NEWEST, { issueId: 'new-0', cwd: '/new' }) as Record<string, unknown>,
      )
    },
  })
  if (before !== 'nothing') {
    const storage = device.facade.deviceStorage()
    storage.storage.setItem(
      `${storage.keyPrefix}.ui.v1`,
      JSON.stringify({
        version: 1,
        selectedIssueId: 'new-0',
        workspaces: {
          'mission:root': openTab(emptyWorkspace('mission:root'), OTHER, { permanent: true }),
          ...(before === 'another chat' && {
            'mission:new-0': openTab(emptyWorkspace('mission:new-0'), NEWEST, { permanent: true }),
          }),
        },
        devicePrefs: {
          'podium.worklist.viewport.v1': JSON.stringify({
            version: 1,
            sections: [{ key: 'repo-1', ids: ['new-0', 'new-1'] }],
          }),
        },
      }),
    )
  }
  device.rows.dispose()
  device.pool.dispose()
  render(
    <StoreProvider
      principal={asClientPrincipal(asUserId('cold-viewer'))}
      config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
      api={fixture.api}
      createReplicaFn={() => device!.facade}
      networkEnabled={false}
      onFatalError={(error) => {
        throw new Error(error)
      }}
      attachRuntime={(owner) => attachWorklistPool(owner, (error) => errors.push(error))}
    >
      <Probe />
      <StartupWorkspaceGate>
        <div />
      </StartupWorkspaceGate>
      <PoolSidebarUnified />
    </StoreProvider>,
  )
  const note = () => {
    const address = new URLSearchParams(window.location.search).get('pane')
    const state = `address ${name(address)}, shows ${name(runtime.ui.paneA)}`
    if (seen.at(-1) !== state) seen.push(state)
  }
  const watch = setInterval(note, 0)
  if (downloading) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      device!.online()
      await device!.untilIdle()
    })
  }
  if (filling) {
    await waitFor(() => expect(fill).toBeDefined())
    for (let turn = 0; turn < 10; turn++)
      await act(async () => {
        await device!.untilIdle()
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
    note()
    await act(async () => {
      await fill!()
    })
  }
  await waitFor(() => expect(attached).toBe(true))
  for (let turn = 0; turn < 25; turn++)
    await act(async () => {
      await device!.untilIdle()
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  clearInterval(watch)
  note()
}

const CASES: Start[] = (['root', 'mid', 'leaf'] as const).flatMap((task) => [
  { task, before: 'nothing', downloading: true },
  { task, before: 'another chat', downloading: true },
  { task, before: 'another chat' },
  { task, before: 'another chat', filling: true },
  { task, before: 'an empty task', filling: true },
])

// The address stays, and what was open before never stands in for the link (POD-9586).
it.each(CASES)('a first link to a chat of an old task opens that chat: %o', async (start) => {
  await openLink(start)
  expect(seen.at(-1)).toBe('address the linked chat, shows the linked chat')
  expect(
    seen.filter(
      (step) =>
        step !== 'address the linked chat, shows nothing' &&
        step !== 'address the linked chat, shows the linked chat',
    ),
  ).toEqual([])
  expect(runtime.ui.selectedIssueId).toBe(start.task)
  expect(runtime.ui.workspaceKey()).toBe('mission:root')
  expect(errors).toEqual([])
})
