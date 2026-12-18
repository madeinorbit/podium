import {
  createServerProfiles,
  keepMoveText,
  preflightServer,
  singleServerProfile,
} from '@podium/client-core/accounts'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { HostedMoveNotice, PhoneMoveText } from './HostedMoveNotice'
import { switchPhoneToCloud } from './hosted-move'
import { installMobileMetadataStorage } from './mobile-metadata-storage'

const source = 'https://old.example'
const movedTo = 'https://cloud.example'
const workspaceId = 'ws_cloud'
const memberId = 'member'
const notice = { source, movedTo, workspaceId }
const text = keepMoveText(
  memberId,
  workspaceId,
  ['Draft to keep'],
  [{ kind: 'resumeAndSend', input: { text: 'Queued text' } }],
)
const move = { profileId: 'old', notice, text }

async function setup(signedIn = true, origin = source) {
  const storage = new Map<string, string>()
  const metadata = {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      storage.set(key, value)
    },
  }
  installMobileMetadataStorage(metadata)
  const profiles = createServerProfiles({ storage: metadata })
  const profile = {
    ...singleServerProfile(source),
    id: move.profileId,
    memberId,
    userId: memberId,
    syncBoundaryId: 'before',
    instanceId: 'old-server',
  }
  await profiles.saveServerProfiles({ activeProfileId: profile.id, profiles: [profile] })
  const credentials = {
    delivery: 'native' as const,
    get: async () => (signedIn ? 'old-sign-in' : null),
    set: vi.fn(),
    remove: vi.fn(),
  }
  const request = vi.fn(async (input: string) => {
    const response = Response.json(
      { error: 'workspace-moved', movedTo, workspaceId },
      { status: 410 },
    )
    return Object.defineProperty(response, 'url', { value: origin + new URL(input).pathname })
  })
  vi.stubGlobal('fetch', request)
  const result = await preflightServer(source, undefined, { native: true })
  const ports = { profiles, credentials, erasePrincipal: vi.fn(), newId: () => 'fresh' }
  return { ports, request, profile, found: result.ok ? undefined : result.move }
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('phone ignores notices from another origin and a signed-out profile', async () => {
  expect((await setup(true, 'https://other.example')).found).toBeUndefined()
  const { ports } = await setup(false)
  await expect(switchPhoneToCloud(move, ports)).rejects.toThrow('sign-in changed')
  await expect(
    switchPhoneToCloud({ ...move, notice: { ...notice, source: movedTo } }, ports),
  ).rejects.toThrow()
  expect(ports.credentials.remove).not.toHaveBeenCalled()
  expect(ports.erasePrincipal).not.toHaveBeenCalled()
  expect((await ports.profiles.loadServerProfiles()).activeProfileId).toBe('old')
})

it('phone confirms once, replaces its saved sign-in and offers text only to the same member on the new feed', async () => {
  const { ports, request, found } = await setup()
  expect(found).toEqual(notice)
  const begin = vi.fn()
  const view = render(
    <HostedMoveNotice
      notice={notice}
      switched={false}
      onConfirm={async () => {
        const next = await switchPhoneToCloud(move, ports)
        begin(next.profiles[0]?.httpOrigin, next.profiles[0]?.workspaceId)
      }}
    />,
  )
  expect(screen.getByText('This workspace moved to Podium Cloud')).toBeTruthy()
  expect(screen.getByText(movedTo)).toBeTruthy()
  expect(ports.credentials.remove).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Switch and sign in'))
  await waitFor(() => expect(begin).toHaveBeenCalledExactlyOnceWith(movedTo, workspaceId))
  expect(ports.credentials.remove).toHaveBeenCalledExactlyOnceWith('old')
  expect(ports.credentials.set).not.toHaveBeenCalled()
  expect(ports.erasePrincipal).toHaveBeenCalledExactlyOnceWith(JSON.stringify(['before', memberId]))
  const saved = await ports.profiles.loadServerProfiles()
  expect(saved.activeProfileId).toBe('fresh')
  expect(saved.profiles).toHaveLength(1)
  expect(saved.profiles[0]?.syncBoundaryId).toBeUndefined()
  view.rerender(<PhoneMoveText origin={movedTo} workspaceId={workspaceId} memberId="other" />)
  expect(screen.queryByText('Draft to keep')).toBeNull()
  view.rerender(<PhoneMoveText origin={movedTo} workspaceId={workspaceId} memberId={memberId} />)
  await screen.findByText('Draft to keep')
  expect(screen.getByText('Queued text')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
})

it('accepts a redeemed hosted selector on the phone without guessing a workspace from /version', async () => {
  vi.stubGlobal('fetch', async (input: string) =>
    new URL(input).pathname === '/version'
      ? Response.json({
          instanceId: 'cloud',
          wireVersion: CLIENT_WIRE_VERSION,
          minSupportedVersion: CLIENT_WIRE_VERSION,
        })
      : Response.json({ error: 'workspace_not_found' }, { status: 404 }),
  )
  expect(await preflightServer(movedTo, workspaceId, { native: true })).toMatchObject({
    ok: false,
    kind: 'workspace-mismatch',
  })
  expect(
    await preflightServer(movedTo, workspaceId, { native: true, hostedHandoff: true }),
  ).toMatchObject({ ok: true, workspaceId, mode: 'protected' })
})
