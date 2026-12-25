import { DEFER_NEXT_MESSAGE, snoozeUntil1h } from '@podium/model'
import type { ScreenMenuEntry } from '../screen-actions'
import { isMenuSection } from '../screen-actions'

/** iOS menus write Title Case, as UIKit's do; the web app writes sentences. */
export function sentenceCaseLabel(label: string): string {
  const [first = '', ...rest] = label.split(' ')
  return [
    first,
    ...rest.map((word) => (/^[A-Z][a-z]/.test(word) ? word.toLowerCase() : word)),
  ].join(' ')
}

export function sentenceCaseEntries(entries: readonly ScreenMenuEntry[]): ScreenMenuEntry[] {
  return entries.map((entry) =>
    isMenuSection(entry)
      ? { ...entry, items: sentenceCaseEntries(entry.items) }
      : { ...entry, label: sentenceCaseLabel(entry.label) },
  )
}

/** Local YYYY-MM-DD for `now + days`: the shape a deferral by day is sent in. */
function dayFrom(now: number, days: number): string {
  const day = new Date(now)
  day.setDate(day.getDate() + days)
  const two = (value: number) => String(value).padStart(2, '0')
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`
}

/** The desktop's snooze choices, in its words. */
export const SNOOZE_CHOICES: readonly { label: string; until: (now: number) => string }[] = [
  { label: 'For 1 hour', until: (now) => snoozeUntil1h(now) },
  { label: 'Until tomorrow', until: (now) => dayFrom(now, 1) },
  { label: 'For a week', until: (now) => dayFrom(now, 7) },
  { label: 'Until next message', until: () => DEFER_NEXT_MESSAGE },
]
