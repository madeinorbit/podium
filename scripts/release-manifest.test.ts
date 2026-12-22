import { UpdateTarget } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { DAEMON_MIGRATIONS } from '../apps/daemon/src/db/drizzle-manifest.generated'
import { DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION } from '../packages/protocol/src/version'
import { bundledDaemonMigrations } from './release'
import { buildManifest } from './release-manifest'

const platforms = [
  {
    target: 'linux-x86_64',
    url: 'https://x.test/a.tgz',
    signature: 'sig',
    bytes: new Uint8Array([1, 2, 3]),
  },
]

function headlessDigest(manifest: ReturnType<typeof buildManifest>, target = 'linux-x86_64') {
  const artifact = manifest.artifacts.headless
  return artifact?.delivery === 'feed' ? artifact.platforms[target]?.digest : undefined
}

describe('buildManifest', () => {
  it('advertises the released daemon wire version for the hosted release gate', () => {
    const manifest = buildManifest({ version: '0.4.2', platforms, notes: null, critical: false })
    expect(manifest.daemonWireVersion).toBe(DAEMON_WIRE_VERSION)
  })

  it('states which servers its daemon links to, for the running server to check first', () => {
    const manifest = buildManifest({ version: '0.4.2', platforms, notes: null, critical: false })
    // Through the schema an installed server parses the feed with.
    expect(UpdateTarget.parse(manifest).daemonWire).toEqual({
      min: MIN_DAEMON_WIRE_VERSION,
      max: DAEMON_WIRE_VERSION,
    })
  })

  it('keeps the shape existing consumers already read', () => {
    // `podium update` and the Tauri updater both read this today. Every addition
    // is additive; nothing may be renamed or retyped.
    const m = buildManifest({ version: '0.4.2', platforms, notes: null, critical: false })
    expect(m).toMatchObject({
      version: '0.4.2',
      platforms: { 'linux-x86_64': { url: 'https://x.test/a.tgz', signature: 'sig' } },
    })
    expect(m.platforms['linux-x86_64']).toEqual({
      url: 'https://x.test/a.tgz',
      signature: 'sig',
    })
  })

  it('adds a content digest per platform artifact', () => {
    const m = buildManifest({ version: '0.4.2', platforms, notes: null, critical: false })
    const artifact = m.artifacts.headless
    expect(artifact?.delivery).toBe('feed')
    if (artifact?.delivery !== 'feed') throw new Error('expected feed artifact')
    expect(artifact.platforms['linux-x86_64']?.digest).toMatch(/^sha256-[A-Za-z0-9+/=]+$/)
  })

  it('produces the same digest for the same bytes and a different one otherwise', () => {
    const a = buildManifest({ version: '0.4.2', platforms, notes: null, critical: false })
    const b = buildManifest({ version: '0.4.3', platforms, notes: null, critical: false })
    const c = buildManifest({
      version: '0.4.2',
      platforms: [{ ...platforms[0]!, bytes: new Uint8Array([9]) }],
      notes: null,
      critical: false,
    })
    expect(headlessDigest(a)).toBe(headlessDigest(b))
    expect(headlessDigest(a)).not.toBe(headlessDigest(c))
  })

  it('carries the web digest so the dialog can tell a web-only release apart', () => {
    const m = buildManifest({
      version: '0.4.2',
      platforms,
      notes: null,
      critical: false,
      webDigest: 'sha256-web',
    })
    expect(m.web).toEqual({ digest: 'sha256-web' })
    expect(m.artifacts.web).toEqual({ digest: 'sha256-web' })
  })

  it('carries notes when there are any', () => {
    const m = buildManifest({
      version: '0.4.2',
      platforms,
      notes: { summary: 'Faster reconnects.' },
      critical: false,
    })
    expect(m.notes?.summary).toBe('Faster reconnects.')
  })

  it('omits notes entirely when there are none, rather than emitting an empty object', () => {
    const m = buildManifest({ version: '0.4.2', platforms, notes: null, critical: false })
    expect(m.notes).toBeUndefined()
  })

  it('emits critical as a boolean field, never as a prose prefix', () => {
    const m = buildManifest({ version: '0.4.2', platforms, notes: null, critical: true })
    expect(m.critical).toBe(true)
    expect(JSON.stringify(m)).not.toContain('CRITICAL:')
  })

  it('emits minRequired only when an operator set it', () => {
    const without = buildManifest({
      version: '0.4.2',
      platforms,
      notes: null,
      critical: false,
    })
    expect(without.critical).toBeUndefined()
    expect(without.minRequired).toBeUndefined()

    const with_ = buildManifest({
      version: '0.4.2',
      platforms,
      notes: null,
      critical: false,
      minRequired: { mobile: { ios: '0.3.9' } },
    })
    expect(with_.minRequired?.mobile?.ios).toBe('0.3.9')
  })

  it('never derives minRequired from the version being cut', () => {
    // Raising the floor strands users whose replacement has not shipped yet, and
    // for a store build is irreversible. It is an operator decision, always.
    const m = buildManifest({ version: '0.4.2', platforms, notes: null, critical: false })
    expect(m.minRequired).toBeUndefined()
  })

  it('emits every prepared platform in the target descriptor', () => {
    const m = buildManifest({
      version: '0.4.2',
      platforms: [
        ...platforms,
        {
          target: 'linux-aarch64',
          url: 'https://x.test/a-arm64.tgz',
          signature: 'sig-arm',
          bytes: new Uint8Array([4, 5, 6]),
        },
      ],
      notes: null,
      critical: false,
    })
    const artifact = m.artifacts.headless
    expect(artifact?.delivery).toBe('feed')
    if (artifact?.delivery !== 'feed') throw new Error('expected feed artifact')
    expect(Object.keys(artifact.platforms)).toEqual(['linux-x86_64', 'linux-aarch64'])
    expect(artifact.platforms['linux-aarch64']?.digest).toMatch(/^sha256-[A-Za-z0-9+/=]+$/)
  })

  it('validates as the Phase 1 UpdateTarget while retaining the feed shape', () => {
    const built = buildManifest({ version: '0.4.2', platforms, notes: null, critical: false })
    const parsed = UpdateTarget.parse(built)
    const artifact = parsed.artifacts.headless
    expect(artifact?.delivery).toBe('feed')
    if (artifact?.delivery !== 'feed') throw new Error('expected feed artifact')
    expect(artifact.platforms['linux-x86_64']?.digest).toBe(headlessDigest(built))
    expect(parsed.critical).toBe(false)
  })
})

