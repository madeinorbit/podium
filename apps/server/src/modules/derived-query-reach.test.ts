/**
 * EVERY QUERY THE DERIVED BUILDER SERVES HAS A DECLARED ANSWER ON SESSION REACH (POD-8700).
 *
 * Sessions are private (design §2.3, POD-6283): only a session's owner reads anything about it.
 * `derivedFamilyProcedures` hands every query the caller's `reach` beside its input, because a
 * family's service selector narrows the state and two reads (`interactions.list`,
 * `interactions.forSession`) once served every member's asks to every member. This census
 * holds each served query to one of the answers below, by `family.name`:
 *
 *  - `reach`: it filters with the builder's reach. Checked here on the mechanism: its `run`
 *    takes the reach. The behaviour is proven where the note says.
 *  - `owner-checked`: it reads about sessions and its service checks the caller owns each
 *    one (`privateAccess.ownsSession`, `isPrivateOwner`, `mayRead`), before the read.
 *  - `caller-keyed`: it reads the caller's own rows, keyed by the caller.
 *  - `no-session-data`: what it returns names no session.
 *
 * A query served through the builder with no entry here fails by name, and so does an entry
 * whose query is no longer served: a new read has to say which one it is, in a diff a
 * reviewer sees.
 */

import { describe, expect, it } from 'vitest'
import { appRouter } from '../router'
import { servedDerivedQueries } from './derived-family'

type Reach =
  | { readonly kind: 'reach'; readonly proof: string }
  | { readonly kind: 'owner-checked'; readonly how: string }
  | { readonly kind: 'caller-keyed'; readonly how: string }
  | { readonly kind: 'no-session-data'; readonly why: string }

const reach = (proof: string): Reach => ({ kind: 'reach', proof })
const ownerChecked = (how: string): Reach => ({ kind: 'owner-checked', how })
const callerKeyed = (how: string): Reach => ({ kind: 'caller-keyed', how })
const none = (why: string): Reach => ({ kind: 'no-session-data', why })

const SESSION_READ = 'privateAccess.ownsSession before the read (sessions/queries.ts)'

