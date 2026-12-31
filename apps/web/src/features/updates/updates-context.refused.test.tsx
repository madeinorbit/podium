// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const asked = vi.hoisted(() => vi.fn())
vi.mock('./UpdatesEngine', () => ({
  get UpdatesEngine() {
    asked()
    throw new TypeError('Failed to fetch dynamically imported module: http://podium.test/a.js')
  },
}))

import { UpdatesProvider } from './updates-context'

afterEach(cleanup)

// It mounts outside the app's error screen: without its own, React removes the
// whole page for one refused file of a part nobody looks at (POD-9570).
it('keeps the app when the file of the update engine is refused', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  render(
    <UpdatesProvider>
      <p>the app</p>
    </UpdatesProvider>,
  )
  await waitFor(() => expect(asked).toHaveBeenCalled())
  // React removes the page only after it has tried to render the part once more.
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  expect(screen.getByText('the app')).toBeTruthy()
  expect(screen.queryByText(/not available offline/)).toBeNull()
})
