/**
 * NO SERVER PATH WRITES `reconnecting` (POD-6646, ADR 12 D1).
 *
 * The type system refuses it as a session status; this pins the rest. A drop
 * of the daemon link changes no session row and marks nothing: the row stays
 * `live`, readers show "reconnecting" from the machine's link, and the daemon's
 * list after the next connect says whether it still runs (POD-7684). The source scan keeps the literal out
 * of every server write path; the one display word left (the chat bridge's) is
 * listed, as is the migration that retires stored values.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'

const SERVER_SRC = join(import.meta.dirname, '..', '..')

/** Where the quoted word may appear outside tests, and why. */
const ALLOWED = new Set([
  // Read-only assistant views derive agent availability and turn status from the deck.
  'modules/assistant-connections/turn.ts',
  'modules/assistant-mcp/start-options.ts',
  // The migration that rewrites stored values to `live`, and its bundled copy.
  'migrations/drizzle-manifest.generated.ts',
  // A machine's link state as a placement refusal (fd65f289b0): the machine is reconnecting,
  // so work is not routed to it. Read from the link, never a session status.
  'modules/machines/service.ts',
  'modules/machines/machine-reads.ts',
  'modules/machines/small-queries.ts',
  'modules/fleet/dir-browse.ts',
  'modules/files/machine-queries.ts',
])

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

describe('reconnecting is not stored', () => {
  it('appears quoted in no server source outside its listed display and migration', () => {
    const found = sources(SERVER_SRC)
      .filter((path) => /['"]reconnecting['"]/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SERVER_SRC, path))
      .filter((path) => !ALLOWED.has(path))
    expect(found).toEqual([])
  })

  it('a daemon drop leaves the row live, and the next list keeps it so without a reattach', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      await attachHostDaemon(registry)
      const host = registry.sessionStore.hostMachine!.id
      const { sessionId } = await registry.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/p',
      })
      const bind = {
        type: 'bind' as const,
        sessionId,
        cmd: 'claude',
        cwd: '/p',
        agentKind: 'claude-code' as const,
        geometry: { cols: 80, rows: 24 },
      }
      await registry.gateway.routeDaemonFrame(host, bind)
      const session = registry.live.sessions.sessions.get(sessionId)!

      registry.gateway.detachDaemon(host)
      expect(session.status).toBe('live')
      expect((await store.sessions.getSession(sessionId))?.status).toBe('live')

      // The next daemon is asked once what it holds, never to reattach; its list keeps the row.
      const sent: { type: string; sessionId?: string; requestId?: string }[] = []
      await attachHostDaemon(registry, (m) => sent.push(m as (typeof sent)[number]))
      expect(sent.some((m) => m.type === 'reattach')).toBe(false)
      const request = sent.find((m) => m.type === 'machineSessionsHeldRequest')!
      const { type: _bind, sessionId: _id, ...facts } = bind
      await registry.gateway.routeDaemonFrame(host, {
        type: 'machineSessionsHeld',
        requestId: request.requestId!,
        sessions: [
          { sessionId, durableLabel: session.durableLabel, state: 'running', bind: facts },
        ],
        otherDurableLabels: [],
      })
      expect(session.status).toBe('live')
    } finally {
      await registry.dispose()
    }
  })
})
