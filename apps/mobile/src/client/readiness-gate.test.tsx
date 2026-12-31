import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import {
  preparePrincipalNamespace,
  REPLICA_KEY_PREFIX,
  replicaNamespaceKey,
} from '@podium/client-core/replica'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cloudServer } from '../test-support/auth-capabilities'

// AsyncStorage's CommonJS entry loads Flow-typed React Native under vitest, so
// every mobile test stands it in. On the phone web it IS localStorage: read
// the markers the producer wrote there.
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => Object.keys(window.localStorage),
    multiGet: async (keys: readonly string[]) =>
      keys.map((key) => [key, window.localStorage.getItem(key)] as const),
  },
}))

const openMovedNotice = vi.hoisted(() => vi.fn(() => true))
vi.mock('../lib/phone-service-worker', () => ({ openMovedNotice }))

import { ReadinessGate } from './ReadinessGate'
import { setServerLogScope } from './trpc'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', '/')
  window.localStorage.clear()
  setServerLogScope('', false)
})

/** What a replica opening writes once the server named its member. */
function holdReplica(): void {
  preparePrincipalNamespace({
    storage: window.localStorage,
    enumerateKeys: () => Object.keys(window.localStorage),
    basePrefix: REPLICA_KEY_PREFIX,
    principal: replicaNamespaceKey({ syncBoundaryId: 'installation-a', memberId: 'mem_alice' }),
  })
}

function response(body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
    ),
  )
}

