import { MemberView } from '@podium/model'
import { autorun } from 'mobx'
import { expect, test } from 'vitest'
import { isGone, requireHere } from './lookup'
import { MemberDirectory, type MemberDirectoryAnswer } from './member-directory'
import { type MemberRosterAnswer, memberRoster } from './member-roster'
import { MobxPool } from './pool'

const fullMember = (id: string, disabledAt: string | null = null): MemberView => ({
  id,
  displayName: id,
  role: 'member',
  email: `${id}@example.test`,
  accountId: `account-${id}`,
  avatar: `avatar-${id}`,
  createdAt: '2026-01-01T00:00:00Z',
  disabledAt,
})
const adminAnswer = (members: MemberView[]): MemberDirectoryAnswer => ({
  members,
  currentMemberId: 'admin',
  invites: [],
  actions: { active: ['setRole'] },
})

test.each([
  'active',
  'invited',
  'disabled',
  'removed',
] as const)('membership status %s owns its label and active roster membership, regardless of disabledAt', async (status) => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const directory = new MemberDirectory(pool)
  try {
    for (const disabledAt of [null, '2026-02-01T00:00:00Z']) {
      const row = MemberView.parse({ ...fullMember('person', disabledAt), status })
      await directory.read(async () => adminAnswer([row]))
      const model = requireHere(pool.model('member', 'person'))
      expect(model.status).toBe(status)
      expect(model.membershipStatus).toBe(status)
      expect(model.statusLabel).toBe(
        { active: 'Active', invited: 'Invited', disabled: 'Disabled', removed: 'Removed' }[status],
      )
      expect(memberRoster(pool).members.map((member) => member.id)).toEqual(
        status === 'active' ? ['person'] : [],
      )
    }
  } finally {
    directory.dispose()
    pool.dispose()
  }
})

test.each([
  [null, 'active', 'Active'],
  ['2026-02-01T00:00:00Z', 'disabled', 'Disabled'],
] as const)('older servers without status keep the disabledAt fallback (%s)', async (disabledAt, status, label) => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const directory = new MemberDirectory(pool)
  try {
    await directory.read(async () => adminAnswer([fullMember('person', disabledAt)]))
    expect(directory.members[0]?.membershipStatus).toBe(status)
    expect(directory.members[0]?.statusLabel).toBe(label)
  } finally {
    directory.dispose()
    pool.dispose()
  }
})

test('an open member model follows disable, removal and reinvitation through joining again', async () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const directory = new MemberDirectory(pool)
  const labels: string[] = []
  await directory.read(async () => adminAnswer([{ ...fullMember('person'), status: 'active' }]))
  const model = requireHere(pool.model('member', 'person'))
  const stop = autorun(() => labels.push(model.statusLabel))
  try {
    for (const status of ['disabled', 'removed', 'invited', 'active'] as const) {
      await directory.read(async () =>
        adminAnswer([{ ...fullMember('person', '2026-02-01T00:00:00Z'), status }]),
      )
      expect(directory.members[0]).toBe(model)
    }
    expect(labels).toEqual(['Active', 'Disabled', 'Removed', 'Invited', 'Active'])
  } finally {
    stop()
    directory.dispose()
    pool.dispose()
  }
})

test.each([
  'roster',
  'directory',
] as const)('a public %s refresh preserves admin member details and shared model identity', async (reader) => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const directory = new MemberDirectory(pool)
  const publicDirectory = new MemberDirectory(pool)
  const roster = memberRoster(pool)
  const active: MemberView = { ...fullMember('active'), status: 'active' }
  const disabled: MemberView = {
    ...fullMember('disabled', '2026-02-01T00:00:00Z'),
    status: 'disabled',
  }
  const answer = adminAnswer([active, disabled])
  try {
    await directory.read(async () => answer)
    await publicDirectory.read(async () => answer)
    const model = directory.members[0]
    const refreshed = { id: active.id, displayName: 'Renamed', role: 'admin' }
    const publicAnswer: MemberRosterAnswer = {
      members: [refreshed],
      currentMemberId: 'admin',
    }
    await (reader === 'roster' ? roster : publicDirectory).read(async () => publicAnswer)

    expect(requireHere(pool.row('member', active.id))).toEqual({ ...active, ...refreshed })
    expect(directory.members[0]).toBe(model)
    expect(roster.members[0]).toBe(model)
    expect(model?.displayName).toBe('Renamed')
    expect(model?.role).toBe('admin')
    expect(model?.status).toBe('active')
    expect(requireHere(pool.row('member', disabled.id))).toEqual(disabled)
    expect(directory.members.map((member) => member.id)).toEqual(['active', 'disabled'])
    expect(directory.actionsFor(active.id)).toEqual(['setRole'])
    expect(roster.nameOf(disabled.id)).toBeUndefined()
  } finally {
    directory.dispose()
    publicDirectory.dispose()
    pool.dispose()
  }
})

