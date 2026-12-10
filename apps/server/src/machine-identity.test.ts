/**
 * THE HOST MACHINE'S IDENTITY, END TO END (POD-318).
 *
 * Three properties, and each one is a thing that used to be untrue:
 *
 *  1. THE SENTINELS ARE GONE. Installs that predate this issue carried a
 *     `machines` row called `'local'` and sessions/repos/conversations rows on
 *     `'local'` or the `'__local__'` column default. The one-time rewrite that
 *     folded them onto this host's minted id was retired at POD-3246, once no
 *     release could still be carrying one; what stayed is the refusal, which
 *     stops the boot rather than serving rows the fleet cannot see.
 *  2. THE SPLIT-MODE DAEMON. It reads the SAME `<stateDir>/machine.id` the server
 *     read and presents that id in an ordinary `hello`, credentialed by the
 *     loopback bootstrap secret — the same path a remote takes.
 *  3. NO PLACEHOLDER. Implicit session placement refuses until an assigned daemon
 *     is available; machine authentication requires an explicit enrolled identity.
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asSessionId, firstAdminMemberId, type RepoId } from '@podium/model'
import { openDatabase } from '@podium/runtime/sqlite'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMachineDirectory, createResolvedMachineDirectory } from './gateway/machine-directory'
import { SessionRegistry } from './relay'
import { deriveRepoId } from './repo-id'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { openTestStore } from './test-support/open-test-store'
import { seedSessionRow } from './test-support/session-row-seed'

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

const dirs: string[] = []
const tmpDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-machine-identity-'))
  dirs.push(dir)
  return join(dir, 'podium.db')
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const HOST = asMachineId('7a0f1b64-2c33-4a5d-9e10-0b1c2d3e4f50')
/** The workspace the test store is for; raw inserts name it, as every workspace row must. */
const WS = SELF_HOSTED_WORKSPACE_ID

/**
 * A database as a pre-POD-318 build left it: the `machines` row literally named
 * `'local'`, one session on `'local'` and one on the `'__local__'` column default,
 * a repo and a conversation on the placeholder. Written with raw SQL because no
 * code in the tree can produce these values any more — which is the point.
 */
async function seedLegacyDb(path: string): Promise<void> {
  // Let the migration chain build the schema, then close and write behind it.
  await (await openTestStore(path, HOST)).close()
  const db = openDatabase(path)
  db.exec(`
    DELETE FROM machines;
    INSERT INTO machines (workspace_id, id, name, hostname, token_hash, created_at, last_seen_at)
      VALUES ('${WS}', 'local', 'old-host', 'old-host', '${sha256('legacy-secret')}', 't', 't');
    INSERT INTO grants (workspace_id, resource_kind, resource_id, grantee, verb, owner, visibility, created_at, actor_kind, custody)
      VALUES ('${WS}', 'machine', 'local', '${firstAdminMemberId()}', 'manage', '${firstAdminMemberId()}', 'owned-compute', 't', 'user', 1);
    INSERT INTO sessions
      (workspace_id, id, owner_user_id, agent_kind, cwd, title, origin_kind, status, durable_label,
       created_at, last_active_at, machine_id)
      VALUES ('${WS}', 's-local', '${firstAdminMemberId()}', 'shell', '/w', 'a', 'spawn', 'live', 'podium-s-local',
              't', 't', 'local'),
             ('${WS}', 's-placeholder', '${firstAdminMemberId()}', 'shell', '/w', 'b', 'spawn', 'live',
              'podium-s-placeholder', 't', 't', '__local__');
    INSERT INTO repos (workspace_id, machine_id, path, repo_name, added_at)
      VALUES ('${WS}', '__local__', '/legacy/repo', 'repo', 't');
    INSERT INTO conversations (workspace_id, id, agent_kind, provider_id, machine_id)
      VALUES ('${WS}', 'c-legacy', 'claude-code', 'claude-jsonl', '__local__');
  `)
  db.close()
}

