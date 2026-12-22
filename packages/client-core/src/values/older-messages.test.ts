import { describe, expect, it } from 'vitest'
import { dayLabel } from '../transcript-time'
import { type OlderMessages, olderMessagesNote } from './older-messages'

const now = new Date(2026, 11, 22, 15, 0)
const december3 = new Date(2026, 11, 3, 9, 30)
const facts = (over: Partial<OlderMessages>): OlderMessages => ({
  reason: 'loading',
  machine: 'studio',
  oldestAt: december3.getTime(),
  empty: false,
  ...over,
})

describe('olderMessagesNote (POD-9195)', () => {
  it('says nothing when nothing is missing', () => {
    expect(olderMessagesNote(null, now)).toBeNull()
  })

  it.each([
    [
      'loading',
      'Older messages are still loading from studio. They will appear here on their own.',
      'The messages of this chat are still loading from studio. They will appear here on their own.',
    ],
    [
      'machine-offline',
      'Older messages are on studio, which is offline. They will appear here once it is back online.',
      'The messages of this chat are on studio, which is offline. They will appear here once it is back online.',
    ],
    [
      'app-offline',
      'You’re offline. Older messages will appear here once you’re connected again.',
      'You’re offline. The messages of this chat will appear here once you’re connected again.',
    ],
    [
      'not-read',
      'Older messages couldn’t be loaded. Open the chat again to retry.',
      'The messages of this chat couldn’t be loaded. Open the chat again to retry.',
    ],
  ] as const)('%s', (reason, above, empty) => {
    expect(olderMessagesNote(facts({ reason }), now)).toBe(above)
    expect(olderMessagesNote(facts({ reason, empty: true, oldestAt: undefined }), now)).toBe(empty)
  })

  it('dates what is lost with the words of the day divider', () => {
    const day = dayLabel(december3, now)
    expect(olderMessagesNote(facts({ reason: 'lost' }), now)).toBe(
      `Messages before ${day} can’t be shown. Podium couldn’t recover them from studio.`,
    )
    expect(olderMessagesNote(facts({ reason: 'machine-gone' }), now)).toBe(
      `Messages before ${day} may be missing. They were on studio, which is no longer connected to Podium.`,
    )
    const lastYear = new Date(2025, 2, 4, 10, 0)
    expect(olderMessagesNote(facts({ reason: 'lost', oldestAt: lastYear.getTime() }), now)).toBe(
      `Messages before ${dayLabel(lastYear, now)} can’t be shown. Podium couldn’t recover them from studio.`,
    )
  })

  it('names yesterday inside a sentence, and the time for today', () => {
    const at = (d: Date) => olderMessagesNote(facts({ reason: 'lost', oldestAt: d.getTime() }), now)
    expect(at(new Date(2026, 11, 21, 23, 59))).toMatch(/^Messages before yesterday can’t/)
    const today = new Date(2026, 11, 22, 9, 5)
    const time = today.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    expect(at(today)).toBe(
      `Messages before ${time} today can’t be shown. Podium couldn’t recover them from studio.`,
    )
  })

  it('says why its machine keeps failing to hand them over', () => {
    const day = dayLabel(december3, now)
    expect(olderMessagesNote(facts({ reason: 'unreadable' }), now)).toBe(
      `Messages before ${day} can’t be shown. Podium couldn’t read them on studio.`,
    )
    expect(
      olderMessagesNote(facts({ reason: 'not-sent', empty: true, oldestAt: undefined }), now),
    ).toBe('The messages of this chat can’t be shown. Podium couldn’t copy them from studio.')
  })

  it('goes without a date when the oldest message has none', () => {
    expect(olderMessagesNote(facts({ reason: 'lost', oldestAt: undefined }), now)).toMatch(
      /^Older messages can’t be shown\./,
    )
  })

  it('an empty chat of a removed machine cannot be shown', () => {
    expect(
      olderMessagesNote(facts({ reason: 'machine-gone', empty: true, oldestAt: undefined }), now),
    ).toBe(
      'The messages of this chat can’t be shown. They were on studio, which is no longer connected to Podium.',
    )
  })
})
