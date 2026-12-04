import { afterEach, expect, it } from 'vitest'
import { instanceKey } from '../../sync/src/replica/cache-state'
import { createIssuePageViews, type IssuePageRow } from './issue-page'
import { LOADING } from './loading'
import { requireHere } from './lookup'
import {
  BODY_KINDS,
  bodyOf,
  type EmptyDevice,
  FULL_BODIES,
  openEmptyDevice,
  putIssueWithBodies,
  requestKey,
} from './test-support/empty-device.test.fixture'

const ROOT = 'i1'
const ARTIFACTS = bodyOf('issuePanelArtifact', ROOT)
const devices: EmptyDevice[] = []
afterEach(() => {
  for (const device of devices.splice(0)) device.dispose()
})

async function deviceWithArtifacts(empty = false) {
  const device = await openEmptyDevice({
    world(server) {
      server.kindTokens = { issuePanelArtifact: 'v1' }
      putIssueWithBodies(
        server,
        ROOT,
        {},
        {
          ...FULL_BODIES,
          artifacts: empty ? [] : FULL_BODIES.artifacts,
        },
      )
      putIssueWithBodies(server, 'other')
    },
  })
  devices.push(device)
  return device
}

function openPage(device: EmptyDevice) {
  let answer: IssuePageRow['issue']['panelArtifacts'] = LOADING
  let reading: ReturnType<typeof device.pool.collections.reading> = 'loading'
  const opening = device.observe(
    () => {
      const views = createIssuePageViews(device.pool)
      return { row: views.row(ROOT), close: () => views.dispose() }
    },
    ({ row }) => {
      answer = row.issue.panelArtifacts
      reading = device.pool.collections.reading(answer, [ARTIFACTS])
    },
  )
  return {
    close: opening.close,
    get answer() {
      return answer
    },
    get reading() {
      return reading
    },
    paths() {
      return answer === LOADING ? LOADING : answer.map((artifact) => artifact.path)
    },
  }
}

it('holds and loads only this issue attachment collection and returns the shared models', async () => {
  const device = await deviceWithArtifacts()
  expect(device.pool.issueObject(ROOT).panelArtifacts).toBe(LOADING)
  expect(device.requested()).toEqual([])
  const page = openPage(device)
  expect(page.answer).toBe(LOADING)
  await device.untilIdle()

  expect(page.paths()).toEqual(['proof.html'])
  expect(device.requestedKeys()).toEqual([requestKey(ARTIFACTS)])
  expect(page.answer).toBe(device.pool.issueObject(ROOT).panelArtifacts)
  expect(page.answer !== LOADING && page.answer[0]).toBe(
    requireHere(device.pool.model('issuePanelArtifact', `${ROOT}-artifact-0`)),
  )
  for (const kind of BODY_KINDS)
    expect(device.holds(bodyOf(kind, ROOT))).toBe(kind === 'issuePanelArtifact')
  expect(device.replica.heldForTest()).toContain(instanceKey(ARTIFACTS))
  page.close()
  expect(device.replica.heldForTest()).not.toContain(instanceKey(ARTIFACTS))
})

it('keeps an empty collection observed and follows attachments added and removed while open', async () => {
  const device = await deviceWithArtifacts(true)
  const page = openPage(device)
  expect(page.answer).toBe(LOADING)
  await device.untilIdle()
  expect(page.answer).toEqual([])
  expect(page.reading).toBe('here')
  expect(device.replica.heldForTest()).toContain(instanceKey(ARTIFACTS))

  const from = device.server.head
  const artifact = {
    id: 'later',
    issueId: ROOT,
    position: 0,
    path: 'report.pdf',
    addedAt: '2026-11-18T12:00:00Z',
    artifactId: 'uploaded-report',
    entry: 'report.pdf',
  }
  device.server.put('issuePanelArtifact', artifact.id, artifact)
  device.server.put('issuePanelArtifact', 'unopened', {
    ...artifact,
    id: 'unopened',
    issueId: 'other',
  })
  await device.replica.receive(device.server.frameSince(from))
  await device.untilIdle()
  expect(page.paths()).toEqual(['report.pdf'])
  expect(device.pool.row('issuePanelArtifact', 'unopened')).toEqual({
    kind: 'gone',
    reason: 'not-visible',
  })
  expect(device.requestedKeys()).toEqual([requestKey(ARTIFACTS)])

  const removedFrom = device.server.head
  device.server.drop('issuePanelArtifact', artifact.id)
  await device.replica.receive(device.server.frameSince(removedFrom))
  await device.untilIdle()
  expect(page.answer).toEqual([])
})

