import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { asSessionId } from '@podium/model'
import {
  durableInstanceComponent,
  durableSessionLabel,
  instanceSocketRuntimeDir,
} from '@podium/runtime/instance'
import { unixSocketPathFits } from '@podium/runtime/unix-socket'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type HostDurableAttachment,
  hostHasSession,
  hostSocketPath,
  killHostSession,
  listLiveHostLabels,
  liveHostSocket,
  spawnHostAgent,
} from './host.js'
import { resolveHostBin } from './host-bin.js'

/**
 * A NAMED INSTANCE WITH A LONG NAME, WHERE THERE IS NO USER RUNTIME DIRECTORY (POD-9269): every
 * Mac, and a Linux container without /run/user/<uid>. The state directory of such an instance is
 * too deep for a socket below it, so no session could start. Real podium-host processes.
 */
vi.mock('./scope.js', async (original) => ({
  ...(await original<typeof import('./scope.js')>()),
  userRuntimeDir: () => undefined,
  canScopeMaster: () => Promise.resolve(false),
}))

const KEYS = [
  'PODIUM_INSTANCE',
  'PODIUM_STATE_DIR',
  'PODIUM_HOST_SOCKET_DIR',
  'PODIUM_NO_SCOPE',
] as const
const LONG = 'customer-staging-environment'
const label = (id: string, n: number) =>
  durableSessionLabel(asSessionId(`00000000-0000-4000-8000-00000000000${n}`), id)

describe('podium-host for an instance whose state directory is too deep for a socket', () => {
  const saved = new Map(KEYS.map((key) => [key, process.env[key]]))
  let root = ''
  let state = ''
  const labels: string[] = []
  const attachments: HostDurableAttachment[] = []

  /** As the product lays it out: `<home>/.local/state/podium/<id>`. */
  const useInstance = (id: string) => {
    state = join(root, 'home', '.local', 'state', 'podium', id)
    mkdirSync(state, { recursive: true, mode: 0o700 })
    process.env.PODIUM_INSTANCE = id
    process.env.PODIUM_STATE_DIR = state
  }
  const start = async (name: string) => {
    labels.push(name)
    const attachment = await spawnHostAgent({
      label: name,
      cmd: '/bin/sh',
      args: ['-c', 'sleep 60'],
      cols: 80,
      rows: 24,
    })
    attachments.push(attachment)
    return attachment
  }

  beforeEach(() => {
    root = mkdtempSync('/tmp/pli-')
    delete process.env.PODIUM_HOST_SOCKET_DIR
    process.env.PODIUM_NO_SCOPE = '1'
  })
  afterEach(async () => {
    for (const attachment of attachments.splice(0)) attachment.dispose()
    for (const name of labels.splice(0)) await killHostSession(name)
    const short = instanceSocketRuntimeDir(process.env.PODIUM_INSTANCE ?? 'default', state)
    for (const key of KEYS) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(short, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  })

  it('starts a session, finds it again and ends it', async () => {
    useInstance(LONG)
    const name = label(LONG, 1)
    await start(name)
    expect(await hostHasSession(name)).toBe(true)
    expect(await listLiveHostLabels()).toEqual([name])
    const socket = await liveHostSocket(name)
    expect(socket).toBe(hostSocketPath(name))
    expect(unixSocketPathFits(socket as string), socket).toBe(true)
    expect(statSync(dirname(socket as string)).mode & 0o777).toBe(0o700)
    await killHostSession(name)
    expect(await hostHasSession(name)).toBe(false)
  })

  it('keeps a session whose path fits where an older daemon started it, beside one that moved', async () => {
    useInstance('blue')
    // What the daemon before this change ran: a host below the state directory.
    const old = 'podium-blue-old'
    const dir = join(state, 'hosts', durableInstanceComponent('blue'))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    labels.push(old)
    const created = spawnSync(
      resolveHostBin() as string,
      ['create', '--socket', join(dir, `${old}.sock`), '--', '/bin/sh', '-c', 'sleep 60'],
      { cwd: root, encoding: 'utf8' },
    )
    expect(created.status, created.stderr).toBe(0)
    // A label too long for that directory.
    const moved = `podium-blue-${'m'.repeat(107 - `${dir}/podium-blue-.sock`.length + 1)}`
    await start(moved)
    expect(dirname(hostSocketPath(old))).toBe(dir)
    expect(dirname(hostSocketPath(moved))).not.toBe(dir)
    expect((await listLiveHostLabels()).sort()).toEqual([moved, old].sort())
    const again = await start(old)
    expect(again.adopted).toBe(true)
  })

  it('neither uses nor trusts a short directory that others can write', async () => {
    useInstance(LONG)
    const name = label(LONG, 2)
    await start(name)
    const hosts = dirname(hostSocketPath(name))
    chmodSync(hosts, 0o777)
    expect(await liveHostSocket(name)).toBeUndefined()
    await expect(start(label(LONG, 3))).rejects.toThrow(/not a private directory/)
    chmodSync(hosts, 0o700)
    expect(await liveHostSocket(name)).toBe(hostSocketPath(name))
    expect(existsSync(hostSocketPath(label(LONG, 3)))).toBe(false)
  })
})
