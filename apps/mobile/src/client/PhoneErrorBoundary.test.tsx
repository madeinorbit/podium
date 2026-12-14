import { installClientLogging } from '@podium/client-core/logging'
import { resetLogging } from '@podium/logger'
import { render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { PhoneErrorBoundary } from './PhoneErrorBoundary'

vi.mock('expo-router', () => ({ ErrorBoundary: () => <div>Try again</div> }))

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