it('reports unloaded attachments as offline, recovers, and retains the loaded answer offline', async () => {
  const device = await deviceWithArtifacts()
  device.offline()
  const page = openPage(device)
  await device.untilIdle()
  expect(page.answer).toBe(LOADING)
  expect(page.reading).toBe('offline')
  expect(device.requested()).toEqual(device.refused())
  expect(device.holds(ARTIFACTS)).toBe(false)

  device.online()
  await device.untilIdle()
  expect(page.paths()).toEqual(['proof.html'])
  expect(page.reading).toBe('here')
  device.offline()
  expect(page.paths()).toEqual(['proof.html'])
})

it('keeps a stale snapshot visible through a gap and replaces its attachments on recovery', async () => {
  const device = await deviceWithArtifacts()
  const page = openPage(device)
  await device.untilIdle()
  const before = page.answer
  let release = () => {}
  device.server.gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const gap = device.replica.receive({
    kind: 'resync-required',
    feedId: device.server.feedId,
    epoch: device.server.epoch,
  })
  // Let the recovery invalidate markers, but keep its answer behind the gate.
  await device.untilIdle()
  expect(page.answer).toBe(before)
  expect(page.reading).toBe('refreshing')
  device.server.drop('issuePanelArtifact', `${ROOT}-artifact-0`)
  device.server.put('issuePanelArtifact', 'replacement', {
    id: 'replacement',
    issueId: ROOT,
    position: 0,
    path: 'new.pdf',
    addedAt: '2026-11-18T12:00:00Z',
  })
  release()
  await gap
  await device.untilIdle()
  expect(page.paths()).toEqual(['new.pdf'])
  expect(page.reading).toBe('here')
})

it('uses the sync kind-shape recovery for changed attachment schema tokens', async () => {
  const device = await deviceWithArtifacts()
  const page = openPage(device)
  await device.untilIdle()
  device.server.kindTokens = { issuePanelArtifact: 'v2' }
  const collections = device.server.collections.bind(device.server)
  // A shape change need not move the feed number or edit the source row.
  device.server.collections = async function* (requests) {
    for await (const chunk of collections(requests))
      yield {
        ...chunk,
        changes: chunk.changes.map((change) =>
          change.entity === 'issuePanelArtifact'
            ? { ...change, payload: { ...(change.payload as object), path: 'reshaped.pdf' } }
            : change,
        ),
      }
  }
  device.replica.observeKindTokens(device.server.kindTokens)
  await device.untilIdle()
  expect(page.paths()).toEqual(['reshaped.pdf'])
  expect(page.reading).toBe('here')
})

it('drops attachment visibility after the authority revokes the issue on rescope', async () => {
  const device = await deviceWithArtifacts()
  let issue = device.pool.model('issue', ROOT)
  device.observe(
    () => null,
    () => {
      issue = device.pool.model('issue', ROOT)
    },
  )
  const page = openPage(device)
  await device.untilIdle()
  expect(page.paths()).toEqual(['proof.html'])
  device.server.drop('issuePanelArtifact', `${ROOT}-artifact-0`, 'evict')
  device.server.drop('issueProjection', ROOT, 'evict')
  await device.replica.receive({
    kind: 'rescope',
    feedId: device.server.feedId,
    epoch: device.server.epoch,
  })
  await device.untilIdle()
  expect(page.answer).toEqual([])
  expect(issue).toEqual({ kind: 'gone', reason: 'not-visible' })
})
