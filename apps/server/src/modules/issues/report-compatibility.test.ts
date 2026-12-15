import { actorUser, firstAdminMemberId } from '@podium/model'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { appRouter } from '../../router'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { authoritySnapshot } from '../../test-support/authority-snapshot'
import { OPERATOR, permissiveFixturePrincipal } from '../../test-support/capabilities'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { openTestStore } from '../../test-support/open-test-store'
import { requestPartsOf } from '../../test-support/request-parts'
import { seedRows } from '../../test-support/seed-rows'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
})

async function fixture() {
  const registry = await SessionRegistry.create(
    await openTestStore(':memory:', TEST_MACHINE_ID),
    undefined,
    {
      instanceId: 'default',
    },
  )
  registries.push(registry)
  await seedRows(
    registry.sessionStore,
    async () => await registry.sessionStore.repos.addRepo('/report-fixture', TEST_MACHINE_ID),
  )
  // This report-only fixture has no daemon to answer automatic base-branch probes.
  await seedRows(
    registry.sessionStore,
    async () =>
      await registry.sessionStore.repos.setRepoDefaultParentBranch(
        TEST_MACHINE_ID,
        '/report-fixture',
        'main',
      ),
  )
  const user = firstAdminMemberId()
  const capability = { ...OPERATOR, actorUser: user, onBehalfOf: user }
  const api = appRouter.createCaller({
    ...requestPartsOf(registry),
    repos: {} as never,

    capability,
    principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, capability, {
      parentSessionOf: () => undefined,
    }),
  }).issues
  return { registry, api, user }
}

it('keeps requested issue JSON fields on create, update, get, list and tree', async () => {
  const { registry, api } = await fixture()
  const created = await api.create({
    repoPath: '/report-fixture',
    title: 'Report contract fixture',
    description: 'Plain text body',
    type: 'task',
    startNow: false,
  })
  const child = await api.create({
    repoPath: '/report-fixture',
    title: 'Child fixture',
    parentId: created.id,
    startNow: false,
  })
  await api.addComment({ id: created.id, body: 'Comment fetched separately' })
  const updated = await api.update({
    id: created.id,
    patch: { brief: 'Plain text note' },
  })
  const shown = await api.get({ id: created.id })
  const listed = (await api.list({ repoPath: '/report-fixture' })).find(
    (row) => row.id === created.id,
  )
  const required = {
    id: created.id,
    title: 'Report contract fixture',
    description: 'Plain text body',
    repoPath: '/report-fixture',
    displayRef: expect.any(String),
    revision: expect.any(Number),
    stage: 'backlog',
    worktreePath: null,
    branch: null,
    origin: 'human',
    audience: 'human',
    draft: false,
    readAt: null,
    tuckedAt: null,
    commentCount: 1,
    childCount: 1,
    childDoneCount: 0,
    brief: 'Plain text note',
    deps: [],
    dependents: [{ id: child.id, type: 'parent-child' }],
    ready: true,
    blocked: false,
    deferred: false,
  }
  for (const result of [updated, shown, listed]) {
    const json = JSON.parse(JSON.stringify(result))
    expect(json).toMatchObject(required)
    for (const key of [
      'owner',
      'visibility',
      'createdBy',
      'lastLifecycleActor',
      'asked',
      'intentOrigin',
      'isDraftVessel',
      // A pin is the reader's own `pin` record (POD-6692), never a report field.
      'pinned',
    ]) {
      expect(json).not.toHaveProperty(key)
    }
  }
  expect(created).toMatchObject({
    commentCount: 0,
    childCount: 0,
    draft: false,
    origin: 'human',
  })
  const tree = await api.tree({ id: created.id, maxNodes: 1000 })
  expect(tree.root).toMatchObject({
    id: created.id,
    title: created.title,
    description: 'Plain text body',
    closed: false,
    ready: true,
    blocked: false,
    blocksDeps: [],
    sessions: [],
    omittedChildren: 0,
    children: [expect.objectContaining({ id: child.id, children: [] })],
  })
  const snapshot = await authoritySnapshot(registry)
  // The description is a record of its own, off the issue record (POD-6921).
  expect(snapshot.issueProjections?.find((row) => row.id === created.id)).not.toHaveProperty(
    'description',
  )
  expect(snapshot.issueDescriptions?.find((row) => row.id === created.id)).toEqual({
    id: created.id,
    text: 'Plain text body',
  })
})

