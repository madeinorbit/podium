/**
 * THE PORT TABLE NAMES EVERY OPEN PORT (POD-8187; design POD-8105, section 3.1).
 *
 * Every forwarder `openApiPorts` builds is a row of `API_PORTS` and every row is a forwarder,
 * so that an owner who resolves a port removes both and POD-8190 can assert the table empty.
 * An unbound port throws `machine_role_required` with its name; a bound one calls the live
 * implementation with its `this`.
 */
import { asWorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { API_PORTS, openApiPorts, openPorts, releaseApiPorts } from './api-ports'
import { MachineRoleRequired } from './machine-role-required'

const WS = asWorkspaceId('ws_ports')

describe('API_PORTS', () => {
  it('has one row per port of every group, and no other row', () => {
    const groups = openApiPorts(WS)
    const ports = Object.entries(groups).flatMap(
      ([group, open]: [string, { names: readonly string[] }]) =>
        open.names.map((name: string) => `${group}.${name}`),
    )
    const rows = API_PORTS.map((row) => `${row.service}.${row.port}`)
    expect(new Set(rows).size).toBe(rows.length)
    expect([...rows].sort()).toEqual([...ports].sort())
  })

  it('names the service of each group as its key', () => {
    for (const [group, open] of Object.entries(openApiPorts(WS))) expect(open.service).toBe(group)
  })
})

describe('openPorts', () => {
  interface Probe {
    answer(n: number): number
  }

  it('throws machine_role_required naming the port while nothing is bound', () => {
    const open = openPorts<Probe>('probe', WS, { answer: true })
    expect(() => open.call.answer(1)).toThrow(MachineRoleRequired)
    expect(() => open.call.answer(1)).toThrow(/probe\.answer/)
    try {
      open.call.answer(1)
    } catch (error) {
      expect((error as MachineRoleRequired).port).toBe('probe.answer')
    }
  })

  it('calls the bound object with its own this, and is open again after release', () => {
    class Live implements Probe {
      private readonly base = 40
      answer(n: number): number {
        return this.base + n
      }
    }
    const open = openPorts<Probe>('probe', WS, { answer: true })
    open.bind(new Live())
    expect(open.call.answer(2)).toBe(42)
    open.release()
    expect(() => open.call.answer(2)).toThrow(MachineRoleRequired)
  })

  it('releases every group at once', () => {
    const groups = openApiPorts(WS)
    groups.updateTarget.bind({ refreshTarget: async () => 'ok' })
    releaseApiPorts(groups)
    expect(() => groups.updateTarget.call.refreshTarget('stable')).toThrow(
      /updateTarget\.refreshTarget/,
    )
  })
})
