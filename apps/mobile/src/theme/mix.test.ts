import { expect, it } from 'vitest'
import { alpha } from './mix'

it('fades a hex colour, and a translucent one without turning it black', () => {
  expect(alpha('#d9b477', 0.45)).toBe('rgba(217, 180, 119, 0.45)')
  expect(alpha('rgba(255, 255, 255, 0.1)', 0.8)).toBe('rgba(255, 255, 255, 0.08)')
})
