import { asIssueId, asSessionId, asUserId, type IssueProjection } from '@podium/model'
import { fixtureCommitWriter } from '@podium/sync/testing'
import { describe, expect, it, vi } from 'vitest'
import { type AgentCommandPrincipal, userCommandPrincipal } from '../command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { OPERATOR } from '../test-support/capabilities'
import { type IssueAttachInput, IssueAttachOrchestrator } from './issue-attach-orchestrator'

const RESULT = {
  id: asIssueId('iss_target'),
} as unknown as IssueProjection

describe('IssueAttachOrchestrator', () => {
  it('carries one transport principal through one transaction', async () => {
    const writer = { ...fixtureCommitWriter(), capture: async () => [] }
    const principal = userCommandPrincipal(
      SELF_HOSTED_WORKSPACE_ID,
      asUserId('user:alice'),
      'admin',
    )
    const attachSession = vi.fn(async (_writer: unknown, _input: IssueAttachInput) => RESULT)
    const transactionCall = vi.fn()
    const transact = <T>(work: () => T): T => {
      transactionCall()
      return work()
    }
    const orchestrator = new IssueAttachOrchestrator({
      transact,
      ownerOf: async () => asUserId('user:alice'),
      attention: { attachSession },
    })

    expect(
      await orchestrator.execute(
        { capability: OPERATOR, principal, writer },
        { sessionId: asSessionId('session-1'), targetId: 'iss_target' },
      ),
    ).toBe(RESULT)
    expect(transactionCall).toHaveBeenCalledOnce()
    // The attach commits on the command's own writer.
    expect(attachSession).toHaveBeenCalledWith(writer, {
      sessionId: asSessionId('session-1'),
      targetId: 'iss_target',
      principal,
    })
    expect(attachSession.mock.calls[0]?.[1].principal).toBe(principal)
  })

  it('fails closed before opening a transaction when transport identity is absent', async () => {
    const transactionCall = vi.fn()
    const transact = <T>(work: () => T): T => {
      transactionCall()
      return work()
    }
    const orchestrator = new IssueAttachOrchestrator({
      transact,
      ownerOf: async () => asUserId('user:alice'),
      attention: { attachSession: vi.fn(async () => RESULT) },
    })

    await expect(
      orchestrator.execute(
        { capability: OPERATOR },
        { sessionId: asSessionId('session-1'), targetId: 'iss_target' },
      ),
    ).rejects.toThrow('transport-derived')
    expect(transactionCall).not.toHaveBeenCalled()
  })

  it('refuses a caller with no command writer: an attach is never a direct write', async () => {
    const attachSession = vi.fn(async () => RESULT)
    const orchestrator = new IssueAttachOrchestrator({
      transact: async (work) => await work(),
      ownerOf: async () => asUserId('user:alice'),
      attention: { attachSession },
    })
    await expect(
      orchestrator.execute(
        {
          capability: OPERATOR,
          principal: userCommandPrincipal(
            SELF_HOSTED_WORKSPACE_ID,
            asUserId('user:alice'),
            'admin',
          ),
        },
        { sessionId: asSessionId('session-1'), targetId: 'iss_target' },
      ),
    ).rejects.toThrow('no writer outside a command')
    expect(attachSession).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'another member',
      user: 'user:bob',
      role: 'member' as const,
      owner: asUserId('user:alice'),
    },
    {
      name: 'another admin',
      user: 'user:bob',
      role: 'admin' as const,
      owner: asUserId('user:alice'),
    },
    { name: 'an unowned session', user: 'user:alice', role: 'admin' as const, owner: null },
    { name: 'a missing session', user: 'user:alice', role: 'admin' as const, owner: undefined },
  ])('refuses $name before any attach side effects', async ({ user, role, owner }) => {
    const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, asUserId(user), role)
    const attachSession = vi.fn(async () => RESULT)
    let inTransaction = false
    const ownerOf = vi.fn(async () => {
      expect(inTransaction).toBe(true)
      return owner
    })
    const orchestrator = new IssueAttachOrchestrator({
      transact: async (work) => {
        inTransaction = true
        try {
          return await work()
        } finally {
          inTransaction = false
        }
      },
      ownerOf,
      attention: { attachSession },
    })

    await expect(
      orchestrator.execute(
        {
          capability: principal.capability,
          principal,
          writer: fixtureCommitWriter(),
        },
        {
          sessionId: asSessionId('session-1'),
          newSubissue: { title: 'child', origin: 'human' },
          confirmRehome: true,
        },
      ),
    ).rejects.toThrow('session not found')
    expect(ownerOf).toHaveBeenCalledExactlyOnceWith(asSessionId('session-1'))
    expect(attachSession).not.toHaveBeenCalled()
  })

  it('uses the delegated human as the owner ceiling for an agent', async () => {
    const principal: AgentCommandPrincipal = {
      kind: 'agent',
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      agentSessionId: asSessionId('delegated-agent'),
      onBehalfOf: asUserId('user:alice'),
      capability: {
        ...OPERATOR,
        role: 'worker',
        scope: { kind: 'subtree', rootId: asIssueId('iss_origin') },
      },
      chain: [asSessionId('root-agent')],
    }
    const writer = { ...fixtureCommitWriter(), capture: async () => [] }
    const attachSession = vi.fn(async () => RESULT)
    const ownerOf = vi.fn(async () => asUserId('user:alice'))
    const orchestrator = new IssueAttachOrchestrator({
      transact: async (work) => await work(),
      ownerOf,
      attention: { attachSession },
    })
    const caller = { capability: principal.capability, principal, writer, overrideScope: true }
    const input = { sessionId: asSessionId('session-1'), targetId: 'iss_target' }
    expect(await orchestrator.execute(caller, input)).toBe(RESULT)
    expect(attachSession).toHaveBeenCalledWith(writer, { ...input, principal })

    attachSession.mockClear()
    ownerOf.mockResolvedValue(asUserId('user:bob'))
    await expect(orchestrator.execute(caller, input)).rejects.toThrow('session not found')
    expect(attachSession).not.toHaveBeenCalled()
  })
})
