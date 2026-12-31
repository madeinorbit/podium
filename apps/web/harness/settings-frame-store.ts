import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { cloudSettingsFixture } from './cloud-settings-fixture'
/** Isolated fixtures for the shipping settings view. No requests reach a server. */

import '@podium/client-graph/synced-models'
import { MobxPool } from '@podium/client-graph/pool'
import { createPoolProjection } from '@podium/client-graph/runtime-pool'
import {
  asUserId,
  INSTANCE_PREFERENCES_ROW_ID,
  type MemberView,
  memoryFactRowId,
  resolveInstancePreferences,
  resolveUserPreferences,
} from '@podium/model'
import { FEATURES } from '@podium/protocol'
import { observable, runInAction } from 'mobx'
import { useMemo, useSyncExternalStore } from 'react'
import { headerEntities } from '../../../packages/client-graph/src/header-entities'
import { liveFixture } from '../../../packages/client-graph/src/live-fixture'
import { accountCapabilities, passwordCapabilities } from '../src/test-support/auth-capabilities'

const params = new URLSearchParams(location.search)
export const hosted = params.has('hosted')
export const member = params.get('as') === 'member'
const selected = observable.map<string, string | null>([['page', params.get('page')]])
export const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
pool.apply({
  type: 'update',
  rows: [
    {
      kind: 'userPreferences',
      id: 'demo',
      value: {
        ...resolveUserPreferences(
          params.has('sandbox') ? { 'sandboxes.bringAgentSetup': true } : undefined,
          asUserId('demo'),
        ),
        id: 'demo',
      } as never,
    },
    {
      kind: 'instancePreferences',
      id: INSTANCE_PREFERENCES_ROW_ID,
      value: { ...resolveInstancePreferences(undefined), id: INSTANCE_PREFERENCES_ROW_ID } as never,
    },
  ],
})
const hasMemoryFacts = params.has('saved-facts')
if (hasMemoryFacts) {
  const id = memoryFactRowId('demo', 'm-example')
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'memoryFact',
        id,
        value: {
          id,
          factId: 'm-example',
          ownerUserId: 'demo',
          scope: 'user',
          tier: 'profile',
          text: 'I prefer short summaries with links to the original files.',
          saidByPerson: true,
          createdAt: '2026-10-01T10:00:00Z',
          reinforcedAtMs: Date.parse('2026-10-01T10:00:00Z'),
          pinned: true,
        } as never,
      },
    ],
  })
}
const catalog: { machines: string[]; repositories: string[] } = { machines: [], repositories: [] }
pool.sources.register(['settingsWindow', 'settingsCatalog', 'settingsRepository', 'preference'], {
  read(entity, id) {
    return entity === 'settingsWindow'
      ? { settingsTab: selected.get('page') ?? null }
      : entity === 'settingsCatalog'
        ? catalog
        : entity === 'settingsRepository'
          ? repositories.find((repo) => repo.path === id)
          : entity === 'preference'
            ? { value: deviceState.get(id) }
            : undefined
  },
  dispose() {},
})
export const useWorklistPool = () => pool
export function useWorklistPoolProjection<T>(read: (pool: MobxPool) => T) {
  const projection = useMemo(() => createPoolProjection(pool, read), [read])
  return useSyncExternalStore(projection.subscribe, projection.getSnapshot)
}
const deviceValues = observable.map<string, string | null>()
const listeners = new Set<(keys: ReadonlySet<string>) => void>()
export const deviceState = {
  get: (key: string) =>
    deviceValues.has(key)
      ? deviceValues.get(key)!
      : localStorage.getItem(`settings-harness:${key}`),
  set: (key: string, value: string | null) => {
    runInAction(() => deviceValues.set(key, value))
    if (value === null) localStorage.removeItem(`settings-harness:${key}`)
    else localStorage.setItem(`settings-harness:${key}`, value)
    for (const listener of listeners) listener(new Set([key]))
  },
  subscribe: (listener: (keys: ReadonlySet<string>) => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
}
pool.bindLayout({
  read: deviceState.get,
  write: (key, value) => deviceState.set(key, value as string | null),
  ready: () => true,
})
const live = liveFixture(pool)
live.outbox({ pending: 0, deadLetters: [] })
const repositories: {
  path: string
  repoId: string
  name: string
  prefix: string
  defaultParentBranch: string
  checkouts: unknown[]
}[] = []
const setupInfo = {
  configured: true,
  mode: 'server',
  networkOption: 'own-domain',
  publicUrl: 'https://podium.example.com',
  port: 18787,
  appVersion: '0.3.1',
  transcriptLake: 'off',
  bindHost: '0.0.0.0',
  ...(params.has('unsupported-port') && {
    networkOption: 'manual',
    publicUrl: 'https://example.com',
  }),
}
const answers: Record<string, unknown> = {
  'cloud.capabilities.query': { enabled: params.has('sandbox'), sizes: ['medium'] },
  'cloud.projectEnvironment.query': { personal: ['PREVIEW_KEY'], workspace: ['PACKAGE_TOKEN'] },
  'cloud.agentSetup.query': {
    version: 3,
    files: [
      'AGENTS.md',
      '.claude/commands/review.md',
      '.codex/config.toml',
      '.agents/skills/design/SKILL.md',
    ],
    servers: ['.codex/config.toml · docs'],
    omitted: [
      { path: '.claude.json · tracker', reason: 'needs its secret' },
      { path: '.agents/skills/deploy/SKILL.md', reason: 'secret detected' },
    ],
  },
  'workspace.limits.query': params.has('limits')
    ? {
        limits: {
          members: 3,
          machines: 2,
          storedBytes: 5_000_000_000,
          upgradeUrl: 'https://plans.example/upgrade',
        },
        current: { members: 3, machines: 2, storedBytes: 4_250_000_000 },
        canUpgrade: !member,
      }
    : null,
  'settings.viewer.query': {
    permitted: {
      'records.userPreferences.edit': true,
      ...(!member && { 'records.instancePreferences.edit': true, 'settings.setSecret': true }),
    },
  },
  'settings.secretPresence.query': [],
  'credentials.list.query': [],
  'credentials.serverAiStatus.query': undefined,
  'auth.profile.query': { email: member ? 'member@example.com' : 'admin@example.com' },
  'auth.status.query': {
    configured: true,
    loginRequired: true,
    hasPassword: true,
    canManageInstance: !member,
  },
  'auth.mobileSessions.query': [],
  'setup.info.query': setupInfo,
  'setup.provenance.query': {},
  'setup.options.query': [
    { id: 'own-domain', label: 'Own domain', description: 'A stable address for this workspace.' },
  ],
  'setup.commandFor.query': {},
  'setup.channel.query': { channel: 'stable', envForced: false },
  'operations.history.query': [],
  'updates.checkSpace.query': { machines: [] },
  'telemetry.state.query': {
    usage: 'off',
    crash: 'off',
    endpoint: 'https://telemetry.example.com',
    installId: '49967f2f-f791-481f-910b-709bfa0a07e7',
  },
  'telemetry.preview.query': { version: '0.3.1', os: 'linux', machines: 0 },
}
const calls: { key: string; input?: unknown }[] = []
// Reproduce the deployed Connect's 443-only refusal in the real address flow.
if (params.has('unsupported-port')) {
  answers['auth.status.query'] = { hasOwnCredential: true }
  answers['setup.options.query'] = [
    { id: 'manual', label: 'Your own reverse proxy', note: 'A stable HTTPS address.' },
  ]
  answers['connect.check.query'] = {
    ok: false,
    error: 'INVALID_URL',
    detail: 'must be on port 443',
  }
}
Object.assign(window, { settingsHarness: { calls, pool } })
function endpoint(path: string[] = []): unknown {
  return new Proxy(() => {}, {
    get(_, key) {
      // React's development render logger stringifies callable RPC stubs.
      if (key === Symbol.toPrimitive || key === 'toString') return () => `harness:${path.join('.')}`
      return key === 'then' ? undefined : endpoint([...path, String(key)])
    },
    apply(_, __, args) {
      const key = path.join('.')
      if (key === 'credentials.add.mutate' || key === 'credentials.renew.mutate')
        return Promise.resolve({})
      if (key === 'machineQueries.ask.query') {
        calls.push({ key, input: args[0] })
        return Promise.resolve(
          args[0].machineId === 'laptop'
            ? { ok: false, reason: 'machine-offline', message: 'The machine is offline.' }
            : args[0].kind === 'desktop.sign-in-summary'
              ? // The Browser row (POD-7732, POD-8075): the viewer's sign-ins on a machine.
                { ok: true, answer: { state: 'ready', signedInSites: 4 } }
              : { ok: true, answer: { changed: false } },
        )
      }
      calls.push({ key, input: args[0] })
      if (params.get('write') === 'error' && path.at(-1) === 'mutate')
        return Promise.reject(new Error('This change could not be saved. Try again.'))
      if (key === 'auth.setDisplayName.mutate')
        Object.assign(answers['auth.profile.query'] as object, args[0])
      if (key === 'setup.complete.mutate' && params.has('unsupported-port')) {
        Object.assign(setupInfo, { publicUrl: args[0].publicUrl })
        return Promise.resolve({ mode: 'server' })
      }
      if (key === 'auth.setEmail.mutate')
        Object.assign(answers['auth.profile.query'] as object, { email: args[0].email })
      if (key === 'setup.setChannel.mutate')
        answers['setup.channel.query'] = {
          ...(answers['setup.channel.query'] as object),
          ...args[0],
        }
      if (key === 'credentials.useOnMyMachines.mutate') {
        const input = args[0]
        for (const view of answers[
          'credentials.list.query'
        ] as import('@podium/model').CredentialView[]) {
          if (
            view.nativeLogin?.harness === input.harness &&
            view.identity.fingerprint === input.fingerprint
          )
            view.nativeLogin.useOnMyMachines = input.enabled
        }
        return Promise.resolve({ ok: true, enabled: input.enabled })
      }
      if (key === 'setup.setChannel.mutate') return Promise.resolve(answers['setup.channel.query'])
      return Promise.resolve(answers[key] === undefined ? {} : answers[key])
    },
  })
}
export const trpc = endpoint() as never
const setSettingsTab = (page: string | null) => {
  runInAction(() => selected.set('page', page))
  history.pushState(
    null,
    '',
    page ? `/settings/${page}${location.search}` : `/settings${location.search}`,
  )
}
const noop = () => {}
function updatePreferences(
  kind: 'userPreferences' | 'instancePreferences',
  id: string,
  patch: object,
) {
  if (params.get('write') === 'error') throw new Error('This change could not be saved. Try again.')
  calls.push({ key: kind, input: patch })
  const next = { ...(pool.row(kind, id) as object) } as Record<string, unknown>
  for (const [path, value] of Object.entries(patch)) {
    const keys = path.split('.')
    let target = next
    for (const key of keys.slice(0, -1)) {
      target[key] = { ...(target[key] as object) }
      target = target[key] as Record<string, unknown>
    }
    target[keys.at(-1)!] = value
  }
  pool.apply({ type: 'update', rows: [{ kind, id, value: next as never }] })
}
const client = {
  trpc,
  uiState: deviceState,
  owner: {},
  setSettingsTab,
  setPreferences: async (patch: object) => updatePreferences('userPreferences', 'demo', patch),
  setInstancePreferences: async (patch: object) =>
    updatePreferences('instancePreferences', INSTANCE_PREFERENCES_ROW_ID, patch),
  setView: noop,
  navigateToSession: noop,
}
export const useSettingsClient = () => client as never
export const useSettingsTrpc = () => trpc
export const useFeature = () => false
export const useFeaturesState = () => ({
  channel: params.has('stable') ? 'stable' : 'edge',
  devMode: false,
  flags: FEATURES.map((flag) => ({
    ...flag,
    listed: flag.visibility === 'stable' || (!params.has('stable') && flag.visibility === 'edge'),
    enabled: false,
    locked: false,
  })),
})
export const useDeviceState = () => deviceState
export const useRequestClient = () => trpc
export const useUi = () => ({ setSettingsTab, setView: noop })
export const useClientRuntime = () => ({})
// A machine's detail also draws its agent setup (POD-6858), which saves preferences.
export const useCommands = () => ({
  machines: { rename: noop, setUpdateChannel: noop },
  preferences: { setPreferences: client.setPreferences },
})
export const useModelCatalog = () => ({})
export const useModelCatalogState = () => ({ catalog: {}, status: 'unavailable' })
export const useHarnessDescriptors = () => ({ served: undefined, status: 'unavailable' })
const updates = {
  fleet: {
    appVersion: '0.3.1',
    machines: [],
    allMachines: [],
    targetVersion: null,
    channelChecks: [],
  },
  active: [],
  proposal: null,
  fleetError: null,
  watch: () => noop,
  refresh: async () => {},
  waitFor: async () => {},
}
export const updateStatus = () => updates
const members: MemberView[] = [
  {
    id: 'demo',
    displayName: 'Alex Morgan',
    email: 'admin@example.com',
    role: 'admin',
    status: 'active',
  },
  {
    id: 'member',
    displayName: 'Sam Lee',
    email: 'member@example.com',
    role: 'member',
    status: 'active',
  },
]
if (params.has('member-statuses'))
  members.push(
    {
      id: 'invited',
      displayName: 'Taylor Reed',
      email: 'invited@example.com',
      role: 'member',
      status: 'invited',
    },
    {
      id: 'disabled',
      displayName: 'Jordan Blake',
      email: 'disabled@example.com',
      role: 'member',
      status: 'disabled',
      disabledAt: '2026-11-01T00:00:00Z',
    },
    {
      id: 'removed',
      displayName: 'Casey Lane',
      email: 'removed@example.com',
      role: 'member',
      status: 'removed',
      disabledAt: '2026-11-01T00:00:00Z',
    },
  )
const populated = params.has('populated')
/** An admin the same-machine rule serves, who never set a password (POD-7838). */
const passwordless = params.has('nopassword')
const signIns = populated
  ? [
      {
        id: 'session-browser',
        memberId: 'demo',
        memberName: 'Alex Morgan',
        kind: 'browser',
        deviceName: 'Work browser',
        platform: 'linux',
        createdAt: '2026-11-11T08:00:00Z',
        lastSeenAt: '2026-11-11T10:30:00Z',
        expiresAt: '2099-01-01T00:00:00Z',
      },
      {
        id: 'session-phone',
        memberId: 'member',
        memberName: 'Sam Lee',
        kind: 'phone',
        deviceName: 'Sam’s phone',
        platform: 'ios',
        createdAt: '2026-11-10T08:00:00Z',
        lastSeenAt: '2026-11-11T10:15:00Z',
        expiresAt: '2099-01-01T00:00:00Z',
      },
      {
        id: 'session-unnamed',
        memberId: 'demo',
        memberName: 'Alex Morgan',
        kind: 'browser',
        deviceName: null,
        platform: null,
        createdAt: '2026-09-16T17:56:23Z',
        lastSeenAt: null,
        expiresAt: '2026-11-30T09:37:12Z',
      },
    ]
  : []
if (populated) {
  Object.assign(answers['auth.profile.query'] as object, members[member ? 1 : 0])
  Object.assign(answers['auth.status.query'] as object, { hasOwnCredential: true })
  answers['credentials.list.query'] = [
    {
      id: 'cred_demo-claude',
      ownerUserId: member ? 'member' : 'demo',
      label: 'Claude on Studio',
      type: 'anthropic.claude-login',
      identity: { email: 'alex@example.test', fingerprint: 'demo-claude' },
      status: 'ok',
      homes: [{ machineId: 'studio', homeId: 'default', state: 'in' }],
      allowedMachines: [],
      sessionCount: 0,
      access: 'owner',
      sharedWith: [],
      nativeLogin: {
        harness: 'claude-code',
        required: false,
        useOnMyMachines: true,
        machines: [{ id: 'studio', name: 'Studio', state: 'in' }],
        keptOn: [{ id: 'builder', name: 'Build machine' }],
      },
    },
    {
      id: 'cred_demo-codex',
      ownerUserId: member ? 'member' : 'demo',
      label: 'Codex on Build machine',
      type: 'openai.chatgpt-login',
      identity: { email: 'sam@example.test', fingerprint: 'demo-codex' },
      status: 'ok',
      homes: [{ machineId: 'builder', homeId: 'default', state: 'out' }],
      allowedMachines: [],
      sessionCount: 0,
      access: 'owner',
      sharedWith: [],
      nativeLogin: {
        harness: 'codex',
        required: true,
        useOnMyMachines: false,
        machines: [
          { id: 'builder', name: 'Build machine', state: 'out' },
          { id: 'studio', name: 'Studio', state: 'in' },
        ],
        keptOn: [],
      },
    },
  ]
  answers['updates.checkSpace.query'] = {
    machines: [
      {
        machineId: 'builder',
        name: 'Build machine',
        targetVersion: '0.3.2',
        status: 'enough',
        checkedAt: Date.now(),
        volumes: [],
      },
    ],
  }
  const machines = [
    {
      id: 'studio',
      name: 'Studio',
      custodian: member ? 'member' : 'demo',
      owned: true,
      transferable: true,
      hostsServer: !hosted,
      use: 'granted',
      online: true,
      appVersion: '0.3.1',
    },
    {
      id: 'builder',
      name: 'Build machine',
      custodian: 'demo',
      owned: !member,
      transferable: !member,
      use: 'granted',
      online: true,
      appVersion: '0.3.1',
    },
    {
      id: 'laptop',
      name: 'Travel laptop',
      custodian: member ? 'member' : 'demo',
      owned: true,
      transferable: true,
      use: 'granted',
      online: false,
      appVersion: '0.3.0',
    },
  ]
  catalog.machines.push(...machines.map((m) => m.id))
  repositories.push({
    path: '/workspace/podium',
    repoId: 'repo-podium',
    name: 'Podium',
    prefix: 'POD',
    defaultParentBranch: 'main',
    checkouts: [{ machineId: 'studio', path: '/workspace/podium', branch: 'main', worktrees: [] }],
  })
  catalog.repositories.push(...repositories.map((repo) => repo.path))
  pool.apply({
    type: 'update',
    rows: machines.map((machine) => ({
      kind: 'machine',
      id: machine.id,
      value: {
        ...machine,
        hostname: `${machine.id}.example.com`,
        targetVersion: machine.id === 'builder' ? '0.3.2' : machine.appVersion,
        versionState: machine.id === 'builder' ? 'behind' : 'current',
        os: 'linux',
        arch: 'x64',
        loggedOutHarnesses: [],
        grants: [],
        serviceAssignment: { server: !hosted && machine.id === 'studio', agentExecution: true },
        services: {
          server: hosted
            ? { policy: 'disabled', state: 'unavailable' }
            : { policy: 'enabled', state: 'available' },
          agentExecution: { policy: 'enabled', state: 'available' },
        },
        installedAgents: [],
      } as never,
    })),
  })
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'repo',
        id: 'repo-podium',
        value: {
          id: 'repo-podium',
          name: 'Podium',
          prefix: 'POD',
          defaultParentBranch: 'main',
          path: '/workspace/podium',
        } as never,
      },
    ],
  })
  headerEntities(pool).apply([
    {
      kind: 'repository',
      id: 'scan-podium',
      value: {
        kind: 'repository',
        repoId: 'repo-podium',
        machineId: 'studio',
        path: '/workspace/podium',
        name: 'Podium',
        originUrl: 'https://example.com/team/podium.git',
        branch: 'main',
        worktrees: [],
      } as never,
    },
  ])
  headerEntities(pool).order('repository', ['scan-podium'])
  for (const machine of machines) live.online(machine.id, machine.online)
  updates.fleet.machines = machines.map((m) => ({
    ...m,
    version: m.appVersion,
    state: 'current',
    busy: false,
  })) as never
  updates.fleet.allMachines = updates.fleet.machines
}
if (params.get('page') === 'cloud') cloudSettingsFixture(pool, live, answers, params)
window.fetch = (async (input: RequestInfo | URL) => {
  const path = new URL(String(input), location.href).pathname
  if (path === '/auth/members/invite' && params.has('limit-refusal'))
    return Response.json(
      {
        code: 'plan_limit_reached',
        limit: 'members',
        allowed: 3,
        current: 3,
        upgradeUrl: 'https://plans.example/upgrade',
      },
      { status: 403 },
    )
  if (path === '/auth/admin/viewer') {
    if (params.get('viewer') === 'slow') await new Promise((resolve) => setTimeout(resolve, 4000))
    if (params.get('viewer') === 'error')
      return Response.json({ error: 'Unavailable' }, { status: 503 })
    return Response.json({
      capabilities: { addMachine: true, hasMemoryFacts },
      sections: member ? [] : ['people', 'access', 'machines', 'instance', 'audit'],
    })
  }
  if (path === '/auth/client-sessions')
    return Response.json({
      sessions: populated
        ? [
            {
              sessionId: 'demo-browser-session-0001',
              userId: member ? 'member' : 'demo',
              label: 'login',
              deviceId: 'browser-device',
              kind: 'browser',
              deviceName: 'This browser',
              platform: 'linux',
              createdAt: '2026-11-11T08:00:00Z',
              lastSeenAt: '2026-11-11T10:30:00Z',
              expiresAt: '2099-01-01T00:00:00Z',
              current: true,
            },
          ]
        : [],
    })
  if (path === '/auth/status' && hosted)
    return Response.json({
      capabilities: accountCapabilities,
      authed: true,
      needsAuth: true,
      userId: 'demo',
      prompt: 'email-password',
    })
  if (path === '/auth/status')
    return Response.json({
      needsAuth: !passwordless,
      authed: true,
      userId: 'demo',
      memberId: 'demo',
      capabilities: passwordCapabilities,
      prompt: 'email-password',
    })
  if (path === '/auth/admin/sign-ins')
    return Response.json({ signIns, signInsTotal: signIns.length })
  if (path === '/auth/members/support')
    return Response.json({ error: 'Not found' }, { status: 404 })
  if (path === '/auth/members/directory')
    return Response.json({
      members: members.filter((person) => person.status === 'active'),
      currentMemberId: member ? 'member' : 'demo',
    })
  if (path === '/auth/members/list')
    return Response.json({
      members,
      invites: populated
        ? [
            {
              id: 'invite',
              email: 'new-member@example.com',
              role: 'member',
              expiresAt: '2099-01-01T00:00:00Z',
            },
          ]
        : [],
      currentMemberId: 'demo',
      mailAvailable: false,
      hasOwnCredential: !passwordless,
      actions: {
        demo: [],
        member: ['setRole', 'disable', 'remove', 'recovery'],
        invited: ['invite'],
        disabled: ['enable', 'remove'],
        removed: ['invite'],
      },
    })
  if (path === '/auth/admin/access')
    return Response.json({
      admission: {
        mode: 'invitation',
        signInRequired: true,
        openInvites: 0,
        expiredInvites: 0,
        activeMembers: 2,
        disabledMembers: 0,
      },
      signIns,
    })
  if (path === '/auth/admin/audit')
    return Response.json({
      events: populated
        ? [
            {
              id: 2,
              at: '2026-11-11T10:30:00Z',
              command: 'members.setRole',
              result: 'refused',
              actor: { kind: 'member', id: 'demo', name: 'Alex Morgan' },
              target: { kind: 'member', id: 'demo', name: 'Alex Morgan' },
              facts: {},
            },
            {
              id: 1,
              at: '2026-11-11T09:30:00Z',
              command: 'members.invite',
              result: 'applied',
              actor: { kind: 'member', id: 'demo', name: 'Alex Morgan' },
              target: { kind: 'invite', id: 'invite', name: 'New member' },
              facts: { role: 'member' },
            },
          ]
        : [],
      nextBefore: null,
    })
  return Response.json({})
}) as typeof fetch
Object.assign(window, { settingsHarness: { calls, pool, deviceState, navigate: setSettingsTab } })
