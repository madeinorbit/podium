/**
 * Real web save -> JSON HTTP -> sync.submit (the two preference records' edits,
 * POD-6673 and POD-6677) -> settings service -> SQLite. No agent is launched.
 *
 * The settings screen saves both preference tiers as generic edits: my
 * `userPreferences` record and the instance's `instancePreferences` record. The
 * outbox queues them in the app; here they are submitted over HTTP at once, which
 * is what the outbox's drain sends. There is no settings READ over HTTP any more
 * (the records reach an app on the feed), so a read here is the store's.
 */
import { applySettingsPatch, readSettingsLeaf } from '@podium/commands'
import {
  asAccountId,
  firstAdminMemberId,
  INSTANCE_PREFERENCES_ROW_ID,
  settingsLeafPaths,
  type UserId,
  userPreferencesRowId,
} from '@podium/model'
import { DEFAULT_SETTINGS, PodiumSettings, resolveRole } from '@podium/runtime'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../apps/server/src/command-principal'
import { PairingManager } from '../../apps/server/src/hub/pairing'
import { SessionRegistry } from '../../apps/server/src/live/relay'
import { RepoRegistry } from '../../apps/server/src/repo-registry'
import { appRouter } from '../../apps/server/src/router'
import { openTestStore } from '../../apps/server/src/test-support/open-test-store'
import { requestPartsOf } from '../../apps/server/src/test-support/request-parts'
import { makeTrpc } from '../../apps/web/src/app/trpc'
import { saveSettingsAsCommands } from '../../apps/web/src/features/settings/save-settings'

type Client = ReturnType<typeof makeTrpc>
type Values = Readonly<Record<string, unknown>>

/** One record edit over HTTP, as the outbox drain sends it: a leaf set to
 *  `undefined` is a reset (`unset`). */
async function submitEdit(
  client: Client,
  command: string,
  id: string,
  values: Values,
): Promise<void> {
  const patch: Record<string, unknown> = {}
  const unset: string[] = []
  for (const [path, value] of Object.entries(values)) {
    if (value === undefined) unset.push(path)
    else patch[path] = value
  }
  const reply = await (
    client as unknown as {
      sync: { submit: { mutate(input: unknown): Promise<{ outcome: string; refusal?: unknown }> } }
    }
  ).sync.submit.mutate({
    mutationId: crypto.randomUUID(),
    command,
    version: 1,
    input: { id, patch, ...(unset.length > 0 ? { unset } : {}) },
  })
  if (reply.outcome !== 'applied') throw new Error(`${command} refused: ${JSON.stringify(reply)}`)
}

/** The two writers the settings screen hands the save. */
const writers = (client: Client, user: UserId) => ({
  personal: async (values: Values) =>
    await submitEdit(client, 'records.userPreferences.edit', userPreferencesRowId(user), values),
  instance: async (values: Values) =>
    await submitEdit(
      client,
      'records.instancePreferences.edit',
      INSTANCE_PREFERENCES_ROW_ID,
      values,
    ),
})

async function withSettingsHttp(
  run: (fixture: {
    client: Client
    store: Awaited<ReturnType<typeof openTestStore>>
    user: UserId
    patches: Record<string, unknown>[]
    /** Write leaves as the settings screen does, then read what I now resolve. */
    seed: (values: Values) => Promise<PodiumSettings>
    save: (
      previous: PodiumSettings,
      next: PodiumSettings,
    ) => ReturnType<typeof saveSettingsAsCommands>
  }) => Promise<void>,
): Promise<void> {
  const store = await openTestStore(':memory:')
  const user = await firstAdminMemberId(store)
  // The HTTP fixture acts as this store's admin member, bound to its workspace
  // with the same owned scope the authenticated transport gives a person.
  const principal = userCommandPrincipal(store.workspaceId, user, 'admin')
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    pairing: new PairingManager({ store }),
  })
  const repos = new RepoRegistry(registry, store)

  const patches: Record<string, unknown>[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      // Each record edit's leaves as the save sent them: a reset reads as null.
      if (req.method === 'POST' && new URL(req.url).pathname === '/trpc/sync.submit') {
        const batch = (await req.clone().json()) as Record<
          string,
          { command: string; input: { patch: Record<string, unknown>; unset?: string[] } }
        >
        for (const envelope of Object.values(batch)) {
          if (!envelope.command.endsWith('Preferences.edit')) continue
          patches.push({
            ...envelope.input.patch,
            ...Object.fromEntries((envelope.input.unset ?? []).map((path) => [path, null])),
          })
        }
      }
      return fetchRequestHandler({
        endpoint: '/trpc',
        router: appRouter,
        req,
        createContext: () => ({
          ...requestPartsOf(registry),
          repos,
          capability: principal.capability,
          principal,
        }),
      })
    },
  })
  try {
    const client = makeTrpc(`http://127.0.0.1:${server.port}`, { report: false })
    const write = writers(client, user)
    const seed = async (values: Values) => {
      const personal: Record<string, unknown> = {}
      const instance: Record<string, unknown> = {}
      for (const [path, value] of Object.entries(values)) {
        if (path.startsWith('roles.') || path.startsWith('notifications.')) personal[path] = value
        else instance[path] = value
      }
      if (Object.keys(personal).length > 0) await write.personal(personal)
      if (Object.keys(instance).length > 0) await write.instance(instance)
      return await store.settings.getSettingsFor(user)
    }
    const save = (previous: PodiumSettings, next: PodiumSettings) =>
      saveSettingsAsCommands(client, previous, next, { online: true, ...write })
    await run({ client, store, user, patches, seed, save })
  } finally {
    server.stop(true)
    await registry.dispose()
    await store.close()
  }
}

