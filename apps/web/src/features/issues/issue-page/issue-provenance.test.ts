import { actorAgent, asAgentIdentityId, asUserId } from '@podium/model'
import { expect, it } from 'vitest'
import { createdByPhrase, personName } from './issue-provenance'

const alice = asUserId('mem_alice')
const nameOf = (id: string) => (id === alice ? 'Alice' : undefined)

it('names the assistant that created a task, never its connection id', () => {
  const byAssistant = {
    actor: actorAgent(asAgentIdentityId('connection:acn_1')),
    onBehalfOf: alice,
  }
  expect(createdByPhrase(byAssistant, nameOf, 'ChatGPT')).toBe('ChatGPT, for Alice')
  // Until the server has said, or when it cannot.
  expect(createdByPhrase(byAssistant, nameOf)).toBe('An assistant, for Alice')
  expect(personName('connection:acn_1', nameOf)).toBe('an assistant')
})

it('keeps naming an agent session by its id', () => {
  const byAgent = { actor: actorAgent(asAgentIdentityId('agent-7')), onBehalfOf: alice }
  expect(createdByPhrase(byAgent, nameOf, undefined)).toBe('Agent agent-7, for Alice')
})
