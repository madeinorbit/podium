/** Until when an assistant stays signed in (POD-9279): the platform's answer, as Settings shows it. */
import { asWorkspaceId, firstAdminMemberId, newAssistantConnectionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { listConnections } from './registry'
import { type AssistantConnectionRecord, NOTHING_REMEMBERED } from './service'
import { assistantSignInsOf } from './sign-ins'

const WORKSPACE = asWorkspaceId('ws_sign_ins')
const NOW = Date.parse('2026-12-28T12:00:00.000Z')
const LATER = '2027-01-27T12:00:00.000Z'

describe('the sign-ins of connected assistants', () => {
  it('a sign-in that is over, or that the platform does not know, has ended', async () => {
    const [active, over, missing] = [
      newAssistantConnectionId(),
      newAssistantConnectionId(),
      newAssistantConnectionId(),
    ]
    const asked = vi.fn(
      async () =>
        new Map([
          [active, LATER],
          [over, '2026-12-28T11:59:59.000Z'],
        ]),
    )
    const states = assistantSignInsOf([{}, { assistantSignIns: asked }], WORKSPACE)
    expect(await states?.([active, over, missing], NOW)).toEqual(
      new Map([
        [active, { state: 'active', until: LATER }],
        [over, { state: 'ended' }],
        [missing, { state: 'ended' }],
      ]),
    )
    expect(asked).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      connectionIds: [active, over, missing],
    })
  })

  it('without a platform nothing is claimed', async () => {
    expect(assistantSignInsOf([{}], WORKSPACE)).toBeUndefined()
    expect(assistantSignInsOf(undefined, WORKSPACE)).toBeUndefined()
    const row = {
      id: newAssistantConnectionId(),
      clientName: 'ChatGPT',
      defaults: NOTHING_REMEMBERED,
    }
    const listed = await listConnections({
      member: firstAdminMemberId(),
      connections: {
        list: async () => [row as AssistantConnectionRecord],
        signInsOf: async () => new Map(),
      } as never,
      reader: {} as never,
    })
    expect(listed).toMatchObject([{ id: row.id, signIn: { state: 'unknown' } }])
  })
})
