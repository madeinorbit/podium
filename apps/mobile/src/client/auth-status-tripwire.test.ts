import { accountCapabilities, cloudServer } from '../test-support/auth-capabilities'
/**
 * Mobile principal identity tripwire.
 *
 * The parser must carry userId into replica composition. Dropping it would put
 * another account behind a shared device namespace, where a foreign cursor can
 * make an empty slice look permanently caught up.
 */

import { describe, expect, it } from 'vitest'
import { type AuthStatus, checkLiveAuth, fetchAuthStatus } from './auth'

/** The complete status contract; userId is the namespace input. */
const STATUS_FIELDS = [
  'needsAuth',
  'authed',
  'userId',
  'syncBoundaryId',
  'memberId',
  'capabilities',
  'server',
  'prompt',
  'denied',
] as const

/** Type-level equality in both directions keeps the parser contract explicit. */
type AssertNever<T extends never> = T

/** No undeclared fields. */
type _NoExtraFields = AssertNever<Exclude<keyof AuthStatus, (typeof STATUS_FIELDS)[number]>>
/** No expected fields missing. */
type _NoMissingFields = AssertNever<Exclude<(typeof STATUS_FIELDS)[number], keyof AuthStatus>>

describe('the mobile auth status names its replica principal', () => {
  it('AuthStatus includes the identity field', () => {
    // The assertion is the two type aliases above, which `bun run typecheck` grades
    // before this file is ever executed. This case exists so the requirement is
    // NAMED in the test report rather than living only in a type nobody lists.
    const declared: (keyof AuthStatus)[] = [...STATUS_FIELDS]
    expect(declared).toHaveLength(STATUS_FIELDS.length)
  })

  it('the parser carries server identity into replica composition', () => {
    // Drive the real parser: declared identity must survive into composition.
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          needsAuth: true,
          authed: true,
          userId: 'alice',
          syncBoundaryId: 'installation-a',
          memberId: 'alice',
          capabilities: accountCapabilities,
          readiness: {
            state: 'ready',
            reason: null,
            dataPlane: 'available',
            server: { capabilities: cloudServer },
          },
          prompt: 'email-password',
          denied: 'not_workspace_member',
        }),
        {
          headers: { 'content-type': 'application/json' },
        },
      )) as typeof globalThis.fetch
    try {
      return fetchAuthStatus('http://example.invalid').then((status) => {
        expect(status.server?.capabilities).toEqual(cloudServer)
        expect(Object.keys(status).sort()).toEqual([...STATUS_FIELDS].sort())
      })
    } finally {
      globalThis.fetch = original
    }
  })

  it('classifies an expired live credential separately from a network failure', async () => {
    const original = globalThis.fetch
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ needsAuth: true, authed: false, userId: null }), {
          headers: { 'content-type': 'application/json' },
        })) as typeof globalThis.fetch
      await expect(checkLiveAuth('https://podium.example', 'expired')).resolves.toMatchObject({
        kind: 'expired',
      })

      globalThis.fetch = (async () => {
        throw new TypeError('Network request failed')
      }) as typeof globalThis.fetch
      await expect(checkLiveAuth('https://podium.example', 'still-local')).resolves.toMatchObject({
        kind: 'unreachable',
      })
    } finally {
      globalThis.fetch = original
    }
  })
})
