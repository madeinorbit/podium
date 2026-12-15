import { ServerCapabilitiesContext } from '@podium/client-core/react/server-capabilities'
import type { MemberDirectoryAnswer } from '@podium/client-graph/member-directory'
import { cloudServer } from '@/test-support/auth-capabilities'
import '@/test-support/mock-request-pool.test.fixture'
import type { MemberView } from '@podium/model'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { accountCapabilities, passwordCapabilities } from '@/test-support/auth-capabilities'
import { MembersSection } from './members'
import type { SupportAnswer } from './members-support'

const frame = vi.hoisted(() => ({ openTakeover: vi.fn(), closeTakeover: vi.fn() }))
const viewer = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'loading' | 'error',
  sections: ['people'],
  retry: vi.fn(),
}))
const keys = vi.hoisted(() => ({ query: vi.fn(async () => []), share: vi.fn(async () => ({})) }))
vi.mock('../settings-frame', () => ({
  useSettingsFrame: () => frame,
  SettingsPageActions: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../admin-viewer', () => ({ useAdminSections: () => viewer }))
vi.mock('../stable-access', () => {
  const trpc = { accounts: { keys: { query: keys.query }, share: { mutate: keys.share } } }
  return { useSettingsTrpc: () => trpc, useSettingsClient: () => ({ setSettingsTab: vi.fn() }) }
})

const base = {
  currentMemberId: 'admin',
  hasOwnCredential: true,
  members: [
    // The inviting admin has an address: a password server asks for one before an invite.
    {
      id: 'admin',
      displayName: 'Owner',
      email: 'owner@example.com',
      role: 'admin',
      disabledAt: null,
    },
    {
      id: 'anna',
      displayName: 'Anna',
      email: 'anna@example.com',
      role: 'member',
      disabledAt: null,
    },
    { id: 'beth', displayName: 'Beth', email: null, role: 'member', disabledAt: '2026-01-01' },
  ],
  invites: [
    {
      id: 'inv_pending',
      email: 'pending@example.com',
      role: 'member',
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
  ],
  actions: {
    admin: ['signOutEverywhere'],
    anna: ['setRole', 'disable', 'remove', 'recovery', 'signOutEverywhere'],
    beth: ['enable'],
  },
}
function mockApi(
  options: {
    host?: boolean
    mail?: boolean
    account?: boolean
    password?: boolean
    refusal?: { path: string; error: string; planLimit?: object }
    /** `GET /auth/members/support`'s answer; absent: the server has no support (404). */
    support?: SupportAnswer
    member?: Partial<MemberView>
    invites?: MemberDirectoryAnswer['invites']
    actions?: string[]
  } = {},
) {
  const invites: MemberDirectoryAnswer['invites'] = structuredClone(options.invites ?? base.invites)
  const data = { ...structuredClone(base), invites }
  const member = data.members.find((person) => person.id === 'anna')
  if (!member) throw new Error('Expected the Anna fixture')
  Object.assign(member, options.member)
  if (options.actions) data.actions.anna = options.actions
  const capabilities = options.account
    ? {
        ...accountCapabilities,
        invitationDelivery: options.mail ? ('mail' as const) : ('link' as const),
      }
    : options.mail
      ? { ...passwordCapabilities, invitationDelivery: 'mail' as const }
      : passwordCapabilities
  data.hasOwnCredential = options.password ?? true
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const refusal = options.refusal && url.endsWith(options.refusal.path)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (!refusal && url.endsWith('/role')) {
      const member = data.members.find((member) => member.id === body.id)
      if (member) member.role = body.role
    }
    if (!refusal && url.endsWith('/invite') && body.memberId) {
      // The membership API replaces the link in the same transaction that creates it.
      data.invites = data.invites.filter((invite) => invite.memberId !== body.memberId)
      data.invites.push({
        id: 'inv_replacement',
        memberId: body.memberId,
        email: body.email ?? null,
        role: body.role,
        expiresAt: '2099-01-01T00:00:00.000Z',
      })
    }
    if (!refusal && url.endsWith('/revoke')) {
      if (!data.invites.some((invite) => invite.id === body.id))
        return {
          ok: false,
          status: 400,
          json: async () => ({ error: 'Link is invalid or no longer available' }),
        }
      data.invites = data.invites.filter((invite) => invite.id !== body.id)
    }
    if (url.endsWith('/members/support')) {
      const support = options.support
      return support
        ? { ok: true, status: 200, json: async () => support }
        : { ok: false, status: 404, json: async () => ({ error: 'Not found' }) }
    }
    if (url.endsWith('/support/end') && options.support) {
      options.support.grants = options.support.grants.filter((grant) => grant.id !== body.id)
    }
    return {
      ok: !refusal,
      status: refusal ? 409 : 200,
      json: async () =>
        refusal
          ? { error: options.refusal?.error, ...options.refusal?.planLimit }
          : url.endsWith('/status')
            ? {
                needsAuth: true,
                authed: true,
                userId: data.currentMemberId,
                memberId: data.currentMemberId,
                syncBoundaryId: 'fixture',
                capabilities,
                prompt: 'email-password',
              }
            : url.endsWith('/list')
              ? data
              : url.endsWith('/directory')
                ? {
                    currentMemberId: data.currentMemberId,
                    members: data.members
                      .filter((member) => !member.disabledAt)
                      .map(({ id, displayName, role }) => ({ id, displayName, role })),
                  }
                : url.endsWith('/admin/sign-ins')
                  ? {
                      signInsTotal: 1,
                      signIns: [
                        {
                          id: 'device-anna',
                          current: false,
                          memberId: 'anna',
                          deviceName: options.host ? 'Recovery device' : 'Anna’s phone',
                          platform: 'iOS',
                          kind: options.host ? 'host' : 'phone',
                          createdAt: '2026-01-01',
                          lastSeenAt: '2026-01-02',
                          expiresAt: '2099-01-01',
                        },
                      ],
                    }
                  : url.endsWith('/invite')
                    ? { url: 'https://workspace.example/#invite=new-secret', mailSent: true }
                    : url.endsWith('/recovery')
                      ? { url: 'https://workspace.example/#invite=reset-secret' }
                      : { ok: true },
    }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
async function openPerson(name = 'Anna', hosted = false) {
  render(<MembersSection />)
  fireEvent.click(await screen.findByRole('button', { name }))
  const flow = frame.openTakeover.mock.calls.at(-1)?.[0]
  expect(flow.title).toBe(name)
  const rendered = render(
    hosted ? (
      <ServerCapabilitiesContext.Provider value={cloudServer}>
        {flow.content}
      </ServerCapabilitiesContext.Provider>
    ) : (
      flow.content
    ),
  )
  return { ...rendered, ui: within(rendered.container) }
}
async function openInvite() {
  render(<MembersSection />)
  fireEvent.click(await screen.findByRole('button', { name: 'Invite' }))
  const flow = frame.openTakeover.mock.calls.at(-1)?.[0]
  expect(flow.title).toBe('Invite someone')
  const rendered = render(flow.content)
  return { ...rendered, ui: within(rendered.container) }
}

beforeEach(() => {
  viewer.status = 'ready'
  viewer.sections = ['people']
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  frame.openTakeover.mockClear()
  frame.closeTakeover.mockClear()
  keys.query.mockClear()
})

test('members read names and roles without requesting admin lists or revealing emails', async () => {
  viewer.sections = []
  const request = mockApi()
  render(<MembersSection />)
  await screen.findByText('Anna')
  expect(screen.queryByText('anna@example.com')).toBeNull()
  expect(screen.queryByText('Beth')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Invite' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Anna' })).toBeNull()
  expect(screen.queryByText('Pending invites')).toBeNull()
  expect(request.mock.calls.some(([url]) => url.endsWith('/directory'))).toBe(true)
  expect(
    request.mock.calls.some(
      ([url]) =>
        url.endsWith('/list') || url.endsWith('/admin/sign-ins') || url.endsWith('/status'),
    ),
  ).toBe(false)
})

test('viewer loading waits before making any privileged request', () => {
  viewer.status = 'loading'
  const request = mockApi()
  render(<MembersSection />)
  expect(screen.getByText('Loading members…')).toBeTruthy()
  expect(request).not.toHaveBeenCalled()
})

test.each([
  true,
  false,
])('host recovery is specific to self-hosted member devices (hosted %s)', async (hosted) => {
  mockApi({ host: true })
  const { ui } = await openPerson('Anna', hosted)
  expect(Boolean(ui.queryByText('Recovery device'))).toBe(!hosted)
})

test('admin rows open a person page and show device counts and disabled state', async () => {
  mockApi()
  const { ui } = await openPerson()
  expect(await screen.findByText(/anna@example.com · 1 device signed in/)).toBeTruthy()
  expect(screen.getByText('Disabled')).toBeTruthy()
  // Being an admin gives no access to another person's credentials (credential management §12).
  expect(ui.queryByText('Their API keys')).toBeNull()
  expect(ui.getByText('Machines they look after')).toBeTruthy()
  expect(ui.getByText('Send a password reset link')).toBeTruthy()
  expect(ui.getByText('Anna’s phone')).toBeTruthy()
})

test.each([
  {
    status: 'active',
    label: null,
    note: null,
    actions: ['disable', 'remove', 'recovery'],
    access: ['Disable', 'Remove from workspace', 'Send a password reset link'],
  },
  {
    status: 'invited',
    label: 'Invited',
    note: 'Invited. They have not joined this workspace yet.',
    actions: ['invite'],
    access: ['Send new sign-in link'],
  },
  {
    status: 'disabled',
    label: 'Disabled',
    note: 'Disabled. They cannot sign in.',
    actions: ['enable', 'remove'],
    access: ['Enable', 'Remove from workspace'],
  },
  {
    status: 'removed',
    label: 'Removed',
    note: 'Removed. They no longer have access to this workspace.',
    actions: ['invite'],
    access: ['Invite back to workspace'],
  },
] as const)('$status has its own list label, detail message and server-authorized actions', async (state) => {
  mockApi({
    member: { status: state.status, disabledAt: '2026-01-01' },
    actions: [...state.actions],
  })
  const { ui } = await openPerson()
  const element = screen.getByRole('button', { name: 'Anna' }).closest('.settings-list-row')
  if (!(element instanceof HTMLElement)) throw new Error('Expected the member row')
  const row = within(element)
  for (const label of ['Invited', 'Disabled', 'Removed'])
    expect(Boolean(row.queryByText(label, { exact: true }))).toBe(label === state.label)
  for (const note of [
    'Invited. They have not joined this workspace yet.',
    'Disabled. They cannot sign in.',
    'Removed. They no longer have access to this workspace.',
  ])
    expect(Boolean(ui.queryByText(note))).toBe(note === state.note)
  for (const label of [
    'Disable',
    'Enable',
    'Remove from workspace',
    'Send a password reset link',
    'Send new sign-in link',
    'Invite back to workspace',
  ])
    expect(Boolean(ui.queryByText(label, { exact: true }))).toBe(
      (state.access as readonly string[]).includes(label),
    )
})

test.each([
  false,
  true,
])('a removed member gets a fresh identity invitation when returning to the workspace (shared account: %s)', async (account) => {
  const request = mockApi({
    account,
    member: { status: 'removed', disabledAt: null },
    actions: ['invite'],
  })
  const { ui } = await openPerson()
  expect(ui.getByText('Removed. They no longer have access to this workspace.')).toBeTruthy()
  expect(ui.queryByText(/not finished setting up/)).toBeNull()
  expect(ui.queryByRole('button', { name: 'Enable…' })).toBeNull()
  fireEvent.click(ui.getByRole('button', { name: 'Create invite link…' }))
  expect(
    ui.getByText('Invite Anna back to this workspace? They can join again using a new invitation.'),
  ).toBeTruthy()
  fireEvent.click(ui.getByRole('button', { name: 'Create invitation' }))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(/\/invite$/),
      expect.objectContaining({
        body: JSON.stringify({
          role: 'member',
          current: '',
          sendEmail: false,
          ...(account ? { email: 'anna@example.com' } : {}),
        }),
      }),
    ),
  )
  expect(await ui.findByRole('textbox', { name: 'Sign-in link' })).toHaveProperty(
    'value',
    'https://workspace.example/#invite=new-secret',
  )
})

test('role selection waits for a filled password and confirms through the existing route', async () => {
  const request = mockApi()
  const { ui } = await openPerson()
  fireEvent.click(ui.getByRole('button', { name: 'Admin' }))
  const confirm = ui.getByRole('button', { name: 'Change role' })
  expect(confirm).toHaveProperty('disabled', true)
  fireEvent.click(confirm)
  expect(request.mock.calls.some(([url]) => url.endsWith('/role'))).toBe(false)
  fireEvent.change(ui.getByLabelText('Your password'), { target: { value: 'admin-password' } })
  fireEvent.click(confirm)
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(/\/role$/),
      expect.objectContaining({
        body: JSON.stringify({ id: 'anna', role: 'admin', current: 'admin-password' }),
      }),
    ),
  )
})

