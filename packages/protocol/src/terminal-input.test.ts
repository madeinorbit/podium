import { expect, it, vi } from 'vitest'
import { TerminalInputReceipts } from './terminal-input'

it('deduplicates across reply connections and keeps watermarks instead of evicting old writes', () => {
  const receipts = new TerminalInputReceipts(1)
  const write = vi.fn(() => true)
  expect(receipts.receive({ stream: 'device', seq: 4 }, write)).toBe('accepted')
  expect(receipts.receive({ stream: 'device', seq: 4 }, write)).toBe('accepted')
  expect(receipts.receive({ stream: 'device', seq: 3 }, write)).toBe('accepted')
  expect(receipts.receive({ stream: 'other', seq: 1 }, write)).toBe('rejected')
  expect(write).toHaveBeenCalledTimes(1)
  expect(receipts.receive({ stream: 'device', seq: 5 }, write)).toBe('accepted')
  expect(write).toHaveBeenCalledTimes(2)
})

it('does not acknowledge or consume a receipt when the native input boundary refuses', () => {
  const receipts = new TerminalInputReceipts()
  const write = vi.fn(() => false)
  expect(receipts.receive({ stream: 'device', seq: 1 }, write)).toBe('retry')
  write.mockReturnValue(true)
  expect(receipts.receive({ stream: 'device', seq: 1 }, write)).toBe('accepted')
  expect(write).toHaveBeenCalledTimes(2)
})

it('requires a receipt on both client encodings and on human daemon input', async () => {
  const { ClientPtyInputMetadata, DaemonPtyInputMetadata } = await import('./binary-envelope')
  const { ClientMessage } = await import('./messages/client')
  expect(
    ClientPtyInputMetadata.safeParse({ v: 1, type: 'ptyInput', sessionId: 'session' }).success,
  ).toBe(false)
  expect(
    ClientMessage.safeParse({ type: 'input', sessionId: 'session', data: 'eA==' }).success,
  ).toBe(false)
  expect(
    DaemonPtyInputMetadata.safeParse({
      v: 1,
      type: 'ptyInput',
      sessionId: 'session',
      inputOrigin: 'human',
    }).success,
  ).toBe(false)
})