test('leaving the active roster keeps the member in an open admin list', async () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const directory = new MemberDirectory(pool)
  const roster = memberRoster(pool)
  const active = fullMember('active')
  const departing = fullMember('departing')
  try {
    await directory.read(async () => adminAnswer([active, departing]))
    const activeModel = directory.members[0]
    const model = directory.members[1]
    await roster.read(async () => ({ members: [active], currentMemberId: 'admin' }))

    expect(directory.members[1]).toBe(model)
    expect(requireHere(pool.row('member', departing.id))).toEqual(departing)
    expect(roster.members.map((member) => member.id)).toEqual(['active'])
    expect(roster.shared).toBe(false)
    expect(roster.nameOf(departing.id)).toBeUndefined()

    // Only a full admin list is authoritative about record removal and
    // optional fields that have been cleared since its previous answer.
    const cleared: MemberView = {
      id: active.id,
      displayName: 'Active',
      role: 'member',
      email: null,
    }
    await directory.read(async () => adminAnswer([cleared]))
    expect(directory.members[0]).toBe(activeModel)
    expect(requireHere(pool.row('member', active.id))).toEqual(cleared)
    expect(isGone(pool.model('member', departing.id))).toBe(true)
  } finally {
    directory.dispose()
    pool.dispose()
  }
})

test('a public roster can reactivate a member without inventing admin details', async () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const directory = new MemberDirectory(pool)
  const roster = memberRoster(pool)
  const disabled = fullMember('disabled', '2026-02-01T00:00:00Z')
  try {
    await directory.read(async () => adminAnswer([disabled]))
    const model = directory.members[0]
    expect(roster.members).toEqual([])
    await roster.read(async () => ({
      members: [
        { id: disabled.id, displayName: 'Enabled again', role: 'member' },
        { id: 'new', displayName: 'New member', role: 'member' },
      ],
      currentMemberId: 'admin',
    }))

    expect(roster.members.map((member) => member.id)).toEqual([disabled.id, 'new'])
    expect(roster.members[0]).toBe(model)
    expect(roster.shared).toBe(true)
    expect(roster.nameOf(disabled.id)).toBe('Enabled again')
    expect(model?.disabledAt).toBe(disabled.disabledAt)
    expect(requireHere(pool.row('member', 'new'))).toEqual({
      id: 'new',
      displayName: 'New member',
      role: 'member',
    })

    await directory.read(async () => adminAnswer([{ ...disabled, disabledAt: null }]))
    expect(directory.members[0]).toBe(model)
    expect(model?.disabledAt).toBeNull()
  } finally {
    directory.dispose()
    pool.dispose()
  }
})

test('a member-readable directory exposes names and roles with no admin authority or invites', async () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const directory = new MemberDirectory(pool)
  await directory.read(async () => ({
    members: [{ id: 'alice', displayName: 'Alice', role: 'member' as const }],
    currentMemberId: 'alice',
  }))
  expect(directory.members.map((member) => [member.displayName, member.role])).toEqual([
    ['Alice', 'member'],
  ])
  expect(directory.invites).toEqual([])
  expect(directory.capabilities).toBeUndefined()
  expect(directory.hasOwnCredential).toBe(false)
  expect(directory.actionsFor('alice')).toEqual([])
  expect(memberRoster(pool).nameOf('alice')).toBe('Alice')
  directory.dispose()
  pool.dispose()
})

test('an admin directory supplies active roster names without losing full member fields', async () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const directory = new MemberDirectory(pool)
  const member = (id: string, disabledAt: string | null) => ({
    id,
    displayName: id,
    role: 'member',
    email: `${id}@example.com`,
    disabledAt,
  })
  await directory.read(
    async () =>
      ({
        members: [member('active', null), member('disabled', '2026-01-01')],
        currentMemberId: 'admin',
        invites: [],
        hasOwnCredential: true,
        actions: { active: ['setRole'] },
      }) as MemberDirectoryAnswer,
  )
  const roster = memberRoster(pool)
  expect(roster.members.map((member) => member.id)).toEqual(['active'])
  expect(directory.members.map((member) => member.email)).toEqual([
    'active@example.com',
    'disabled@example.com',
  ])
  expect(directory.actionsFor('active')).toEqual(['setRole'])
  directory.dispose()
  pool.dispose()
})

test.each([
  [null, ['signOutEverywhere']],
  ['https://accounts.example/account', []],
] as const)('self sign-out everywhere stays on the account page when there is one (%s)', async (accountUrl, expected) => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const directory = new MemberDirectory(pool)
  await directory.read(async () => ({
    ...adminAnswer([fullMember('admin')]),
    actions: { admin: ['signOutEverywhere'] },
    capabilities: {
      version: 1,
      passwordSignIn: true,
      providers: [],
      selfSignUp: false,
      invitationDelivery: 'link',
      passwordReset: 'admin-link',
      emailVerification: false,
      organisations: false,
      sameMachineSignIn: accountUrl === null,
      adminSignOutEverywhere: true,
      adminEndDeviceSignIn: true,
      accountUrl,
    },
  }))
  expect(directory.actionsFor('admin')).toEqual(expected)
  directory.dispose()
  pool.dispose()
})