test('server refusal stays in the role confirmation beside its password', async () => {
  mockApi({ refusal: { path: '/role', error: 'The last active admin cannot be demoted' } })
  const { ui } = await openPerson()
  fireEvent.click(ui.getByRole('button', { name: 'Admin' }))
  fireEvent.change(ui.getByLabelText('Your password'), { target: { value: 'x' } })
  fireEvent.click(ui.getByRole('button', { name: 'Change role' }))
  const confirmation = ui.getByRole('form', { name: 'Change role' })
  expect((await within(confirmation).findByRole('alert')).textContent).toBe(
    'The last active admin cannot be demoted',
  )
  expect(within(confirmation).getByLabelText('Your password')).toHaveProperty('value', 'x')
})

test.each([
  ['Disable…', 'Confirm disable', '/disable'],
  ['Remove…', 'Confirm removal', '/remove'],
  ['Create link…', 'Create password reset link', '/recovery'],
])('%s requires a password and keeps the request in its person page', async (action, confirm, path) => {
  const request = mockApi()
  const { ui } = await openPerson()
  fireEvent.click(ui.getByRole('button', { name: action }))
  const button = ui.getByRole('button', { name: confirm })
  expect(button).toHaveProperty('disabled', true)
  fireEvent.change(ui.getByLabelText('Your password'), { target: { value: 'password' } })
  expect(button).toHaveProperty('disabled', false)
  fireEvent.click(button)
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(path),
      expect.objectContaining({
        body: JSON.stringify({ id: 'anna', current: 'password' }),
      }),
    ),
  )
})