const DERIVED_QUERY_REACH: Readonly<Record<string, Reach>> = {
  'interactions.list': reach("two-member-session-reads.test.ts: the caller's sessions' asks only"),
  'interactions.forSession': reach(
    'two-member-session-reads.test.ts: empty for a session not reached',
  ),
  'perf.snapshot': reach("perf/queries.test.ts: switch traces of the caller's sessions only"),
  'machineQueries.ask': reach(
    'memberAnswer: the memory breakdown keeps the agents of reachable sessions only',
  ),

  'sessions.contextRead': ownerChecked(SESSION_READ),
  'sessions.list': ownerChecked(SESSION_READ),
  'sessions.activityHistory': ownerChecked(SESSION_READ),
  'sessions.transcriptRead': ownerChecked(SESSION_READ),
  'sessions.status': ownerChecked(SESSION_READ),
  'sessions.resolve': ownerChecked(SESSION_READ),
  'sessions.read': ownerChecked(SESSION_READ),
  'sessions.recap': ownerChecked(SESSION_READ),
  'effects.wait': ownerChecked(
    "the kind's target, and a session-targeted record's owner or writer (effects/queries.ts)",
  ),
  'effects.list': ownerChecked(
    "the kind's target, and a session-targeted record's owner or writer (effects/queries.ts)",
  ),
  'search.query': ownerChecked(
    'MemoryVisibilityPolicy.mayRead: isPrivateOwner on each session hit',
  ),
  'conversations.search': ownerChecked("the caller's reader view: mayRead('conversation')"),
  'cost.task': ownerChecked(
    "per-session lines cut to owned sessions (ownSessionCostsOnly); the task's totals are the task's",
  ),
  'cost.taskComparison': ownerChecked(
    "per-session lines cut to owned sessions (ownSessionCostsOnly); the task's totals are the task's",
  ),

  'snoozes.list': callerKeyed("the caller's snoozes"),
  'notices.list': callerKeyed("the caller's notices"),
  'notices.unreadCount': callerKeyed("the caller's notices"),
  'memory.preview': callerKeyed("the caller's person memory"),
  'memory.search': callerKeyed("the caller's person memory"),
  'memory.export': callerKeyed("the caller's person memory"),
  'automations.list': callerKeyed('automations the caller owns (listForUser)'),
  'automations.runs': callerKeyed('runs of automations the caller owns (runsForUser)'),
  'usage.summary': callerKeyed("the caller's own usage buckets, on a machine it may read"),
  'quota.refresh': callerKeyed("the caller's custody machines"),
  'quota.summary': callerKeyed("the caller's custody machines"),
  'quota.history': callerKeyed("the caller's history"),
  'assistantConnections.alerts': callerKeyed("the caller's own connection"),
  'assistantConnections.list': callerKeyed("the caller's connected assistants"),
  'assistantConnections.choices': callerKeyed('the machines the caller may use'),
  'assistantConnections.names': none(
    'the names of assistants that created tasks; tasks are readable by every member',
  ),
  'credentials.list': callerKeyed("the caller's credentials"),
  'credentials.signInStatus': callerKeyed("the caller's own sign-in attempt"),
  'credentials.chatgptSignInStatus': callerKeyed("the caller's own sign-in attempt"),
  'auth.profile': callerKeyed("the caller's own member record"),

  'sessions.concurrencyHistory': none('fleet-wide counts of working agents'),
  'cost.tasks': callerKeyed(
    'CostService.tasks scopes transcript folds and session counts to the caller',
  ),
  'features.state': none('feature flags'),
  'repos.list': none('repository roots filtered by machine manage or use (fleet/queries.test.ts)'),
  'repos.listDetailed': none(
    'repository rows filtered by machine manage or use (fleet/queries.test.ts)',
  ),
  'repos.inferFromPath': none(
    'a path inferred only from roots with machine manage or use (fleet/queries.test.ts)',
  ),
  'models.catalog': none("a machine's model catalog, guarded by the caller's machine see access"),
  'files.read': none('issue artifact snapshots; tasks are readable by every member'),
  'agentProfiles.list': none('shared deployment profiles'),
  'agentProfiles.show': none('shared deployment profiles'),
  'agentProfiles.export': none('shared deployment profiles'),
  'cloud.capabilities': none('provider capabilities'),
  'cloud.deletePreview': ownerChecked('the sandbox manager alone (cloud/trpc.ts)'),
  'cloud.projectEnvironment': callerKeyed('workspace and caller names only'),
  'cloud.projectLog': ownerChecked('the session and sandbox owner (cloud/project-environment.ts)'),
  'cloud.agentSetup': callerKeyed("only the caller's own file names and omissions"),
  'cloud.settings': none('git issuer and admin-only provider status and limits'),
  'layout.get': callerKeyed("the caller's own layout snapshot (layoutAuthzDepsOf -> layoutActor)"),
  'updates.checkSpace': none('machine space limits for machines the caller may see'),
  'updates.proposal': none('the development release proposal, admin-only'),
  'updates.fleet': none('the update fleet inventory and convergence state'),
  'operations.active': none('admin-only instance operation payloads'),
  'operations.history': none('admin-only instance operation history'),
  'vault.status': none('vault state'),
  'credentials.serverAiStatus': none("the server's own AI status"),
  'setup.info': none('instance facts'),
  'setup.options': none('instance facts'),
  'setup.commandFor': none('a setup command'),
  'setup.channel': none('instance facts'),
  'setup.provenance': none('settings layer names'),
  'auth.status': none('instance facts'),
  'telemetry.state': none('telemetry consent'),
  'telemetry.preview': none('bucketed aggregate counts'),
}

describe('session reach of every derived query (POD-8700)', () => {
  // The router is what builds every family; reading it keeps the import from being elided.
  const served = (appRouter ? servedDerivedQueries() : new Map()) as ReturnType<
    typeof servedDerivedQueries
  >

  it('classifies every query the builder serves, and no query it does not serve', () => {
    expect([...served.keys()].sort()).toEqual(Object.keys(DERIVED_QUERY_REACH).sort())
  })

  it.each(
    Object.entries(DERIVED_QUERY_REACH).filter(([, entry]) => entry.kind === 'reach'),
  )('%s filters with the reach the builder hands it', (name) => {
    const query = served.get(name)
    expect(query, name).toBeDefined()
    // The mechanism, not a name: the run takes the builder's options and reads `reach`.
    expect(String(query?.run), name).toMatch(/\breach\b/)
  })
})
