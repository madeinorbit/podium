// The engine's link over the real podium-host (POD-9253): a dropped connection
// loses no output, and input caught in a drop is reported.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineAttachment, EngineChannelLoss } from '@podium/harness/driver/host'
import {
  createDurableProcess,
  type HostDurableAttachment,
  resolveHostBin,
} from '@podium/process/durable'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { linkEngine } from './engine-link'

describe.skipIf(resolveHostBin() === undefined)('an engine link over podium-host', () => {
  const KEYS = ['PODIUM_STATE_DIR', 'PODIUM_HOST_SOCKET_DIR', 'PODIUM_NO_SCOPE'] as const
  const saved = KEYS.map((key) => [key, process.env[key]] as const)
  const labels: string[] = []
  const links: EngineAttachment[] = []
  let root = ''

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'podium-engine-link-'))
    process.env.PODIUM_STATE_DIR = join(root, 'state')
    process.env.PODIUM_HOST_SOCKET_DIR = join(root, 'sock')
    process.env.PODIUM_NO_SCOPE = '1'
  })
  afterEach(async () => {
    for (const link of links.splice(0)) link.dispose()
    for (const label of labels.splice(0)) await createDurableProcess().kill(label)
  })
  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })

  async function start(source: string) {
    const durable = createDurableProcess()
    const label = `podium-link-itest-${process.pid}-${Date.now()}`
    labels.push(label)
    const sessions: HostDurableAttachment[] = [
      await durable.spawnHeadless({
        label,
        cmd: process.execPath,
        args: ['-e', source],
        cwd: root,
      }),
    ]
    const link = linkEngine({
      label,
      session: sessions[0] as HostDurableAttachment,
      fromSeq: 0n,
      reattach: async (fromSeq) => {
        const next = await durable.attachHeadless({ label, fromSeq })
        sessions.push(next)
        return next
      },
    })
    links.push(link)
    let out = ''
    const losses: EngineChannelLoss[] = []
    link.connection.onData((_seq, data) => {
      out += data.toString()
    })
    link.connection.onLost?.((loss) => losses.push(loss))
    await link.ready
    return { link, sessions, losses, out: () => out }
  }

  it('loses and repeats no output across a drop, and takes input after it', async () => {
    const rig = await start(
      `let n = 0
       setInterval(() => process.stdout.write('L' + n++ + '\\n'), 2)
       process.stdin.on('data', (d) => process.stdout.write('GOT ' + d))`,
    )
    await vi.waitFor(() => expect(rig.out()).toContain('L20\n'), 10_000)
    rig.sessions[0]?.connection.destroy()
    await vi.waitFor(() => expect(rig.sessions).toHaveLength(2), 10_000)
    await rig.link.connection.write?.(Buffer.from('ping\n'))
    await vi.waitFor(() => expect(rig.out()).toContain('GOT ping\n'), 10_000)
    const numbers = [...rig.out().matchAll(/^L(\d+)$/gm)].map((match) => Number(match[1]))
    expect(numbers).toEqual(numbers.map((_, i) => (numbers[0] as number) + i))
    expect(rig.losses).toEqual([])
  }, 30_000)

  it('reports input caught in a drop', async () => {
    const rig = await start('setInterval(() => {}, 1000)')
    // Never read, and more than its pipe holds: the write stays unanswered.
    const sent = rig.link.connection.write?.(Buffer.alloc(1_300_000, 'x'))
    const refused = expect(sent).rejects.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 200))
    rig.sessions[0]?.connection.destroy()
    await refused
    expect(rig.losses).toMatchObject([{ inputUncertain: true }])
    expect(rig.sessions).toHaveLength(1)
  }, 30_000)
})