describe('the schema a release can open', () => {
  const schemaMigrations = ['20260715135845_baseline', '20260816092917_operations-table']

  it('declares the migrations this release defines (POD-2213)', () => {
    // Without this, a machine whose database has moved past the release cannot
    // tell — and a daemon that swapped anyway would leave a server that refuses
    // to open its own database, with no way back through Podium.
    const m = buildManifest({
      version: '0.4.2',
      platforms,
      notes: null,
      critical: false,
      schemaMigrations,
    })
    expect(m.schema).toEqual({ migrations: schemaMigrations })
    expect(UpdateTarget.parse(m).schema?.migrations).toEqual(schemaMigrations)
  })

  it("declares the daemon database's chain beside it (POD-7690)", () => {
    const daemonMigrations = bundledDaemonMigrations()
    expect(daemonMigrations).toEqual(DAEMON_MIGRATIONS.map((m) => m.name))
    const m = buildManifest({
      version: '0.4.2',
      platforms,
      notes: null,
      critical: false,
      schemaMigrations,
      daemonMigrations,
    })
    expect(m.schema).toEqual({ migrations: schemaMigrations, daemonMigrations })
    expect(UpdateTarget.parse(m).schema?.daemonMigrations).toEqual(daemonMigrations)
  })

  it('still parses a release published before the daemon chain was declared', () => {
    const m = buildManifest({
      version: '0.4.2',
      platforms,
      notes: null,
      critical: false,
      schemaMigrations,
    })
    expect('daemonMigrations' in (m.schema ?? {})).toBe(false)
    const parsed = UpdateTarget.parse(m)
    expect(parsed.schema?.migrations).toEqual(schemaMigrations)
    expect(parsed.schema?.daemonMigrations).toBeUndefined()
  })

  it('omits the declaration entirely when the release did not compute one', () => {
    const m = buildManifest({ version: '0.4.2', platforms, notes: null, critical: false })
    expect(m.schema).toBeUndefined()
    expect('schema' in m).toBe(false)
  })
})