describe('the boot refusal that replaced the one-time upgrade', () => {
  it('refuses to open a pre-POD-318 database, naming every place a sentinel is stored', async () => {
    // The rewrite that used to fold these rows onto the host id was deleted at
    // POD-3246: the sentinels stopped being written on 2026-08-02 and the first
    // release of any kind is v0.1.0-edge.1 on 2026-08-17, so no database a
    // shipped Podium has ever written can contain one. A database that does is
    // one the fleet cannot see, and the boot says so instead of serving it.
    const path = tmpDb()
    await seedLegacyDb(path)

    await expect(openTestStore(path, HOST)).rejects.toThrow(
      /retired machine sentinels.*machines\.id.*repos\.machine_id.*sessions\.machine_id/s,
    )
  })

  it('finds a sentinel in a table no hand-written list would have named', async () => {
    // `issues.machine_id` is an issue's machine pin — ordinary user data that
    // could name the machine the UI called `local`, and the placeholder era did
    // ship a rewrite whose list was "sessions, repos, conversations". The scan
    // covers every machine column in the schema, which is what
    // `store/machines-sentinel-scan.test.ts` pins.
    const path = tmpDb()
    await (await openTestStore(path, HOST)).close()
    const db = openDatabase(path)
    db.exec(`
      INSERT INTO issues (workspace_id, id, owner_user_id, created_by_actor, created_by_on_behalf_of,
                          repo_path, seq, title, stage, parent_branch,
                          default_agent, created_at, updated_at, machine_id)
        VALUES ('${WS}', 'iss_1', '${firstAdminMemberId()}', '${firstAdminMemberId()}',
                '${firstAdminMemberId()}', '/r', 1, 'pinned', 'backlog', 'main',
                'claude-code', 't', 't', 'local');
    `)
    db.close()

    await expect(openTestStore(path, HOST)).rejects.toThrow(
      /retired machine sentinels.*issues\.machine_id/s,
    )
  })

  it('says nothing on a database no sentinel was ever written to', async () => {
    const store = await openTestStore(':memory:', HOST)
    expect(await store.machines.legacyMachineSentinelSites()).toEqual([])
    await store.repos.addRepo('/w', HOST)
    expect(await store.machines.legacyMachineSentinelSites()).toEqual([])
    await store.close()
  })
})

/**
 * THE CASE THAT CAN ACTUALLY HURT SOMEBODY.
 *
 * Retiring an upgrade makes two databases easy to test — a fresh one and a
 * deliberately legacy one — and leaves the third untested: the one a person is
 * running RIGHT NOW, which went through those upgrades on some earlier boot and
 * must keep opening in silence. A refusal that fired on it would take a live
 * install down at the exact moment the code that used to repair it was deleted.
 *
 * So this seeds the pre-POD-318 shape, replays byte for byte what the two
 * retired upgrades wrote, and asserts the boot says nothing at all.
 */
describe('a database that already ran the retired upgrades', () => {
  /** Exactly what `migrateLegacyMachineIdentity` and `migrateLegacyRepoIdentity`
   *  left behind: sentinels folded onto the host id (the `machines` row RENAMED,
   *  not re-inserted), an identity and a prefix on the repo, and the spent-once
   *  marker in `meta`. */
  function replayRetiredUpgrades(path: string): RepoId {
    const db = openDatabase(path)
    const repoId = deriveRepoId({ machineId: HOST, path: '/legacy/repo' })
    db.exec(`
      UPDATE OR REPLACE machines SET id = '${HOST}' WHERE id IN ('local', '__local__');
      UPDATE grants SET resource_id = '${HOST}' WHERE resource_kind = 'machine' AND resource_id = 'local';
      UPDATE OR REPLACE sessions SET machine_id = '${HOST}'
        WHERE machine_id IN ('local', '__local__');
      UPDATE OR REPLACE repos SET machine_id = '${HOST}'
        WHERE machine_id IN ('local', '__local__');
      UPDATE OR REPLACE conversations SET machine_id = '${HOST}'
        WHERE machine_id IN ('local', '__local__');
      UPDATE repos SET repo_id = '${repoId}' WHERE repo_id IS NULL;
      INSERT INTO repo_prefixes (workspace_id, repo_id, prefix) VALUES ('${WS}', '${repoId}', 'LEG');
      INSERT INTO meta (key, value) VALUES ('repo-identity-upgrade', 't');
    `)
    db.close()
    return repoId
  }

  it('opens in silence, and keeps every row the upgrades moved', async () => {
    const path = tmpDb()
    await seedLegacyDb(path)
    const repoId = replayRetiredUpgrades(path)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const store = await openTestStore(path, HOST)

      // Nothing refused, and nothing warned either — a live install's boot log
      // does not gain a line because an upgrade was deleted underneath it.
      expect(warn).not.toHaveBeenCalled()
      expect(await store.machines.legacyMachineSentinelSites()).toEqual([])

      // And the rows are exactly where the upgrades put them.
      expect((await store.sessions.loadSessions()).map((s) => s.machineId)).toEqual([HOST, HOST])
      expect((await store.repos.listRepos()).map((r) => r.machineId)).toEqual([HOST])
      expect((await store.repos.listRepos())[0]?.repoId).toBe(repoId)
      expect(await store.repos.prefixForRepoId(repoId)).toBe('LEG')
      const machines = await store.machines.listMachines()
      expect(machines).toHaveLength(1)
      expect(machines[0]?.id).toBe(HOST)
      // The RENAME is why this survived: a fresh insert would have dropped the
      // owner the legacy row carried, and split the fleet in half.
      expect(await store.machines.custodian(machines[0]!.id)).toBe(firstAdminMemberId())
      await store.close()
    } finally {
      warn.mockRestore()
    }
  })

  it('and the seed itself would have been refused — the assertion above is not vacuous', async () => {
    const path = tmpDb()
    await seedLegacyDb(path)
    await expect(openTestStore(path, HOST)).rejects.toThrow(/retired machine sentinels/)
  })
})

