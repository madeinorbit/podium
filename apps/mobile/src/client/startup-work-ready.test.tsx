import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useStartupWorkReady } from './startup-work-ready'

const seams = vi.hoisted(() => ({
  focused: true,
  mark: vi.fn(),
  usable: vi.fn(),
  workReady: vi.fn(),
}))
vi.mock('./projection-focus', () => ({ useProjectionFocus: () => seams.focused }))
vi.mock('../lib/startup-timing', () => ({
  startupTiming: { mark: seams.mark, usable: seams.usable, workReady: seams.workReady },
}))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  seams.focused = true
})

let native: ReturnType<typeof useStartupWorkReady>
function Probe({ ready }: { ready: boolean }) {
  native = useStartupWorkReady(ready)
  return null
}

it.each([
  true,
  false,
])('requires committed readiness and actual native appearance, ready first: %s', (readyFirst) => {
  const view = render(<Probe ready={readyFirst} />)
  if (!readyFirst) act(() => native.onAppear())
  expect(seams.usable).not.toHaveBeenCalled()
  if (readyFirst) act(() => native.onAppear())
  else view.rerender(<Probe ready />)
  expect(seams.usable).toHaveBeenCalledWith('work')
})

it('allows a valid empty/cached/offline Work list without requiring new sync or rows', () => {
  render(<Probe ready />)
  act(() => native.onAppear())
  expect(seams.mark).toHaveBeenCalledWith('work.ready')
  expect(seams.usable).toHaveBeenCalledWith('work')
})

it('does not count an unseen retained screen or a list that disappeared while loading', () => {
  seams.focused = false
  const view = render(<Probe ready={false} />)
  act(() => native.onAppear())
  view.rerender(<Probe ready />)
  expect(seams.usable).not.toHaveBeenCalled()
  act(() => native.onDisappear())
  seams.focused = true
  view.rerender(<Probe ready />)
  expect(seams.usable).not.toHaveBeenCalled()
  act(() => native.onAppear())
  expect(seams.usable).toHaveBeenCalledWith('work')
})
