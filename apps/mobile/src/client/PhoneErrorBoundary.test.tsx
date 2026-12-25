import { installClientLogging } from '@podium/client-core/logging'
import { resetLogging } from '@podium/logger'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PhoneErrorBoundary } from './PhoneErrorBoundary'

vi.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: vi.fn() }))
afterEach(cleanup)

it('offers a way out of a broken screen', () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  let broken = true
  function Screen() {
    if (broken) throw new Error('render probe')
    return <span>Work</span>
  }
  const onHome = vi.fn(() => {
    broken = false
  })
  const view = render(
    <PhoneErrorBoundary onHome={onHome}>
      <Screen />
    </PhoneErrorBoundary>,
  )
  fireEvent.click(view.getByText('Go to Work'))
  expect(onHome).toHaveBeenCalledOnce()
  expect(view.getByText('Work')).toBeTruthy()
  consoleError.mockRestore()
})

it('captures a render failure with its JS and component stacks before flushing', () => {
  const crash = vi.fn(async () => {})
  const unload = vi.fn(() => true)
  const logging = installClientLogging({
    role: 'mobile',
    version: 'test',
    console: false,
    transport: { forward: async () => {}, crash },
    unloadTransport: { forward: unload },
  })
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  const error = new Error('render probe')
  function BrokenScreen(): never {
    throw error
  }
  try {
    const view = render(
      <PhoneErrorBoundary>
        <BrokenScreen />
      </PhoneErrorBoundary>,
    )
    expect(view.getByText('Try again')).toBeTruthy()
    expect(crash).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          message: 'render probe',
          stack: expect.stringContaining('render probe'),
        }),
        context: expect.objectContaining({
          source: 'react-error-boundary',
          componentStack: expect.stringContaining('BrokenScreen'),
        }),
      }),
    )
    expect(unload).toHaveBeenCalled()
    view.unmount()
  } finally {
    logging.dispose()
    resetLogging()
    consoleError.mockRestore()
  }
})
