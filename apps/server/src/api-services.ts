/**
 * THE SERVICES A REQUEST MAY REACH (design "API without session objects", POD-8105, section
 * 3.1). Database only: every member reads and writes rows, creates a machine command or asks a
 * machine query, and none holds a session object, a daemon link or an `EventBus`.
 *
 * POD-8185 created this file empty, as a ROOT of the api import walk (`scripts/api-boundary.ts`):
 * nothing it reaches may reach `live/`, and no constructor of a member may take an `EventBus`.
 * POD-8186 adds the first members and puts it on the data composition (`services`).
 */

// biome-ignore lint/suspicious/noEmptyInterface: POD-8186 adds the first members.
export interface ApiServices {}
