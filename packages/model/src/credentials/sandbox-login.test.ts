import { expect, it } from 'vitest'
import type { Inventory } from '../entities/machine'
import { sandboxLoginStatus } from './sandbox-login'

const codex = {
  kind: 'codex',
  label: 'Codex',
  sandboxLogin: 'access-token' as const,
  accepts: [{ type: 'openai.api-key' }, { type: 'openai.chatgpt-plan' }],
}
const key = {
  id: 'paid',
  type: 'openai.api-key',
  status: 'ok' as const,
  access: 'owner' as const,
  identity: {},
}
const machine = (fingerprint: string) => ({
  owned: true,
  online: true,
  inventory: {
    agents: [{ kind: 'codex', login: { state: 'in', identity: { fingerprint } } }],
  } as Inventory,
})

it('does not count a paid key without a choice or someone else’s machine as ready', () => {
  const laptop = machine('one')
  expect(sandboxLoginStatus(codex, [key], [{ ...laptop, owned: false }], undefined, 1).label).toBe(
    'Choose a login',
  )
  expect(sandboxLoginStatus(codex, [key], [], key.id, 1).label).toBe('Ready')
  expect(
    sandboxLoginStatus(codex, [{ ...key, type: 'openai.chatgpt-plan' }], [], undefined, 1).label,
  ).toBe('Ready')
  expect(sandboxLoginStatus(codex, [{ ...key, status: 'attention' }], [], key.id, 1).label).toBe(
    'Needs attention',
  )
})

it('requires a connected source, distinguishes accounts and respects sandbox-only sign-in', () => {
  const laptop = machine('one')
  expect(sandboxLoginStatus(codex, [], [laptop], undefined, 1).label).toBe('Ready')
  expect(sandboxLoginStatus(codex, [], [{ ...laptop, online: false }], undefined, 1).label).toBe(
    'Connect a machine',
  )
  expect(sandboxLoginStatus(codex, [], [laptop, machine('two')], undefined, 1).label).toBe(
    'Choose a login',
  )
  expect(
    sandboxLoginStatus({ ...codex, sandboxLogin: 'sign-in' }, [], [laptop], undefined, 1).label,
  ).toBe('Sign in at start')
})