test('passwordless admins confirm removal without a password field', async () => {
  const request = mockApi({ password: false })
  const { ui } = await openPerson()
  fireEvent.click(ui.getByRole('button', { name: 'Remove…' }))
  expect(ui.queryByLabelText('Your password')).toBeNull()
  fireEvent.click(ui.getByRole('button', { name: 'Confirm removal' }))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(/\/remove$/),
      expect.objectContaining({
        body: JSON.stringify({ id: 'anna', current: '' }),
      }),
    ),
  )
  expect(frame.closeTakeover).toHaveBeenCalled()
})

test('switching actions clears the previous password and error', async () => {
  mockApi({ refusal: { path: '/remove', error: 'Confirm with your current password' } })
  const { ui } = await openPerson()
  fireEvent.click(ui.getByRole('button', { name: 'Remove…' }))
  fireEvent.change(ui.getByLabelText('Your password'), { target: { value: 'wrong' } })
  fireEvent.click(ui.getByRole('button', { name: 'Confirm removal' }))
  await ui.findByRole('alert')
  fireEvent.click(ui.getByRole('button', { name: 'Disable…' }))
  expect(ui.queryByRole('alert')).toBeNull()
  expect(ui.getByLabelText('Your password')).toHaveProperty('value', '')
  expect(ui.getByRole('button', { name: 'Confirm disable' })).toHaveProperty('disabled', true)
})

