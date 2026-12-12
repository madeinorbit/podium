/**
 * THE SUSPENSION FOLLOWER AND THE MEMBERSHIP TEST (POD-8491, workspace-suspension.ts), over
 * fakes: a signal drains the workspace it names when its state refuses it, and only a workspace
 * this process holds; a reconnect reads every workspace held once; another workspace is never
 * touched. The membership test names the caller from the account-level sign-in only.
 */
import type { CredentialResolution } from '@podium/identity'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { WorkspaceStateWakeUpListener } from './store/workspace-wake-up'
import type { WorkspaceState } from './workspace-lifecycle'
import { accountMemberTest, drainReasonOf, followSuspensions } from './workspace-suspension'

const A = asWorkspaceId('ws_suspended_a')
const B = asWorkspaceId('ws_suspended_b')

const NONE: WorkspaceState = { exists: true, deletedAt: null, suspensions: [], level: 'none' }
const at = (level: 'read_only' | 'suspended' | 'deleting', kind = 'billing'): WorkspaceState => ({
  exists: true,
  deletedAt: null,
  level,
  suspensions: [{ kind: kind as 'billing', level, reason: 'why', setBy: 'operator', setAt: 1 }],
})

function rig(present: WorkspaceId[], states: Map<WorkspaceId, WorkspaceState>) {
  let listener: WorkspaceStateWakeUpListener | undefined
  const reads: WorkspaceId[][] = []
  const drained: [WorkspaceId, string][] = []
  const stop = followSuspensions({
    wakeUps: {
      subscribeWorkspaceState: (given) => {
        listener = given
        return () => {
          listener = undefined
        }
      },
    },
    statesOf: async (ids) => {
      reads.push([...ids])
      return new Map(ids.map((id) => [id, states.get(id) ?? NONE]))
    },
    present: () => present,
    drain: async (id, reason) => {
      drained.push([id, reason])
    },
  })
  const signal = async (id: WorkspaceId | undefined) => {
    listener?.(id)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return { reads, drained, signal, stop, listening: () => listener !== undefined }
}

describe('the suspension follower', () => {
  it('drains a held workspace whose suspension landed, and nothing else', async () => {
    const states = new Map([[A, at('suspended')]])
    const { reads, drained, signal } = rig([A, B], states)
    await signal(A)
    expect(reads).toEqual([[A]])
    expect(drained).toEqual([[A, 'suspended']])
    // B's signal reads B, whose state refuses nothing.
    await signal(B)
    expect(reads).toEqual([[A], [B]])
    expect(drained).toEqual([[A, 'suspended']])
  })

  it('reads nothing for a workspace this process does not hold', async () => {
    const { reads, drained, signal } = rig([B], new Map([[A, at('suspended')]]))
    await signal(A)
    expect(reads).toEqual([])
    expect(drained).toEqual([])
  })

  it('after a reconnect reads every workspace held once, in one read (a lost signal)', async () => {
    const states = new Map([[A, at('deleting', 'deletion')]])
    const { reads, drained, signal } = rig([A, B], states)
    await signal(undefined)
    expect(reads).toEqual([[A, B]])
    expect(drained).toEqual([[A, 'deleted']])
  })

  it('stops listening when stopped', () => {
    const { stop, listening } = rig([A], new Map())
    expect(listening()).toBe(true)
    stop()
    expect(listening()).toBe(false)
  })
})

describe('what a state refuses', () => {
  it('drains at suspended and at deleting or after the purge, never at read_only', () => {
    expect(drainReasonOf(NONE)).toBeUndefined()
    expect(drainReasonOf(at('read_only'))).toBeUndefined()
    expect(drainReasonOf(at('suspended', 'abuse'))).toBe('suspended')
    expect(drainReasonOf(at('deleting', 'deletion'))).toBe('deleted')
    expect(drainReasonOf({ ...NONE, deletedAt: 5 })).toBe('deleted')
    expect(drainReasonOf({ ...NONE, exists: false })).toBeUndefined()
  })
})

describe('the membership test', () => {
  const facts = { scheme: 'https', sameMachine: false, clientAddress: null } as const
  const test = (resolution: CredentialResolution, members: readonly string[]) => {
    const asked: string[] = []
    const member = accountMemberTest({
      credentials: { resolve: async () => resolution },
      factsOf: () => facts,
      activeMemberOfAccount: async (id, accountId) => {
        asked.push(`${id}:${accountId}`)
        return members.includes(accountId)
      },
    })
    return { member: (id: WorkspaceId) => member(new Request('https://podium.test/'), id), asked }
  }
  const signedIn = (accountId: string): CredentialResolution => ({
    kind: 'device-sign-in',
    accountId,
    deviceSignIn: { id: 'd1', kind: 'browser', expiresAt: new Date(0) },
    renewDue: false,
  })

  it('reads the member row of the account the sign-in names, in the workspace named', async () => {
    const yes = test(signedIn('acct_1'), ['acct_1'])
    expect(await yes.member(A)).toEqual({ kind: 'member' })
    expect(yes.asked).toEqual([`${A}:acct_1`])
    const no = test(signedIn('acct_2'), ['acct_1'])
    expect(await no.member(A)).toEqual({ kind: 'not-a-member', accountId: 'acct_2' })
  })

  it('reads no member row without a sign-in', async () => {
    const anonymous = test({ kind: 'unauthenticated' }, [])
    expect(await anonymous.member(A)).toEqual({ kind: 'unauthenticated' })
    const http = test({ kind: 'https_required' } as CredentialResolution, [])
    expect(await http.member(A)).toEqual({ kind: 'https_required' })
    expect([...anonymous.asked, ...http.asked]).toEqual([])
  })
})