describe('machine authentication requires an explicit identity', () => {
  it('refuses an unhinted token without consulting credentials', async () => {
    const authenticateDaemon = vi.fn()
    const machines = { authenticateDaemon }
    expect(await createMachineDirectory(machines).verifyMachineToken('shared-secret')).toBeNull()
    expect(createResolvedMachineDirectory(machines).verifyMachineToken('shared-secret')).toBeNull()
    expect(authenticateDaemon).not.toHaveBeenCalled()
  })

  it('authenticates the explicitly named machine and refuses an incorrect token', async () => {
    const placed = asMachineId('explicit-fleet-machine')
    const authenticateDaemon = vi.fn((frame) =>
      frame.machineId === placed && frame.token === 'machine-token'
        ? { ok: true as const, machineId: placed, name: 'self-hosted' }
        : { ok: false as const, reason: 'invalid credential' },
    )
    const machines = { authenticateDaemon }
    const directory = createMachineDirectory({
      authenticateDaemon: async (frame) => authenticateDaemon(frame),
    })
    expect(await directory.verifyMachineToken('machine-token', placed)).toMatchObject({
      machine: placed,
    })
    expect(
      createResolvedMachineDirectory(machines).verifyMachineToken('machine-token', placed),
    ).toMatchObject({ machine: placed })
    expect(await directory.verifyMachineToken('wrong', placed)).toBeNull()
  })
})

describe('composition threads deployment identity explicitly', () => {
  it('derives fleet and durable-session namespaces from the constructor parameter', async () => {
    const store = await openTestStore(':memory:', HOST)
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'blue' })
    await store.machines.upsertMachine({
      id: HOST,
      name: 'host',
      hostname: 'host',
      tokenHash: 'test',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: true, agentExecution: true },
    })
    await store.machines.setServiceAssignment(HOST, { server: true, agentExecution: true })
    await registry.modules.machines.attach(HOST, () => {})

    expect(registry.modules.machines.instanceId).toBe('blue')
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/w',
    })
    const session = await store.sessions.getSession(sessionId)
    expect(session?.durableLabel).toBe('podium-blue-' + sessionId)

    const headless = await registry.modules.sessions.headless.createHeadlessSession(
      registry.modules.sessions.serverWriter,
      {
        ownerUserId: firstAdminMemberId(),
        agentKind: 'claude-code',
        cwd: '/w',
      },
    )
    expect((await store.sessions.getSession(headless.sessionId))?.durableLabel).toBe(
      'podium-blue-' + headless.sessionId,
    )
    await registry.dispose()
    await store.close()
  })
})

describe('rows are attributed from birth — there is no placeholder phase', () => {
  it('refuses implicit placement before any daemon is available without creating a session', async () => {
    const store = await openTestStore(':memory:', HOST)
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      await expect(
        registry.modules.sessions.createSession({ agentKind: 'shell', cwd: '/w' }),
      ).rejects.toThrow('no assigned and available daemon')
      expect(await store.sessions.loadSessions()).toEqual([])
    } finally {
      await registry.dispose()
      await store.close()
    }
  })

  it('a durable session row cannot be written without a machine', async () => {
    // R1's guarantee, at the layer that would have silently supplied `'__local__'`:
    // the column has no default any more, so the store must be told.
    const store = await openTestStore(':memory:', HOST)
    const row = {
      id: asSessionId('s-no-machine'),
      ownerUserId: firstAdminMemberId(),
      agentKind: 'shell' as const,
      cwd: '/w',
      title: 't',
      name: null,
      nameSource: null,
      originKind: 'spawn' as const,
      conversationId: null,
      resumeKind: null,
      resumeValue: null,
      status: 'live' as const,
      exitCode: null,
      durableLabel: 'podium-s-no-machine',
      createdAt: 't',
      lastActiveAt: 't',
      lastOutputAt: null,
      lastInputAt: null,
      lastResumedAt: null,
      archived: false,
      workState: null,
    }

    await expect(
      // @ts-expect-error machineId is REQUIRED (POD-318) — this is the compile-time
      // half of the same guarantee the runtime throw below is the other half of.
      seedSessionRow(store, fixtureWriteScope(), row),
    ).rejects.toThrow()
    await store.close()
  })
})
