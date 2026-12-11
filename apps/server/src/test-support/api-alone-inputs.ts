/**
 * THE HAND-WRITTEN INPUTS OF THE API-ALONE HARNESS (POD-8185), by entry of `API_SURFACE`.
 *
 * A read (a tRPC query) of the driven set needs none: the harness builds its input from the
 * procedure's input schema and the fixtures (`api-alone.ts`, `inputFromSchema`). A write needs a
 * case here for EVERY branch that changes what it reaches, not only a minimal input: `startNow`,
 * `archived: true`, a parent-branch change, a credential with running sessions, a repository on
 * an online machine (design POD-8105, 3.3 item 5: review 1 found every miss on such a branch).
 * One family per block; the census (`api-surface.census.test.ts`) fails when a driven write has
 * no case here or a case names an entry that is not driven.
 *
 * Example, for the task that converts `layout.set`:
 *
 *   'trpc:layout.set': [
 *     { name: 'a layout', input: ({ userId }) => ({ userId, layout: { panes: [] } }) },
 *   ],
 */

import { asSessionId, asUserId, sessionUserStateRowId } from '@podium/model'

/** What every case may name: rows the harness seeds before it copies the database. */
export interface ApiAloneFixtures {
  readonly workspaceId: string
  /** The machine paired through the machine process, linked to it and to the reference. */
  readonly machineId: string
  /** A session of that machine whose row says `live`; its `last_active_at` is 2026-12-01. */
  readonly sessionId: string
  /** The person the harness signs in: the session's owner. */
  readonly userId: string
}

export interface ApiAloneCase {
  /** The branch it drives, named in a failure. */
  readonly name: string
  readonly input: (fixtures: ApiAloneFixtures) => unknown
  /** A `sync:` entry's contract version (`sync.submit`'s `version`); 1 when absent. */
  readonly version?: number
}

/** A session id no row has. */
const ABSENT_SESSION = 'sess-api-alone-absent-0001'

/** A person's rename: a name, an empty name (cleared), and a session that is not there. */
const RENAMES: readonly ApiAloneCase[] = [
  {
    name: 'a person names it',
    input: ({ sessionId }) => ({ sessionId, name: '  Named by a person ' }),
  },
  { name: 'a person clears the name', input: ({ sessionId }) => ({ sessionId, name: '' }) },
  {
    name: 'a session that does not exist',
    input: () => ({ sessionId: ABSENT_SESSION, name: 'Nobody' }),
  },
]

/**
 * A person reads it (POD-8157), each branch of the mark-read rule against the row's
 * `last_active_at` (2026-12-01): a receipt observed before that activity (its own time), one
 * observed after it (now: the post-read grace), none (now), and a session that is not there.
 */
const MARK_READS: readonly ApiAloneCase[] = [
  {
    name: 'observed before the last activity',
    input: ({ sessionId }) => ({ sessionId, readAt: '2026-11-30T00:00:00.000Z' }),
  },
  {
    name: 'observed after the last activity',
    input: ({ sessionId }) => ({ sessionId, readAt: '2026-12-02T00:00:00.000Z' }),
  },
  { name: 'no observed time', input: ({ sessionId }) => ({ sessionId }) },
  { name: 'a session that does not exist', input: () => ({ sessionId: ABSENT_SESSION }) },
]

const MARK_UNREADS: readonly ApiAloneCase[] = [
  { name: 'a person marks it unread', input: ({ sessionId }) => ({ sessionId }) },
  { name: 'a session that does not exist', input: () => ({ sessionId: ABSENT_SESSION }) },
]

const SNOOZE_SETS: readonly ApiAloneCase[] = [
  { name: 'until the next message', input: ({ sessionId }) => ({ sessionId, until: null }) },
  {
    name: 'until a time',
    input: ({ sessionId }) => ({ sessionId, until: '2099-01-01T00:00:00.000Z' }),
  },
  {
    name: 'a session that does not exist',
    input: () => ({ sessionId: ABSENT_SESSION, until: null }),
  },
]

