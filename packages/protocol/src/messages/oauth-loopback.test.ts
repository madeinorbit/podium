/**
 * Acceptance 4 of epic Task 14: the token set never passes through a daemon.
 * The loopback messages carry the callback's query fields and nothing else; the
 * acknowledgement names the command only (POD-8189).
 */

import { describe, expect, it } from 'vitest'
import { OauthLoopbackCallbackAckMessage, OauthLoopbackCallbackMessage } from './oauth-loopback'

const shapeKeys = (schema: { shape: Record<string, unknown> }) => Object.keys(schema.shape).sort()

describe('oauthLoopback messages (credential management §11)', () => {
  it('the callback carries code, state, the issued client id, the scope or an error, and nothing else', () => {
    expect(shapeKeys(OauthLoopbackCallbackMessage)).toEqual(
      [
        'clientId',
        'code',
        'commandId',
        'error',
        'errorDescription',
        'scope',
        'state',
        'type',
      ].sort(),
    )
    const ok = OauthLoopbackCallbackMessage.safeParse({
      type: 'oauthLoopbackCallback',
      commandId: 'chatgpt-listen:chatgpt_1',
      code: 'FAKE-code',
      state: 'FAKE-state',
    })
    expect(ok.success).toBe(true)
  })

  it.each([
    'access_token',
    'refresh_token',
    'id_token',
    'accessToken',
    'refreshToken',
    'idToken',
    'tokens',
  ])('a callback with %s is refused', (key) => {
    const parsed = OauthLoopbackCallbackMessage.safeParse({
      type: 'oauthLoopbackCallback',
      commandId: 'chatgpt-listen:chatgpt_1',
      code: 'FAKE-code',
      state: 'FAKE-state',
      [key]: 'FAKE-token-value',
    })
    expect(parsed.success).toBe(false)
  })

  it('the acknowledgement names the command and nothing else', () => {
    expect(shapeKeys(OauthLoopbackCallbackAckMessage)).toEqual(['commandId', 'type'])
  })
})
