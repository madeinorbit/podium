import { keepMoveText } from '@podium/client-core/accounts'
import { asClientPrincipal, principalKey } from '@podium/client-core/principal'
import { asUserId } from '@podium/model'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { afterEach, expect, it, vi } from 'vitest'
import { openKernelAssembly, webTranscriptDatabases } from '@/lib/kernelReplica'
import type { NativeDesktopBridge } from '@/lib/nativeDesktop'
import { HostedMoveNotice, receiveBrowserMove, SavedMoveText } from './hosted-move'
import { startSignInEndedWatch } from './sign-in-ended'

const source = 'https://old.example'
const movedTo = 'https://cloud.example'
const workspaceId = 'ws_cloud'
const member = asUserId('bob')
const principal = asClientPrincipal(member, 'old-feed')
const text = keepMoveText(
  member,
  workspaceId,
  ['Unsent draft'],
  [
    { kind: 'sendText', input: { text: 'First queued message', attachments: [{ id: 'secret' }] } },
    { kind: 'resumeAndSend', input: { text: 'Second queued message' } },
    { kind: 'rename', input: { text: 'not composer text' } },
  ],
)
function watch(
  origin: string,
  signedIn: boolean,
  onMoved: Parameters<typeof startSignInEndedWatch>[1]['onMoved'],
) {
  let lost: (state: 'lost') => void = () => {}
  const request = vi.fn(async () => {
    const response = Response.json(
      { error: 'workspace-moved', movedTo, workspaceId },
      { status: 410 },
    )
    return Object.defineProperty(response, 'url', { value: origin + '/auth/status' })
  })
  vi.stubGlobal('fetch', request)
  const stop = startSignInEndedWatch(
    {
      on: (_, listener) => {
        lost = listener
        return () => {
          lost = () => {}
        }
      },
    },
    { httpOrigin: source, principal, onMoved: signedIn ? onMoved : undefined },
  )
  return { request, drop: () => lost('lost'), stop }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  sessionStorage.clear()
  localStorage.clear()
  history.replaceState(null, '', '/')
})

for (const surface of ['web', 'desktop']) {
  it(surface + ' ignores notices from another origin or without a signed-in runtime', async () => {
    const onMove = vi.fn()
    for (const [origin, signedIn] of [
      [movedTo, true],
      [source, false],
    ] as const) {
      const hub = watch(origin, signedIn, onMove)
      hub.drop()
      await new Promise((resolve) => setTimeout(resolve, 10))
      hub.stop()
    }
    expect(onMove).not.toHaveBeenCalled()
  })
  it(
    surface + ' confirms once, erases the old feed, and offers only text on a fresh Cloud feed',
    async () => {
      const factory = new IDBFactory()
      const open = async (identity: typeof principal) =>
        openKernelAssembly({
          trpc: {} as never,
          factory: factory as never,
          principal: principalKey(identity),
          evidence: { kind: 'single-account', principal: principalKey(identity) },
          feedShare: null,
          transcripts: webTranscriptDatabases(factory as never, IDBKeyRange as never),
        })
      const old = await open(principal)
      old.store
        .viewFor(principalKey(principal))
        .cache.applyAtomic({ operations: [], cursor: { feedId: 'old', epoch: 'e', seq: 72 } })
      const erase = vi.fn(async () => old.erasePrincipalData())
      let confirm: (ok: boolean) => void = () => {}
      const signIn = vi.fn(async () => {})
      const desktop = {
        platform: 'linux',
        hostedOrigins: { api: movedTo },
        confirmCloudMove: vi.fn(
          () =>
            new Promise<boolean>((resolve) => {
              confirm = resolve
            }),
        ),
        finishCloudMove: signIn,
        readCloudMoveText: async () => text,
      } as unknown as NativeDesktopBridge
      if (surface === 'desktop') vi.stubGlobal('__PODIUM_DESKTOP__', desktop)
      const child = { postMessage: vi.fn() }
      const openTab = vi.spyOn(window, 'open').mockReturnValue(child as unknown as Window)
      const hub = watch(source, true, (notice) =>
        render(<HostedMoveNotice move={{ notice, text, erase }} />),
      )
      hub.drop()
      await screen.findByText('This workspace moved to Podium Cloud')
      expect(screen.getByText(movedTo)).toBeTruthy()
      expect(erase).not.toHaveBeenCalled()
      if (surface === 'desktop') {
        expect(desktop.confirmCloudMove).toHaveBeenCalledExactlyOnceWith(
          { source, movedTo, workspaceId },
          text,
        )
        await act(async () => confirm(true))
        await waitFor(() => expect(signIn).toHaveBeenCalledTimes(1))
      } else {
        fireEvent.click(screen.getByRole('link'))
        const target = new URL(String(openTab.mock.calls[0]?.[0]))
        expect(target.origin).toBe(movedTo)
        expect(target.searchParams.get('workspaceId')).toBe(workspaceId)
        const send = (origin: string, data: string) =>
          window.dispatchEvent(Object.assign(new Event('message'), { source: child, origin, data }))
        send('https://other.example', 'podium.move-ready')
        expect(child.postMessage).not.toHaveBeenCalled()
        send(movedTo, 'podium.move-ready')
        const packet = child.postMessage.mock.calls[0]?.[0]
        expect(JSON.stringify(packet)).not.toContain('secret')
        expect(child.postMessage).toHaveBeenCalledWith({ type: 'podium.move-text', text }, movedTo)
        history.replaceState(null, '', target.pathname + target.search + target.hash)
        const opener = { postMessage: vi.fn() }
        vi.stubGlobal('opener', opener)
        receiveBrowserMove()
        window.dispatchEvent(
          Object.assign(new Event('message'), { source: opener, origin: source, data: packet }),
        )
        send(movedTo, 'podium.move-received')
      }
      await waitFor(() => expect(erase).toHaveBeenCalledTimes(1))
      await erase.mock.results[0]?.value
      await old.dispose()
      const hosted = asClientPrincipal(member, workspaceId)
      const next = await open(hosted)
      expect(next.createReplicaFn(next.principal).getCursor()).toBeNull()
      const view = render(
        <SavedMoveText principal={asClientPrincipal(asUserId('other'), workspaceId)} />,
      )
      await act(async () => {})
      expect(screen.queryByDisplayValue('Unsent draft')).toBeNull()
      view.rerender(<SavedMoveText principal={hosted} />)
      await screen.findByDisplayValue('Unsent draft')
      expect(screen.getByDisplayValue('Second queued message')).toBeTruthy()
      expect(screen.queryByDisplayValue('not composer text')).toBeNull()
      for (let i = 0; i < 5; i++) hub.drop()
      expect(hub.request).toHaveBeenCalledTimes(1)
      await next.dispose()
      hub.stop()
    },
  )
}
