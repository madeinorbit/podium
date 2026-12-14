import { OFFLINE_FEATURE_FACTS, resolveFeatureStates } from '@podium/protocol'
import { DEFAULT_SETTINGS, normalizeSettings, type PodiumSettings } from '@podium/runtime'
import { PodiumConfig } from '@podium/runtime/config'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getFeatureStates,
  isFeatureEnabled,
  isFeatureEnabledFromFacts,
  serverFeatureFacts,
} from './features'

function settings(experimental: Record<string, boolean> = {}): PodiumSettings {
  return { ...DEFAULT_SETTINGS, experimental }
}

// The edge flag exercises server settings and config resolution. The exhaustive
// visibility matrix lives in packages/protocol/src/features.test.ts.
const EDGE = 'workflows'

describe('getFeatureStates', () => {
  it('uses current preferences with server facts captured before a write', () => {
    const facts = serverFeatureFacts({}, { PODIUM_APP_VERSION: 'dev' })
    expect(isFeatureEnabledFromFacts(EDGE, settings({ [EDGE]: false }), facts)).toBe(false)
    expect(isFeatureEnabledFromFacts(EDGE, settings({ [EDGE]: true }), facts)).toBe(true)
    expect(isFeatureEnabledFromFacts(EDGE, settings(), facts, true)).toBe(true)

    const forced = serverFeatureFacts(
      { features: { [EDGE]: false } },
      { PODIUM_APP_VERSION: 'dev' },
    )
    expect(isFeatureEnabledFromFacts(EDGE, settings({ [EDGE]: true }), forced, true)).toBe(false)
  })

  it('loads stored settings with the removed specs flag and ignores it', () => {
    const stored = JSON.parse('{"experimental":{"specs":true,"automations":true}}')
    const loaded = normalizeSettings(stored)
    expect(loaded.experimental).toEqual({ specs: true, automations: true })

    const result = getFeatureStates(loaded, {}, { PODIUM_APP_VERSION: 'dev' })
    expect(result.flags.some((flag) => flag.id === 'specs')).toBe(false)
    expect(result.flags.find((flag) => flag.id === 'automations')).toMatchObject({
      enabled: true,
      source: 'user',
    })
  })

  it('dev mode lists an edge flag with its definition copy; default off', () => {
    const result = getFeatureStates(settings(), {}, { PODIUM_APP_VERSION: 'dev' })
    expect(result.devMode).toBe(true)
    expect(result.channel).toBe('stable')
    const edge = result.flags.find((f) => f.id === EDGE)
    expect(edge).toMatchObject({
      listed: true,
      enabled: false,
      source: 'default',
      locked: false,
      visibility: 'edge',
    })
    expect(edge?.name.length ?? 0).toBeGreaterThan(0)
    expect(edge?.description.length ?? 0).toBeGreaterThan(0)
  })

  it('production stable does not list edge flags', () => {
    const result = getFeatureStates(
      settings({ [EDGE]: true }),
      {},
      {
        PODIUM_APP_VERSION: '1.2.3',
      },
    )
    expect(result.devMode).toBe(false)
    const edge = result.flags.find((f) => f.id === EDGE)
    expect(edge).toMatchObject({
      listed: false,
      enabled: false,
      source: 'default',
      locked: false,
    })
  })

  it('honors user toggle when listed (dev)', () => {
    const result = getFeatureStates(
      settings({ [EDGE]: true }),
      {},
      {
        PODIUM_APP_VERSION: 'dev',
      },
    )
    expect(result.flags.find((f) => f.id === EDGE)).toMatchObject({
      listed: true,
      enabled: true,
      source: 'user',
      locked: false,
    })
  })

  it('config override force-enables and locks', () => {
    const config: PodiumConfig = { features: { [EDGE]: true } }
    const result = getFeatureStates(settings({ [EDGE]: false }), config, {
      PODIUM_APP_VERSION: '1.0.0',
    })
    expect(result.flags.find((f) => f.id === EDGE)).toMatchObject({
      listed: false,
      enabled: true,
      source: 'config',
      locked: true,
    })
  })

  it('config force-disables even when user is on and listed', () => {
    const config: PodiumConfig = { features: { [EDGE]: false } }
    const result = getFeatureStates(settings({ [EDGE]: true }), config, {
      PODIUM_APP_VERSION: 'dev',
    })
    expect(result.flags.find((f) => f.id === EDGE)).toMatchObject({
      listed: true,
      enabled: false,
      source: 'config',
      locked: true,
    })
  })

  it('channel comes from resolveUpdateChannel (env > config)', () => {
    expect(
      getFeatureStates(settings(), { updateChannel: 'edge' }, { PODIUM_APP_VERSION: '1.0.0' })
        .channel,
    ).toBe('edge')
    expect(
      getFeatureStates(
        settings(),
        { updateChannel: 'edge' },
        { PODIUM_APP_VERSION: '1.0.0', PODIUM_UPDATE_CHANNEL: 'stable' },
      ).channel,
    ).toBe('stable')
  })
})

