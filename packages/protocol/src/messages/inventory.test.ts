import { BUILTIN_HARNESS_KINDS, Inventory } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { MACHINE_REPORT_KINDS } from '../daemon'

describe('inventory messages (#222)', () => {
  const inventory: Inventory = {
    os: 'linux',
    arch: 'x64',
    agents: [
      {
        kind: 'claude-code',
        installed: true,
        version: '2.1.0',
        path: '/usr/local/bin/claude',
        login: { state: 'in', account: 'person@example.com' },
      },
      { kind: 'codex', installed: false, login: { state: 'out' } },
      { kind: 'grok', installed: false, login: { state: 'out' } },
      {
        kind: 'opencode',
        installed: true,
        version: '0.9.1',
        path: 'opencode',
        login: { state: 'unknown' },
      },
      {
        kind: 'cursor',
        installed: null,
        probeError: { reason: 'timed-out', timeoutMs: 60_000 },
        login: { state: 'unknown' },
      },
    ],
    // gh presence for #214's credential-propagation form.
    tools: [{ name: 'gh', installed: true, version: 'gh version 2.40.0', path: '/usr/bin/gh' }],
  }

  // The inventory travels as the `machineInventory` report (POD-8005): its body is the
  // inventory itself, checked by the kind's shape on the server.
  const body = MACHINE_REPORT_KINDS.machineInventory.body
  const viaWire = (value: Inventory) =>
    body.parse(JSON.parse(JSON.stringify({ seq: 1, kind: 'machineInventory', body: value })).body)

  it('round-trips an inventory through the machineInventory report', () => {
    expect(viaWire(inventory)).toEqual(inventory)
  })

  it.each(['C:\\Users\\u', '/Users/u'])('preserves a reported machine home: %s', (homePath) => {
    expect(viaWire({ ...inventory, homePath })).toEqual({ ...inventory, homePath })
  })

  it('round-trips an inventory with podiumVersion set (post-#221)', () => {
    expect(viaWire({ ...inventory, podiumVersion: '1.2.3' })).toEqual({
      ...inventory,
      podiumVersion: '1.2.3',
    })
  })

  it('rejects an inventory with an unknown os/arch', () => {
    for (const patch of [{ os: 'unknown-os' }, { arch: 'unknown-arch' }]) {
      expect(body.safeParse({ ...inventory, ...patch }).success).toBe(false)
    }
  })

  it('round-trips a Windows inventory', () => {
    expect(viaWire({ ...inventory, os: 'win32' })).toEqual({ ...inventory, os: 'win32' })
  })

  it('defaults tools to [] for a blob persisted before the field existed (#214 back-compat)', () => {
    const { tools: _omit, ...legacy } = inventory
    expect('tools' in legacy).toBe(false)
    expect(Inventory.parse(legacy).tools).toEqual([])
  })
})

it('bounds a model report with every harness, 100 models each and five sign-in homes', () => {
  const byAgent = Object.fromEntries(
    BUILTIN_HARNESS_KINDS.map((kind) => [
      kind,
      Array.from({ length: 100 }, (_, i) => ({
        value: `${kind}/model-${i}`,
        label: `${kind} Model ${i}`,
        efforts: ['low', 'medium', 'high', 'max'],
      })),
    ]),
  )
  const report = {
    byAgent,
    byHome: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`home-${i}`, byAgent])),
    probedAt: 1,
  }
  const kind = MACHINE_REPORT_KINDS.machineModels
  const bytes = new TextEncoder().encode(JSON.stringify(kind.body.parse(report))).byteLength
  console.info(`all-harness machineModels fixture: ${bytes} bytes; bound ${kind.maxBytes}`)
  expect(bytes).toBeLessThan(kind.maxBytes)
})