it('records the authenticated asking user without inventing a session delivery address', async () => {
  const { registry, api, user } = await fixture()
  const issue = await api.create({
    repoPath: '/report-fixture',
    title: 'Question fixture',
    startNow: false,
  })
  const report = await api.setNeedsHuman({
    id: issue.id,
    question: 'Which option?',
    options: ['One', 'Two'],
  })
  expect(report).toMatchObject({
    needsHuman: true,
    humanQuestion: 'Which option?',
    humanQuestionOptions: ['One', 'Two'],
  })
  expect(report.humanQuestionAskedBy).toBeUndefined()
  const row = await registry.sessionStore.issues.getIssue(issue.id)
  expect(row?.humanQuestionAttribution).toEqual({ actor: actorUser(user), onBehalfOf: user })
  const snapshot = await authoritySnapshot(registry)
  expect(snapshot.issueProjections?.find((row) => row.id === issue.id)?.asked).toMatchObject({
    question: 'Which option?',
    attribution: { actor: actorUser(user), onBehalfOf: user },
  })
})

it('joins an issue list once per request and never counts comments per issue', async () => {
  const { registry, api } = await fixture()
  for (let index = 0; index < 12; index++) {
    await api.create({
      repoPath: '/report-fixture',
      title: `Report fixture ${index}`,
      startNow: false,
    })
  }
  const repository = registry.sessionStore.issues
  // One batched read per join for the listed rows (POD-6191), never one per row.
  const deps = vi.spyOn(repository, 'depsFromIssues')
  const labels = vi.spyOn(repository, 'labelsOfIssues')
  const counts = vi.spyOn(repository, 'commentCountsOfIssues')
  const scalar = vi.spyOn(repository, 'countIssueComments')
  try {
    expect(await api.list({ repoPath: '/report-fixture' })).toHaveLength(12)
    expect(deps).toHaveBeenCalledTimes(1)
    expect(labels).toHaveBeenCalledTimes(1)
    expect(counts).toHaveBeenCalledTimes(1)
    expect(scalar).not.toHaveBeenCalled()
  } finally {
    for (const spy of [deps, labels, counts, scalar]) spy.mockRestore()
  }
})

it('keeps labels, hierarchy and comments fresh across report and tree reads', async () => {
  const { registry, api } = await fixture()
  const parent = await api.create({
    repoPath: '/report-fixture',
    title: 'Cached report parent',
    startNow: false,
  })
  const read = async () =>
    (await api.list({ repoPath: '/report-fixture' })).find((row) => row.id === parent.id)!
  expect(await read()).toMatchObject({ labels: [], commentCount: 0, childCount: 0 })
  expect(await read()).not.toHaveProperty('pinned')
  await seedRows(
    registry.sessionStore,
    async () => await registry.sessionStore.issues.setIssueLabels(parent.id, ['alpha']),
  )
  expect(await read()).toMatchObject({ labels: ['alpha'] })
  await seedRows(
    registry.sessionStore,
    async () => await registry.sessionStore.issues.setIssueLabels(parent.id, ['beta']),
  )
  await api.addComment({ id: parent.id, body: 'Fresh comment count' })
  const child = await api.create({
    repoPath: '/report-fixture',
    title: 'Fresh child count',
    parentId: parent.id,
    startNow: false,
  })
  await api.update({ id: parent.id, patch: { title: 'Changed report parent' } })
  expect(await read()).toMatchObject({
    title: 'Changed report parent',
    labels: ['beta'],
    commentCount: 1,
    childCount: 1,
    childDoneCount: 0,
  })
  await api.close({ id: child.id })
  expect(await read()).toMatchObject({ childCount: 1, childDoneCount: 1 })
  const labels = vi.spyOn(registry.sessionStore.issues, 'labelsOfIssues')
  const counts = vi.spyOn(registry.sessionStore.issues, 'commentCountsOfIssues')
  try {
    expect((await api.tree({ id: parent.id, maxNodes: 1000 })).totalNodes).toBe(2)
    // Authorization reads the root's metadata, and the tree builds from its
    // own scoped rows. Neither needs a full report's label/comment joins.
    expect(labels).not.toHaveBeenCalled()
    expect(counts).not.toHaveBeenCalled()
  } finally {
    labels.mockRestore()
    counts.mockRestore()
  }
})