describe('runtime-drivers feature', () => {
  const stableRelease = { PODIUM_APP_VERSION: '1.0.0' }
  const stableConfig: PodiumConfig = { updateChannel: 'stable' }

  it('is listed off by default on stable and honors its persisted toggle', () => {
    expect(
      getFeatureStates(settings(), stableConfig, stableRelease).flags.find(
        (flag) => flag.id === 'runtime-drivers',
      ),
    ).toMatchObject({
      visibility: 'stable',
      listed: true,
      enabled: false,
      source: 'default',
      locked: false,
    })
    expect(
      isFeatureEnabled(
        'runtime-drivers',
        settings({ 'runtime-drivers': true }),
        stableConfig,
        stableRelease,
      ),
    ).toBe(true)
  })
})

describe('retired reader pilot', () => {
  it.each([
    ['packaged dev with development on', '0.1.1-dev.233+721dd69', 'dev', true],
    ['packaged dev on edge with development on', '0.1.1-dev.233+721dd69', 'edge', true],
    ['packaged dev with development off', '0.1.1-dev.233+721dd69', 'dev', false],
    ['packaged dev with development unset', '0.1.1-dev.233+721dd69', 'dev', undefined],
    ['stable release with development on', '0.1.1', 'stable', true],
    ['stable release on dev channel', '0.1.1', 'dev', true],
    ['edge release with development on', '0.1.1-edge.4', 'edge', true],
  ] as const)('omits the reader pilot on %s', (_name, version, updateChannel, development) => {
    const result = getFeatureStates(
      settings(development === undefined ? {} : { 'podium-development': development }),
      { updateChannel },
      { PODIUM_APP_VERSION: version },
    )
    expect(result.devMode).toBe(false)
    expect(result.flags.find((flag) => flag.id === 'mobx-sidebar')).toBeUndefined()
  })

  it.each([
    true,
    false,
  ])('keeps the development override without the reader pilot: %s', (development) => {
    const result = getFeatureStates(
      settings({ 'podium-development': !development }),
      { updateChannel: 'dev', features: { 'podium-development': development } },
      { PODIUM_APP_VERSION: '0.1.1-dev.233+721dd69' },
    )
    expect(result.flags.find((flag) => flag.id === 'podium-development')?.enabled).toBe(development)
    expect(result.flags.find((flag) => flag.id === 'mobx-sidebar')).toBeUndefined()
  })

  it('retains source dev listing without the reader pilot', () => {
    const result = getFeatureStates(settings(), {}, { PODIUM_APP_VERSION: 'dev' })
    expect(result.flags.find((flag) => flag.id === 'mobx-sidebar')).toBeUndefined()
    expect(result.flags.every((flag) => flag.listed)).toBe(true)
  })
})

