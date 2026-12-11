/**
 * THE SERVER MOVE'S OWN TRANSPORT (POD-8122): one frame per leg, an answer matched by id and
 * by the machine it was sent to, `unknown` when no answer comes, `not-sent` when nothing went
 * out, and nothing outside `modules/server-transfer/` may import it.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { asMachineId, type MachineId } from '@podium/model'
import type { ServerEndpointResultMessage, ServerTransferResultMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RefusedSendError } from '../machines/refused-send'
import { type ServerMoveRequest, serverMoveTransport } from './transport'

const TARGET = asMachineId('target-1')
const OTHER = asMachineId('other-1')
const TRANSFER = '00000000-0000-4000-8000-000000000001'

function harness(linked = new Set<MachineId>([TARGET, OTHER])) {
  const sent: { machineId: MachineId; frame: ControlMessage }[] = []
  let refuse: Error | undefined
  const transport = serverMoveTransport({
    send: (machineId, frame) => {
      if (refuse) return Promise.reject(refuse)
      sent.push({ machineId, frame })
    },
    linked: (machineId) => linked.has(machineId),
  })
  const inspect = (machineId: MachineId = TARGET, timeoutMs = 10_000) =>
    transport.request<ServerTransferResultMessage>(
      machineId,
      'serverTransferResult',
      timeoutMs,
      (requestId): ServerMoveRequest => ({
        type: 'serverTransferInspectRequest',
        requestId,
        transferId: TRANSFER,
      }),
    )
  const commit = (machineId: MachineId = OTHER) =>
    transport.request<ServerEndpointResultMessage>(
      machineId,
      'serverEndpointResult',
      20_000,
      (requestId): ServerMoveRequest => ({
        type: 'serverEndpointCommitRequest',
        requestId,
        transferId: TRANSFER,
        publicUrl: 'https://new.example.test',
        targetMachineId: TARGET,
      }),
    )
  const idOf = (index: number) => (sent[index]?.frame as { requestId: string }).requestId
  const transferReply = (requestId: string): ServerTransferResultMessage => ({
    type: 'serverTransferResult',
    requestId,
    transferId: TRANSFER,
    operation: 'status',
    ok: true,
    state: 'idle',
  })
  const endpointReply = (requestId: string): ServerEndpointResultMessage => ({
    type: 'serverEndpointResult',
    requestId,
    transferId: TRANSFER,
    operation: 'commit',
    ok: true,
  })
  return {
    transport,
    sent,
    inspect,
    commit,
    idOf,
    transferReply,
    endpointReply,
    refuseWith: (error: Error) => {
      refuse = error
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the server move transport', () => {
  it('sends one frame and settles it with the answer of the machine it went to', async () => {
    const h = harness()
    const answer = h.inspect()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]?.machineId).toBe(TARGET)
    // Another machine's answer under the same id, and the other frame kind: neither settles it.
    h.transport.onResult(OTHER, h.transferReply(h.idOf(0)))
    h.transport.onResult(TARGET, { ...h.endpointReply(h.idOf(0)) })
    h.transport.onResult(TARGET, h.transferReply(h.idOf(0)))
    await expect(answer).resolves.toEqual({
      kind: 'answered',
      reply: { transferId: TRANSFER, operation: 'status', ok: true, state: 'idle' },
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('answers `unknown` after the time limit, sends nothing again, and drops the late answer', async () => {
    const h = harness()
    const answer = h.commit()
    await vi.advanceTimersByTimeAsync(19_999)
    expect(h.sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(answer).resolves.toEqual({ kind: 'unknown', detail: 'no answer within 20000 ms' })
    // The late answer changes nothing and nothing is sent again.
    h.transport.onResult(OTHER, h.endpointReply(h.idOf(0)))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.sent).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("answers `unknown` at once when the machine's link closes, and only that machine's legs", async () => {
    const h = harness()
    const onOther = h.commit(OTHER)
    const onTarget = h.inspect(TARGET)
    h.transport.linkClosed(OTHER)
    await expect(onOther).resolves.toMatchObject({ kind: 'unknown' })
    h.transport.onResult(TARGET, h.transferReply(h.idOf(1)))
    await expect(onTarget).resolves.toMatchObject({ kind: 'answered' })
    expect(h.sent).toHaveLength(2)
  })

  it('answers `not-sent` at once, sending nothing, when the machine has no link here', async () => {
    const h = harness(new Set([TARGET]))
    await expect(h.commit(OTHER)).resolves.toMatchObject({ kind: 'not-sent' })
    expect(h.sent).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('answers `not-sent` with the refusal when the send refuses the frame', async () => {
    const h = harness()
    const refusal = new RefusedSendError('refusing to send the server promotion')
    h.refuseWith(refusal)
    await expect(h.inspect()).resolves.toEqual({
      kind: 'not-sent',
      detail: refusal.message,
      error: refusal,
    })
    expect(vi.getTimerCount()).toBe(0)
  })
})

const IMPORTS_TRANSPORT = /server-transfer\/transport['"]/

describe('nothing outside the server move imports its transport', () => {
  it('finds no import of server-transfer/transport outside its module', () => {
    vi.useRealTimers()
    const serverSrc = join(__dirname, '..', '..')
    const moduleDir = join(serverSrc, 'modules', 'server-transfer') + sep
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules') walk(path)
        } else if (/\.tsx?$/.test(entry.name) && !path.startsWith(moduleDir)) {
          if (IMPORTS_TRANSPORT.test(readFileSync(path, 'utf8')))
            offenders.push(relative(serverSrc, path))
        }
      }
    }
    walk(serverSrc)
    expect(offenders).toEqual([])
    // Counterfactual: the pattern finds such an import.
    expect(IMPORTS_TRANSPORT.test("import { x } from '../modules/server-transfer/transport'")).toBe(
      true,
    )
  })
})
