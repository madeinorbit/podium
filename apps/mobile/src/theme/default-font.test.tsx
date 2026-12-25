import { cleanup, render } from '@testing-library/react'
import { Text } from 'react-native'
import { afterEach, expect, it } from 'vitest'
import { applyDefaultFont } from './default-font'
import { mono, sans } from './theme'

afterEach(cleanup)

it('gives text without a family our face and leaves a named family alone', () => {
  // Rendered first, so the resets are in the page's sheet.
  const view = render(
    <>
      <Text testID="plain">Plain</Text>
      <Text testID="named" style={mono(400)}>
        Named
      </Text>
    </>,
  )
  expect(applyDefaultFont()).toBeGreaterThan(0)
  const family = (id: string) => getComputedStyle(view.getByTestId(id)).fontFamily
  expect(family('plain').split(',')[0]).toContain(sans(400).fontFamily)
  expect(family('named')).toContain(mono(400).fontFamily)
  // A second run finds nothing left to change.
  expect(applyDefaultFont()).toBe(0)
})