describe('serverFeatureFacts (welcome, POD-5798, POD-6677)', () => {
  it('names the build and the config overrides, never an instance toggle', () => {
    const facts = serverFeatureFacts({ features: { 'git-panel': true } } as PodiumConfig, {
      PODIUM_APP_VERSION: '1.2.3',
    })
    expect(facts.devMode).toBe(false)
    expect(facts.developmentBuild).toBe(false)
    // No layer above the instance preference sets the channel.
    expect(facts.channel).toBeUndefined()
    expect(facts.flags.find((flag) => flag.id === 'git-panel')?.config).toBe(true)
    expect(facts.flags.find((flag) => flag.id === 'workflows')).not.toHaveProperty('config')
    expect(serverFeatureFacts({}, { PODIUM_APP_VERSION: 'dev' }).devMode).toBe(true)
    // config.json's channel is above the instance preference: it is a fact.
    expect(
      serverFeatureFacts({ updateChannel: 'edge' }, { PODIUM_APP_VERSION: '1.2.3' }).channel,
    ).toBe('edge')
  })

  it('an app resolving the facts with the instance toggles agrees with the server, flag for flag', () => {
    const cases: Array<[PodiumConfig, Record<string, string>, PodiumSettings]> = [
      [
        {},
        { PODIUM_APP_VERSION: '1.2.3' },
        settings({ 'git-panel': true, 'runtime-drivers': true }),
      ],
      [{}, { PODIUM_APP_VERSION: 'dev' }, settings({ [EDGE]: true })],
      [
        { features: { 'runtime-drivers': false } } as PodiumConfig,
        { PODIUM_APP_VERSION: '1.2.3' },
        settings({ 'runtime-drivers': true }),
      ],
      [
        { updateChannel: 'dev' },
        { PODIUM_APP_VERSION: '0.1.1-dev.233+721dd69' },
        settings({ 'podium-development': true }),
      ],
      [
        {},
        { PODIUM_APP_VERSION: '1.2.3' },
        {
          ...settings({ 'git-panel': true }),
          deployment: { ...DEFAULT_SETTINGS.deployment, updateChannel: 'edge' },
        },
      ],
    ]
    for (const [config, env, stored] of cases) {
      const app = resolveFeatureStates(serverFeatureFacts(config, env), {
        experimental: stored.experimental,
        updateChannel: stored.deployment.updateChannel,
      })
      expect(app).toEqual(getFeatureStates(stored, config, env))
    }
  })

  it('before the first welcome an app follows the saved toggles', () => {
    const offline = resolveFeatureStates(OFFLINE_FEATURE_FACTS, {
      experimental: { 'git-panel': true },
    })
    expect(offline.flags.find((flag) => flag.id === 'git-panel')?.enabled).toBe(true)
    expect(offline.flags.find((flag) => flag.id === 'workflows')?.enabled).toBe(false)
  })
})

describe('isFeatureEnabled', () => {
  it('returns false by default', () => {
    expect(isFeatureEnabled(EDGE, settings(), {}, { PODIUM_APP_VERSION: 'dev' })).toBe(false)
  })

  it('returns true when user enabled in dev', () => {
    expect(
      isFeatureEnabled(EDGE, settings({ [EDGE]: true }), {}, { PODIUM_APP_VERSION: 'dev' }),
    ).toBe(true)
  })

  it('returns true when config forces on (even unlisted)', () => {
    expect(
      isFeatureEnabled(
        EDGE,
        settings(),
        { features: { [EDGE]: true } },
        { PODIUM_APP_VERSION: '1.0.0' },
      ),
    ).toBe(true)
  })
})

describe('retired draft-sync feature (POD-7417)', () => {
  it('ignores saved user and config overrides for the removed flag', () => {
    const state = getFeatureStates(
      settings({ 'draft-sync': true }),
      { updateChannel: 'edge', features: { 'draft-sync': true } },
      { PODIUM_APP_VERSION: 'dev' },
    )
    expect(state.flags.some((flag) => flag.id === 'draft-sync')).toBe(false)
  })
})

describe('retired Queues feature', () => {
  it('ignores saved user and config overrides for the removed flag', () => {
    const state = getFeatureStates(
      settings({ 'merge-queue': true }),
      { updateChannel: 'edge', features: { 'merge-queue': true } },
      { PODIUM_APP_VERSION: 'dev' },
    )
    expect(state.flags.some((flag) => flag.id === 'merge-queue')).toBe(false)
  })
})

describe('retired catch-up switches (POD-7987)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('a config.json that still names them, as the live server does, is accepted and ignored without a warning', () => {
    const warn = vi.spyOn(console, 'warn')
    const error = vi.spyOn(console, 'error')
    const retired = ['sync-delta-gap-cutoff', 'sync-delta-collapse']
    const config = PodiumConfig.parse(
      JSON.parse('{"features":{"sync-delta-gap-cutoff":true,"sync-delta-collapse":true}}'),
    )
    expect(config.features).toEqual({ 'sync-delta-gap-cutoff': true, 'sync-delta-collapse': true })
    const env = { PODIUM_APP_VERSION: 'dev' }
    const saved = settings({ 'sync-delta-gap-cutoff': true, 'sync-delta-collapse': true })
    // Resolved as often as connects and requests would: no line, no throw.
    for (let i = 0; i < 100; i += 1) {
      const state = getFeatureStates(saved, config, env)
      expect(state.flags.filter((flag) => retired.includes(flag.id))).toEqual([])
      const facts = serverFeatureFacts(config, env)
      expect(facts.flags.filter((flag) => retired.includes(flag.id))).toEqual([])
    }
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })
})
