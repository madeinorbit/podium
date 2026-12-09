import { asMachineId, isMachinePathWithinRoot } from '@podium/model'
import { expect, it } from 'vitest'
import { CheckoutMachines } from './checkout-machines'

it('matches the previous containment rule, including ambiguity, nested roots and Windows', () => {
  const roots = [
    { path: '/repo', machineId: asMachineId('one') },
    { path: '/repo/nested', machineId: asMachineId('one') },
    { path: '/repo/shared', machineId: asMachineId('two') },
    { path: 'C:\\Repo', machineId: asMachineId('windows') },
  ]
  const index = new CheckoutMachines()
  index.replace(roots)
  for (const path of [
    '/repo',
    '/repo/nested/sub',
    '/repo/shared/sub',
    '/repo-other',
    'c:\\repo\\src',
  ]) {
    const old = new Set(
      roots
        .filter((root) => isMachinePathWithinRoot(root.path, path))
        .map((root) => root.machineId),
    )
    if (old.size > 1) expect(() => index.get(path)).toThrow('registered on several machines')
    else expect(index.get(path)).toBe(old.values().next().value)
  }
})

it('updates ambiguity when the source changes, and drops removed roots', () => {
  const index = new CheckoutMachines()
  index.replace([
    { path: '/repo', machineId: asMachineId('one') },
    { path: '/repo', machineId: asMachineId('two') },
  ])
  expect(() => index.get('/repo/file')).toThrow('registered on several machines')
  index.replace([{ path: '/repo', machineId: asMachineId('one') }])
  expect(index.get('/repo/file')).toBe('one')
  index.clear()
  expect(index.get('/repo/file')).toBeUndefined()
})