test('password reset results stay separate from invitation results', async () => {
  mockApi()
  const { ui } = await openPerson()
  fireEvent.click(ui.getByRole('button', { name: 'Create link…' }))
  fireEvent.change(ui.getByLabelText('Your password'), { target: { value: 'password' } })
  fireEvent.click(ui.getByRole('button', { name: 'Create password reset link' }))
  expect(await ui.findByRole('textbox', { name: 'Password reset link' })).toHaveProperty(
    'value',
    'https://workspace.example/#invite=reset-secret',
  )
  expect(ui.queryByRole('textbox', { name: 'Invite link' })).toBeNull()
})

test('individual devices and sign out everywhere use their existing routes without passwords', async () => {
  const request = mockApi()
  const { ui } = await openPerson()
  fireEvent.click(await ui.findByRole('button', { name: 'Sign out Anna’s phone' }))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(/admin\/sign-ins\/revoke$/),
      expect.objectContaining({
        body: JSON.stringify({ id: 'device-anna' }),
      }),
    ),
  )
  fireEvent.click(ui.getByRole('button', { name: 'Sign out everywhere' }))
  expect(ui.queryByLabelText('Your password')).toBeNull()
  fireEvent.click(ui.getByRole('button', { name: 'Confirm sign out' }))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(/sign-out-everywhere$/),
      expect.objectContaining({
        body: JSON.stringify({ id: 'anna' }),
      }),
    ),
  )
})