describe('harness clears through the web save and HTTP transport', () => {
  it.each([
    'coding',
    'background',
  ] as const)('switching %s from managed to native deletes the saved harness and resolves the native role', async (role) =>
    withSettingsHttp(async ({ store, user, patches, seed, save }) => {
      const path = `roles.${role}.harness`
      const previous = await seed({
        [`roles.${role}.accountId`]: asAccountId('managed:anthropic'),
        [`roles.${role}.model`]: 'managed-model',
        [`roles.${role}.effort`]: 'high',
        [path]: 'claude-code',
      })
      expect(await store.settings.userPreferences.keysFor(user)).toContain(path)
      patches.length = 0

      const next = {
        ...previous,
        roles: {
          ...previous.roles,
          [role]: {
            ...previous.roles[role],
            accountId: asAccountId('native:codex'),
            model: 'auto',
            effort: 'auto',
            harness: undefined,
          },
        },
      }
      const result = await save(previous, next)
      expect(result.refusals).toEqual([])
      expect(patches).toEqual([
        {
          [`roles.${role}.accountId`]: 'native:codex',
          [path]: null,
          [`roles.${role}.model`]: 'auto',
          [`roles.${role}.effort`]: 'auto',
        },
      ])
      // The local baseline holds the cleared leaf as `undefined`; the store drops it.
      expect(result.saved.roles[role].harness).toBeUndefined()
      expect(await store.settings.userPreferences.keysFor(user)).not.toContain(path)

      // What I now resolve and the server's next launch settings read agree.
      const launchSettings = await store.settings.getSettingsFor(user)
      expect(launchSettings.roles[role]).toEqual(result.saved.roles[role])
      expect(resolveRole(launchSettings, role)).toMatchObject({
        accountId: 'native:codex',
        harness: 'codex',
        execution: role === 'background' ? 'api' : 'harness',
      })
    }))

  it('resetting to defaults removes the background harness preference and settings still load', async () =>
    withSettingsHttp(async ({ store, user, patches, seed, save }) => {
      const path = 'roles.background.harness'
      const previous = await seed({ [path]: 'codex' })
      expect(previous.roles.background.harness).toBe('codex')
      expect(DEFAULT_SETTINGS.roles.background).not.toHaveProperty('harness')
      patches.length = 0

      // SettingsView's reset action patches DEFAULT_SETTINGS into the edit form.
      const result = await save(previous, DEFAULT_SETTINGS)
      expect(result.refusals).toEqual([])
      expect(patches).toEqual([{ [path]: null }])
      expect(await store.settings.userPreferences.keysFor(user)).not.toContain(path)
      expect(result.saved.roles.background.harness).toBeUndefined()
      expect((await store.settings.getSettingsFor(user)).roles.background).toEqual(
        DEFAULT_SETTINGS.roles.background,
      )
    }))
})

