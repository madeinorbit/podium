/**
 * THE OPERATOR PATHS ARE NEVER SERVED TO THE FRONT (POD-9106; design POD-9105 section 8;
 * acceptance 6, process side).
 */
import { describe, expect, it } from 'vitest'
import { resolveRouterAddresses } from '../admission-refusals'
import { refusedToFront } from './front-guard'

const FRONT = resolveRouterAddresses({}, ['10.1.0.0/16'])
const at = (path: string) => new Request(`http://podium.internal${path}`)

describe('refusedToFront', () => {
  it.each([
    '/operator/version',
    '/operator/workspaces',
    '/%6Fperator/version',
    '/%256Fperator/version',
    '/OPERATOR/version',
    '//operator/version',
    '/x/../operator/version',
    '/x/%2E%2E/operator/version',
    '/operator%2Fversion',
    '/platform/operator/workspaces',
    '/platform/%6Fperator/x',
    '/metrics',
    '/%6Detrics',
  ])('refuses %s from the front', (path) => {
    expect(refusedToFront(at(path), '10.1.2.3', FRONT)).toBe(true)
  })

  it('serves the same paths to a peer that is not the front, and other paths to the front', () => {
    expect(refusedToFront(at('/operator/version'), '10.2.0.1', FRONT)).toBe(false)
    expect(refusedToFront(at('/operator/version'), undefined, FRONT)).toBe(false)
    for (const path of ['/trpc/x', '/live/where', '/platform/sign-up', '/operatorish'])
      expect(refusedToFront(at(path), '10.1.2.3', FRONT)).toBe(false)
  })
})