test('self role and access actions remain unavailable; personal devices point to Account', async () => {
  mockApi()
  const { ui } = await openPerson('Owner')
  expect(ui.queryByRole('button', { name: 'Member' })).toBeNull()
  expect(ui.queryByText('Access', { exact: true })).toBeNull()
  expect(ui.queryByRole('button', { name: 'Sign out everywhere' })).toBeNull()
  expect(ui.getByText('Manage your own devices and sign out in Account.')).toBeTruthy()
})

test('invite flow removes the member picker, creates a link and preserves copy fallback', async () => {
  const request = mockApi()
  const { ui } = await openInvite()
  expect(ui.queryByRole('combobox')).toBeNull()
  expect(ui.queryByLabelText('Email the link')).toBeNull()
  fireEvent.change(ui.getByRole('textbox', { name: 'Email' }), {
    target: { value: 'new@example.com' },
  })
  fireEvent.click(ui.getByRole('button', { name: 'Create invite link' }))
  expect(await ui.findByRole('textbox', { name: 'Invite link' })).toHaveProperty(
    'value',
    'https://workspace.example/#invite=new-secret',
  )
  expect(document.activeElement).toBe(
    ui.getByRole('textbox', { name: 'Invite link' }).closest('[role="status"]'),
  )
  expect(request).toHaveBeenCalledWith(
    expect.stringMatching(/\/invite$/),
    expect.objectContaining({
      body: JSON.stringify({ email: 'new@example.com', role: 'member' }),
    }),
  )
  vi.stubGlobal('navigator', { clipboard: undefined })
  fireEvent.click(ui.getByRole('button', { name: 'Copy link' }))
  await ui.findByText('Select the link above and copy it.')
})

test('a mail edition always emails the invitation and requires an address', async () => {
  const request = mockApi({ mail: true })
  const { ui } = await openInvite()
  expect(ui.queryByRole('switch', { name: 'Email the link' })).toBeNull()
  await waitFor(() =>
    expect(ui.getByRole('button', { name: 'Send invitation' })).toHaveProperty('disabled', true),
  )
  fireEvent.change(ui.getByRole('textbox', { name: 'Email' }), {
    target: { value: 'new@example.com' },
  })
  fireEvent.click(ui.getByRole('button', { name: 'Send invitation' }))
  await ui.findByText('Invitation emailed.')
  expect(request).toHaveBeenCalledWith(
    expect.stringMatching(/\/invite$/),
    expect.objectContaining({
      body: JSON.stringify({ email: 'new@example.com', role: 'member' }),
    }),
  )
})

test.each([
  true,
  false,
])('admin invites require a password only when the admin has one (%s)', async (hasPassword) => {
  const request = mockApi({ password: hasPassword })
  const { ui } = await openInvite()
  expect(ui.queryByLabelText('Your password')).toBeNull()
  fireEvent.click(ui.getByRole('button', { name: 'Admin' }))
  const create = ui.getByRole('button', { name: 'Create invite link' })
  expect(create).toHaveProperty('disabled', hasPassword)
  if (hasPassword)
    fireEvent.change(ui.getByLabelText('Your password'), { target: { value: 'invite-password' } })
  else expect(ui.queryByLabelText('Your password')).toBeNull()
  fireEvent.click(create)
  await ui.findByRole('textbox', { name: 'Invite link' })
  expect(request).toHaveBeenCalledWith(
    expect.stringMatching(/\/invite$/),
    expect.objectContaining({
      body: JSON.stringify({
        role: 'admin',
        current: hasPassword ? 'invite-password' : '',
      }),
    }),
  )
})

test.each([
  true,
  false,
])('a passwordless admin is asked to set a password before others join (%s)', async (hasPassword) => {
  mockApi({ password: hasPassword })
  const { ui } = await openInvite()
  await ui.findByRole('textbox', { name: 'Email' })
  const notice = ui.queryByRole('button', { name: 'Set a password in Account' })
  // POD-7838: this device stays signed in; any other needs a password.
  if (hasPassword) expect(notice).toBeNull()
  else {
    await ui.findByRole('button', { name: 'Set a password in Account' })
    ui.getByText(/This device stays signed in/)
  }
})