const SNOOZE_CLEARS: readonly ApiAloneCase[] = [
  { name: 'a person ends the snooze', input: ({ sessionId }) => ({ sessionId }) },
  { name: 'a session that does not exist', input: () => ({ sessionId: ABSENT_SESSION }) },
]

/** The same branches through a tRPC route: each case carries its mutation id (see rename). */
const throughRoute = (cases: readonly ApiAloneCase[], tag: string): ApiAloneCase[] =>
  cases.map((which, at) => ({
    ...which,
    input: (fixtures: ApiAloneFixtures) => ({
      ...(which.input(fixtures) as object),
      mutationId: `mut_api_alone_${tag}_${at}`,
    }),
  }))

/** The person's row of a session as a generic record: its id names the person and the session. */
const rowId = ({ userId, sessionId }: ApiAloneFixtures) =>
  sessionUserStateRowId(asUserId(userId), asSessionId(sessionId))

export const API_ALONE_INPUTS: Readonly<Record<string, readonly ApiAloneCase[]>> = {
  // The session's name, by row (POD-8186).
  // The route mints a mutation id when the input carries none, each process its own: the
  // cases carry one, as an app's outbox does, so both processes record the same.
  'trpc:sessions.rename': RENAMES.map((which, at) => ({
    ...which,
    input: (fixtures: ApiAloneFixtures) => ({
      ...(which.input(fixtures) as object),
      mutationId: `mut_api_alone_rename_${at}`,
    }),
  })),
  'sync:sessions.rename': RENAMES,
  // The agent's own name is relay only: a person's submit is refused before the handler, the
  // same in every process. The relay arm is driven on the machine process (session-name test).
  'sync:sessions.title': [{ name: 'a person submits it', input: () => ({ name: 'Agent name' }) }],
  // A person's read mark and snooze, by row (POD-8157).
  'trpc:sessions.markRead': throughRoute(MARK_READS, 'mark_read'),
  'sync:sessions.markRead': MARK_READS,
  'trpc:sessions.markUnread': throughRoute(MARK_UNREADS, 'mark_unread'),
  'sync:sessions.markUnread': MARK_UNREADS,
  'trpc:snoozes.set': throughRoute(SNOOZE_SETS, 'snooze_set'),
  'sync:snoozes.set': SNOOZE_SETS,
  'trpc:snoozes.clear': throughRoute(SNOOZE_CLEARS, 'snooze_clear'),
  'sync:snoozes.clear': SNOOZE_CLEARS,
  'sync:records.sessionUserState.edit': [
    {
      name: 'a read mark',
      input: (fixtures) => ({ id: rowId(fixtures), patch: { readAt: '2026-12-03T00:00:00.000Z' } }),
    },
    {
      name: 'a snooze until the next message',
      input: (fixtures) => ({ id: rowId(fixtures), patch: { snoozedUntil: null } }),
    },
    {
      name: 'the snooze ended',
      input: (fixtures) => ({ id: rowId(fixtures), patch: {}, unset: ['snoozedUntil'] }),
    },
    {
      name: 'unread',
      input: (fixtures) => ({ id: rowId(fixtures), patch: { readAt: null } }),
    },
    {
      name: 'a session that does not exist',
      input: (fixtures) => ({
        id: rowId({ ...fixtures, sessionId: ABSENT_SESSION }),
        patch: { readAt: '2026-12-03T00:00:00.000Z' },
      }),
    },
  ],
  'sync:records.sessionUserState.remove': [
    { name: 'the person forgets the session', input: (fixtures) => ({ id: rowId(fixtures) }) },
    {
      name: 'a session that does not exist',
      input: (fixtures) => ({ id: rowId({ ...fixtures, sessionId: ABSENT_SESSION }) }),
    },
  ],
}
