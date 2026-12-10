import { firstAdminMemberId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { DataEvents } from './data-events'

describe('workspace data events', () => {
  it('isolates workspaces and failing listeners; unsubscribe and close release listeners', async () => {
    const a = new DataEvents()
    const b = new DataEvents()
    const received = vi.fn()
    const other = vi.fn()
    a.on('auth.login', () => {
      throw new Error('an observer failed')
    })
    a.on('auth.login', async () => {
      throw new Error('an async observer failed')
    })
    const off = a.on('auth.login', received)
    b.on('auth.login', other)
    const event = { userId: firstAdminMemberId(), delivery: 'cookie' as const }
    expect(() => a.emit('auth.login', event)).not.toThrow()
    await Promise.resolve()
    expect(received).toHaveBeenCalledExactlyOnceWith(event)
    expect(other).not.toHaveBeenCalled()
    off()
    a.emit('auth.login', event)
    expect(received).toHaveBeenCalledTimes(1)
    b.close()
    b.emit('auth.login', event)
    expect(other).not.toHaveBeenCalled()
    a.close()
  })
})