test('revoke confirms inline, has no password, and deletes only after confirming', async () => {
  const request = mockApi()
  render(<MembersSection />)
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
  expect(request.mock.calls.some(([url]) => url.endsWith('/revoke'))).toBe(false)
  expect(screen.queryByLabelText('Your password')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Revoke invite' }))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(/\/revoke$/),
      expect.objectContaining({
        body: JSON.stringify({ id: 'inv_pending' }),
      }),
    ),
  )
  await waitFor(() => expect(screen.queryByText('pending@example.com')).toBeNull())
})

test('new link creates the replacement before revoking and keeps the link copyable', async () => {
  const request = mockApi()
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  render(<MembersSection />)
  fireEvent.click(await screen.findByRole('button', { name: 'New link' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create new link' }))
  await waitFor(() => expect(frame.openTakeover).toHaveBeenCalled())
  const calls = request.mock.calls.map(([url]) => url)
  expect(calls.findIndex((url) => url.endsWith('/invite'))).toBeLessThan(
    calls.findIndex((url) => url.endsWith('/revoke')),
  )
  expect(writeText).toHaveBeenCalledWith('https://workspace.example/#invite=new-secret')
  render(frame.openTakeover.mock.calls.at(-1)?.[0].content)
  expect(screen.getByRole('textbox', { name: 'Invite link' })).toHaveProperty(
    'value',
    'https://workspace.example/#invite=new-secret',
  )
})

test.each([
  false,
  true,
])('membership replacement succeeds without revoking an already replaced link (hosted %s)', async (hosted) => {
  const request = mockApi({
    account: hosted,
    invites: base.invites.map((invite) => ({ ...invite, memberId: 'mem_pending' })),
  })
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  render(<MembersSection />)
  fireEvent.click(await screen.findByRole('button', { name: 'New link' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create new link' }))
  await waitFor(() => expect(frame.openTakeover).toHaveBeenCalled())
  expect(request).toHaveBeenCalledWith(
    expect.stringMatching(/\/invite$/),
    expect.objectContaining({
      body: JSON.stringify({
        memberId: 'mem_pending',
        email: 'pending@example.com',
        role: 'member',
        current: '',
      }),
    }),
  )
  expect(request.mock.calls.some(([url]) => url.endsWith('/revoke'))).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(writeText).toHaveBeenCalledWith('https://workspace.example/#invite=new-secret')
  render(frame.openTakeover.mock.calls.at(-1)?.[0].content)
  expect(screen.getByRole('textbox', { name: 'Invite link' })).toHaveProperty(
    'value',
    'https://workspace.example/#invite=new-secret',
  )
  expect(screen.getByText('New link copied. The old link no longer works.')).toBeTruthy()
})

test('a plan refusal in the invite dialog includes current usage and an Upgrade link', async () => {
  mockApi({
    password: false,
    refusal: {
      path: '/invite',
      error: 'Plan limit reached',
      planLimit: {
        code: 'plan_limit_reached',
        limit: 'members',
        allowed: 3,
        current: 3,
        upgradeUrl: 'https://plans.example/upgrade',
      },
    },
  })
  render(<MembersSection />)
  fireEvent.click(await screen.findByRole('button', { name: 'Invite' }))
  const takeover = frame.openTakeover.mock.calls.at(-1)?.[0]
  render(takeover.content)
  fireEvent.click(screen.getByRole('button', { name: 'Create invite link' }))
  expect((await screen.findByRole('alert')).textContent).toContain(
    "This workspace's plan allows 3 members. It has 3.",
  )
  expect(screen.getByRole('link', { name: 'Upgrade' }).getAttribute('href')).toBe(
    'https://plans.example/upgrade',
  )
})

test.each([
  undefined,
  'mem_pending',
])('a failed replacement never revokes the old invite (member %s)', async (memberId) => {
  const request = mockApi({
    invites: base.invites.map((invite) => ({ ...invite, memberId })),
    refusal: { path: '/invite', error: 'Invitation refused' },
  })
  render(<MembersSection />)
  fireEvent.click(await screen.findByRole('button', { name: 'New link' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create new link' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Invitation refused')
  expect(request.mock.calls.some(([url]) => url.endsWith('/revoke'))).toBe(false)
})

test('a failed old-link revocation keeps the new result with an explicit warning', async () => {
  const request = mockApi({
    refusal: { path: '/revoke', error: 'Could not revoke the old invite' },
  })
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  render(<MembersSection />)
  fireEvent.click(await screen.findByRole('button', { name: 'New link' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create new link' }))
  expect(await screen.findByRole('textbox', { name: 'Invite link' })).toHaveProperty(
    'value',
    'https://workspace.example/#invite=new-secret',
  )
  await screen.findByText(
    'New link created, but the old link could not be revoked. Revoke it before sharing this one.',
  )
  expect((await screen.findByRole('alert')).textContent).toBe('Could not revoke the old invite')
  expect(request.mock.calls.some(([url]) => url.endsWith('/revoke'))).toBe(true)
  expect(writeText).not.toHaveBeenCalled()
  expect(screen.getByText('pending@example.com')).toBeTruthy()
})

// PODIUM SUPPORT (POD-8549)

test('a self-hosted server shows no Podium support section', async () => {
  const fetchMock = mockApi()
  render(<MembersSection />)
  await screen.findByRole('button', { name: 'Anna' })
  await waitFor(() =>
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/members/support'))).toBe(
      true,
    ),
  )
  expect(screen.queryByText('Podium support')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Let Podium support in' })).toBeNull()
})

test('an admin sees open support grants with their expiry and ends one at once', async () => {
  const support: SupportAnswer = {
    staff: [{ accountId: 'acct_staff', label: 'Podium support' }],
    hours: [4, 24, 72],
    grants: [
      {
        id: 'mem_support',
        accountId: 'acct_staff',
        name: 'Podium on-call',
        createdAt: '2099-01-01T10:00:00.000Z',
        expiresAt: '2099-01-01T14:00:00.000Z',
        grantedBy: { kind: 'operator', id: null, name: 'Podium (break-glass)' },
        reason: 'Ticket 4182',
      },
    ],
  }
  const fetchMock = mockApi({ support })
  render(<MembersSection />)
  await screen.findByText('Podium on-call')
  const text = document.body.textContent ?? ''
  expect(text).toContain('Can read until')
  expect(text).toContain('Podium (break-glass)')
  expect(text).toContain('Ticket 4182')
  fireEvent.click(screen.getByRole('button', { name: 'End access' }))
  await waitFor(() => {
    const ended = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/support/end'))
    expect(JSON.parse(String(ended?.[1]?.body))).toEqual({ id: 'mem_support' })
  })
  await screen.findByRole('button', { name: 'Let Podium support in' })
})

test.each([
  1,
  2,
])('letting support in uses valid selector groups and confirms with the password (%s staff)', async (staffCount) => {
  const fetchMock = mockApi({
    support: {
      staff: [
        { accountId: 'acct_staff', label: 'Podium support' },
        { accountId: 'acct_oncall', label: 'Podium on-call' },
      ].slice(0, staffCount),
      hours: [4, 24, 72],
      grants: [],
    },
  })
  render(<MembersSection />)
  fireEvent.click(await screen.findByRole('button', { name: 'Let Podium support in' }))
  const confirmation = within(screen.getByRole('form', { name: 'Let support in' }))
  const duration = confirmation.getByRole('group', { name: 'How long' })
  expect(duration.closest('p')).toBeNull()
  expect(
    within(duration).getByRole('button', { name: '24 hours' }).getAttribute('aria-pressed'),
  ).toBe('true')
  fireEvent.click(within(duration).getByRole('button', { name: '72 hours' }))
  if (staffCount > 1) {
    const who = confirmation.getByRole('group', { name: 'Who' })
    expect(who.closest('p')).toBeNull()
    fireEvent.click(within(who).getByRole('button', { name: 'Podium on-call' }))
  } else {
    expect(confirmation.queryByRole('group', { name: 'Who' })).toBeNull()
  }
  fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw' } })
  fireEvent.click(screen.getByRole('button', { name: 'Let support in' }))
  await waitFor(() => {
    const granted = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/support/grant'))
    expect(JSON.parse(String(granted?.[1]?.body))).toEqual({
      hours: 72,
      current: 'pw',
      ...(staffCount > 1 ? { accountId: 'acct_oncall' } : {}),
    })
  })
})
