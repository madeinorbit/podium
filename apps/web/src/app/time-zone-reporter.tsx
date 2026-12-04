/**
 * MY TIME ZONE ON MY PREFERENCES (POD-7719): the browser's own zone, written to
 * my synced `userPreferences` record so a Concertmaster names times in it.
 * Nobody types it. It is written only when it differs from what is stored, and
 * once per load: the device I used last decides.
 */

import { useCommands } from '@podium/client-core/react'
import type { MobxPool } from '@podium/client-graph'
import { myPreferences } from '@podium/client-graph/per-user-records'
import { PersonTimeZone } from '@podium/model'
import { useEffect, useRef } from 'react'
import { useWorklistPoolProjection } from './store-worklist-pool'
import type { Trpc } from './trpc'

/** The browser's IANA zone ("Europe/Berlin"), or undefined when it gives none. */
export function browserTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return zone && PersonTimeZone.safeParse(zone).success ? zone : undefined
  } catch {
    return undefined
  }
}

/**
 * The zone to record, or undefined for nothing to do: my record is not in the
 * pool yet (`stored` undefined), the browser has no zone, or it is stored already.
 */
export function timeZoneToRecord(
  stored: string | undefined,
  browser: string | undefined,
): string | undefined {
  if (stored === undefined || browser === undefined || stored === browser) return undefined
  return browser
}

const storedTimeZoneOf = (pool: MobxPool): string | undefined => myPreferences(pool)?.timeZone

/** Records the browser's zone on my preferences. Renders nothing. */
export function TimeZoneReporter(): null {
  const stored = useWorklistPoolProjection(storedTimeZoneOf, undefined)
  const setPreferences = useCommands<Trpc>().preferences.setPreferences
  const written = useRef(false)
  useEffect(() => {
    if (written.current) return
    const zone = timeZoneToRecord(stored, browserTimeZone())
    if (zone === undefined) return
    written.current = true
    void setPreferences({ timeZone: zone })
  }, [stored, setPreferences])
  return null
}