describe('optional instance resets through the web save and HTTP transport', () => {
  const configured = {
    sandboxProviderOrder: ['provider-a', 'provider-b'],
    'transcripts.mirror': false,
    'deployment.authOpenMode': true,
    'deployment.updateChannel': 'dev',
    'deployment.connectEnabled': false,
    'deployment.telemetryUsage': 'off',
    'deployment.telemetryCrash': 'on',
    'deployment.telemetryInstallId': 'saved-install',
    'deployment.telemetrySince': 0,
  }
  // Personal leaves whose absence from DEFAULT_SETTINGS makes them clearable too.
  const personalConfigured = {
    'notifications.email': false,
    'notifications.emailMuted': ['mention' as const],
  }
  const instanceClears = Object.fromEntries(
    [...Object.keys(configured), ...Object.keys(personalConfigured)].map((path) => [path, null]),
  )
  const harnesses = Object.fromEntries(
    ['coding', 'background'].map((role) => [`roles.${role}.harness`, 'codex']),
  )
  // A role's chosen credential (credential management §9) is a personal choice
  // like its harness: absent from the defaults, so a reset clears it.
  const credentials = Object.fromEntries(
    ['coding', 'background'].map((role) => [`roles.${role}.credentialId`, 'cred_settings-reset']),
  )
  const roleChoices = { ...harnesses, ...credentials }
  const nullableHibernation = {
    'hibernation.loadPerCore': null,
    'hibernation.maxIdleSessions': null,
    'hibernation.idleShellMinutes': null,
    'hibernation.backstopMinutes': null,
  }

  it('audits every settings leaf omitted by DEFAULT_SETTINGS', () => {
    expect(
      settingsLeafPaths(PodiumSettings)
        .filter((path) => readSettingsLeaf(DEFAULT_SETTINGS, path) === undefined)
        .sort(),
    ).toEqual(
      [
        ...Object.keys(configured),
        ...Object.keys(personalConfigured),
        ...Object.keys(roleChoices),
      ].sort(),
    )
  })

  it('resetting all omitted optional leaves clears persisted preferences and settings still load', async () =>
    withSettingsHttp(async ({ store, user, patches, seed, save }) => {
      const seeded = await seed({
        ...roleChoices,
        ...personalConfigured,
        ...configured,
        ...nullableHibernation,
      })
      // Without mail delivery configured the server's resolved view folds the email leaves
      // away; the settings screen that loaded them from a mail-enabled server still resets
      // the omitted leaves it held, so present that baseline here.
      const previous = applySettingsPatch(seeded, personalConfigured)
      for (const [path, value] of Object.entries({ ...roleChoices, ...personalConfigured })) {
        expect(readSettingsLeaf(previous, path)).toEqual(value)
      }
      for (const [path, value] of Object.entries(configured)) {
        expect(readSettingsLeaf(previous, path)).toEqual(value)
        expect(readSettingsLeaf(await store.settings.getSettings(), path)).toEqual(value)
      }
      for (const path of Object.keys(personalConfigured)) {
        expect(readSettingsLeaf(await store.settings.getSettings(), path)).toBeUndefined()
      }
      patches.length = 0

      // SettingsView's Reset everything action patches this same default object.
      const result = await save(previous, DEFAULT_SETTINGS)
      expect(result.refusals).toEqual([])
      const received = Object.assign({}, ...patches)
      expect(patches).toHaveLength(2)
      expect(received).toEqual({
        ...instanceClears,
        ...Object.fromEntries(Object.keys(roleChoices).map((path) => [path, null])),
        ...Object.fromEntries(
          Object.keys(nullableHibernation).map((path) => [
            path,
            readSettingsLeaf(DEFAULT_SETTINGS, path),
          ]),
        ),
      })
      expect(result.saved).toEqual(DEFAULT_SETTINGS)
      expect(await store.settings.getSettingsFor(user)).toEqual(DEFAULT_SETTINGS)
      expect(await store.settings.getSettings()).toEqual(DEFAULT_SETTINGS)
      for (const path of [...Object.keys(roleChoices), ...Object.keys(personalConfigured)]) {
        expect(await store.settings.userPreferences.keysFor(user)).not.toContain(path)
      }
      for (const path of Object.keys(configured)) {
        expect(await store.settings.getSettings()).not.toHaveProperty(path)
      }

      patches.length = 0
      await save(result.saved, DEFAULT_SETTINGS)
      expect(patches).toEqual([])
    }))

  it('clears a transcript preference beside meaningful nulls and leaves omitted patch keys unchanged', async () =>
    withSettingsHttp(async ({ store, user, patches, seed, save }) => {
      const previous = await seed(configured)
      patches.length = 0
      const next = applySettingsPatch(previous, {
        'transcripts.mirror': undefined,
        ...nullableHibernation,
      })
      const result = await save(previous, next)
      expect(result.refusals).toEqual([])
      expect(patches).toEqual([{ 'transcripts.mirror': null, ...nullableHibernation }])
      for (const settings of [
        result.saved,
        await store.settings.getSettingsFor(user),
        await store.settings.getSettings(),
      ]) {
        expect(readSettingsLeaf(settings, 'transcripts.mirror')).toBeUndefined()
        expect(settings.deployment).toEqual(previous.deployment)
        for (const path of Object.keys(nullableHibernation)) {
          expect(readSettingsLeaf(settings, path)).toBeNull()
        }
      }
      // At rest the leaf is gone, not stored as a value.
      expect((await store.settings.getSettings()).transcripts).not.toHaveProperty('mirror')
    }))
})