describe('mobile server readiness gate', () => {
  it.each([
    ['unconfigured', 'setup_required'],
    ['activation_pending', 'restart_required'],
  ])('a blocked hosted %s workspace only offers retry', async (state, reason) => {
    response({ state, reason, dataPlane: 'blocked', server: { capabilities: cloudServer } })
    render(
      <ReadinessGate>
        <div>APP</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('PODIUM CLOUD')).toBeTruthy()
    expect(screen.getByText('Retry')).toBeTruthy()
    expect(screen.queryByText(/setup|restart|APP/i)).toBeNull()
  })
  it('passes the server flags through without parking an empty hosted workspace', async () => {
    window.history.replaceState({}, '', '/mobile/?workspaceId=ws_test')
    function Workspace() {
      return <div>{useServerCapabilities().hosted ? 'Podium Cloud' : 'Local'}</div>
    }
    response({
      state: 'degraded',
      reason: 'agent_unavailable',
      dataPlane: 'available',
      server: { capabilities: cloudServer },
    })
    render(
      <ReadinessGate>
        <Workspace />
      </ReadinessGate>,
    )
    expect(await screen.findByText('Podium Cloud')).toBeTruthy()
    expect(screen.queryByText('Review work')).toBeNull()
  })

  it('does not mount the operator product while setup is unconfigured', async () => {
    response({ state: 'unconfigured', reason: 'setup_required', dataPlane: 'blocked' })
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('Finish setup on the server')).toBeTruthy()
    expect(screen.queryByText('OPERATOR PRODUCT')).toBeNull()
  })

  it('leaves for the address itself when it says the workspace moved, data held or not (POD-9208)', async () => {
    holdReplica()
    const origin = window.location.origin
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) =>
        input === `${origin}/readiness`
          ? new Response(null, { status: 410 })
          : Object.defineProperty(
          Response.json(
            {
              error: 'workspace-moved',
              movedTo: 'https://api.example.test',
              workspaceId: 'ws_moved',
            },
            { status: 410 },
          ),
          'url',
          { value: `${origin}/version` },
        ),
      ),
    )
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    await waitFor(() => expect(openMovedNotice).toHaveBeenCalledExactlyOnceWith(origin))
    expect(screen.queryByText('Cannot reach this Podium server')).toBeNull()
    expect(screen.queryByText('OPERATOR PRODUCT')).toBeNull()
  })

  it('names the saved-setup restart boundary', async () => {
    response({ state: 'activation_pending', reason: 'restart_required', dataPlane: 'blocked' })
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('Setup is saved; Podium needs to restart')).toBeTruthy()
    expect(screen.queryByText('OPERATOR PRODUCT')).toBeNull()
  })

  it('opens immediately only when the server reports ready', async () => {
    response({ state: 'ready', reason: null, dataPlane: 'available' })
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('OPERATOR PRODUCT')).toBeTruthy()
  })

  it('makes degraded entry explicit before allowing review', async () => {
    response({ state: 'degraded', reason: 'agent_unavailable', dataPlane: 'available' })
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('Server online; no agent machine available')).toBeTruthy()
    expect(screen.queryByText('OPERATOR PRODUCT')).toBeNull()
    expect(
      screen.getByText(
        'You can review existing work, but starting agents is unavailable until a machine reconnects.',
      ),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Review work' }))
    expect(await screen.findByText('OPERATOR PRODUCT')).toBeTruthy()
  })

  it('distinguishes a corrupt live configuration from a disconnected agent machine', async () => {
    response({ state: 'degraded', reason: 'configuration_invalid', dataPlane: 'available' })
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('Server configuration needs repair')).toBeTruthy()
    expect(screen.queryByText('OPERATOR PRODUCT')).toBeNull()
  })

  it('uses network-safe recovery copy and retries the status probe', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ state: 'ready', reason: null, dataPlane: 'available' }), {
          headers: { 'content-type': 'application/json' },
        }),
      )
    vi.stubGlobal('fetch', fetch)
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('Cannot reach this Podium server')).toBeTruthy()
    expect(screen.getByText(/on-device data has not been changed/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('OPERATOR PRODUCT')).toBeTruthy())
  })

  it('fails closed on a contradictory readiness response', async () => {
    response({ state: 'ready', reason: null, dataPlane: 'blocked' })
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('Cannot reach this Podium server')).toBeTruthy()
    expect(screen.queryByText('OPERATOR PRODUCT')).toBeNull()
  })

  // POD-7176: offline, the phone opens what it holds, as the desktop shell does.
  it('opens the data this device holds when the server cannot be asked at all', async () => {
    holdReplica()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('OPERATOR PRODUCT')).toBeTruthy()
    expect(screen.queryByText('Cannot reach this Podium server')).toBeNull()
  })

  it('still fails closed on an answer that is not a readiness fact, data held or not', async () => {
    holdReplica()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad gateway', { status: 502 })),
    )
    render(
      <ReadinessGate>
        <div>OPERATOR PRODUCT</div>
      </ReadinessGate>,
    )
    expect(await screen.findByText('Cannot reach this Podium server')).toBeTruthy()
    expect(screen.queryByText('OPERATOR PRODUCT')).toBeNull()
  })

  // POD-7179: the gate asks again when the network comes back.
  describe('when the network returns', () => {
    const ready = () =>
      new Response(JSON.stringify({ state: 'ready', reason: null, dataPlane: 'available' }), {
        headers: { 'content-type': 'application/json' },
      })

    it('opens the app from "Cannot reach this Podium server" without a Retry', async () => {
      const fetch = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValue(ready())
      vi.stubGlobal('fetch', fetch)
      render(
        <ReadinessGate>
          <div>OPERATOR PRODUCT</div>
        </ReadinessGate>,
      )
      expect(await screen.findByText('Cannot reach this Podium server')).toBeTruthy()
      act(() => {
        window.dispatchEvent(new Event('online'))
      })
      expect(await screen.findByText('OPERATOR PRODUCT')).toBeTruthy()
      expect(fetch).toHaveBeenCalledTimes(2)
    })

    it('re-asks under an app opened offline, and leaves it mounted', async () => {
      holdReplica()
      let mounts = 0
      function Product() {
        useEffect(() => {
          mounts += 1
        }, [])
        return <div>OPERATOR PRODUCT</div>
      }
      const fetch = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              state: 'degraded',
              reason: 'agent_unavailable',
              dataPlane: 'available',
            }),
            { headers: { 'content-type': 'application/json' } },
          ),
        )
      vi.stubGlobal('fetch', fetch)
      render(
        <ReadinessGate>
          <Product />
        </ReadinessGate>,
      )
      expect(await screen.findByText('OPERATOR PRODUCT')).toBeTruthy()
      act(() => {
        window.dispatchEvent(new Event('online'))
      })
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      // A degraded answer does not pull the open app away for the review screen.
      expect(screen.queryByText('Server online; no agent machine available')).toBeNull()
      expect(screen.getByText('OPERATOR PRODUCT')).toBeTruthy()
      expect(mounts).toBe(1)
    })

    it('stays open on the held data when the re-ask gets no answer either', async () => {
      holdReplica()
      const fetch = vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      })
      vi.stubGlobal('fetch', fetch)
      render(
        <ReadinessGate>
          <div>OPERATOR PRODUCT</div>
        </ReadinessGate>,
      )
      expect(await screen.findByText('OPERATOR PRODUCT')).toBeTruthy()
      act(() => {
        window.dispatchEvent(new Event('online'))
      })
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      expect(screen.getByText('OPERATOR PRODUCT')).toBeTruthy()
      expect(screen.queryByText('Cannot reach this Podium server')).toBeNull()
    })
  })
})
