import { expect, it } from 'vitest'
import { type CloudCapabilities, cloudPicker, lastPlace } from './cloud-place'

const plan: CloudCapabilities = {
  enabled: true,
  sizes: ['small', 'medium'],
  providers: [
    { id: 'a', name: 'First', sizes: ['medium'], state: 'connected' },
    { id: 'b', name: 'Second', sizes: ['small', 'medium'], state: 'at-capacity' },
  ],
}

it('follows changes to the workspace order without pinning Automatic to a provider', () => {
  const automatic = cloudPicker(plan, {}, undefined, ['gone', 'b', 'b'])
  expect(automatic.provider?.caption).toBe('Second first')
  expect(automatic.place.provider).toBeUndefined()
  expect(automatic.providers.map((p) => p.id)).toEqual(['b', 'a'])
  expect(cloudPicker(plan).provider?.caption).toBe('First first')
})

it('remembers explicit choices but clears an unavailable, incompatible or hidden choice', () => {
  const last = lastPlace(JSON.stringify({ provider: 'a', size: 'medium', sandbox: 'own' }))
  expect(cloudPicker(plan, last).place).toEqual({ provider: 'a', size: 'medium' })
  expect(cloudPicker(plan, last, { size: 'small', provider: 'a' }).place.provider).toBeUndefined()
  expect(cloudPicker(plan, last, { size: 'medium' }).place.provider).toBeUndefined()
  expect(
    cloudPicker({ ...plan, providers: plan.providers?.slice(0, 1) }, last).provider,
  ).toBeUndefined()
  expect(cloudPicker(plan, { provider: 'gone' }).place.provider).toBeUndefined()
  expect(cloudPicker(plan, { provider: 'b' }).place.provider).toBe('b')
})
