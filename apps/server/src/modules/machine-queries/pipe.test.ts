/**
 * THE PIPE BETWEEN SERVER PROCESSES (POD-8030) over real Bun sockets: the local adapter's Unix
 * socket, the network adapter's internal listener and its secret, a call that closes, a listener
 * that is gone, and the settings a deployment gives.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HOLDS_PIPE_PATH,
  type HoldsAnswer,
  type HoldsCall,
  INTERNAL_ENCRYPTED_ENV,
  INTERNAL_LISTEN_ENV,
  INTERNAL_SECRET_ENV,
  INTERNAL_SECRET_PREVIOUS_ENV,
  INTERNAL_URL_ENV,
  type LinkHolderPipe,
  linkHolderPipeFor,
  localLinkHolderPipe,
  MACHINE_QUERY_PIPE_PATH,
  networkLinkHolderPipe,
  PIPE_SECRET_HEADER,
  PipeBroken,
  type RelayCall,
  resolveLinkHolderPipeSettings,
} from './pipe'

const SECRET = 's'.repeat(40)
const CALL: RelayCall = {
  workspaceId: 'ws-1',
  machineId: 'laptop' as RelayCall['machineId'],
  kind: 'test.echo',
  request: { text: 'hi' },
  timeoutMs: 1_000,
}

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pod-pipe-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A listener's `holds` answer: it holds nothing live. */
const notHeld =
  (holder: string) =>
  (_call: HoldsCall): HoldsAnswer => ({ holder, loaded: false })

function closing<T extends LinkHolderPipe>(pipe: T): T {
  cleanups.push(async () => await pipe.close())
  return pipe
}

describe('the local adapter', () => {
  it('passes one call over a Unix socket that only its user may open, and the answer back', async () => {
    const dir = stateDir()
    const holder = closing(localLinkHolderPipe({ stateDir: dir, holder: 'a' }))
    const received: RelayCall[] = []
    await holder.listen(async (call) => {
      received.push(call)
      return { ok: true, answer: { text: 'there' } }
    }, notHeld('a'))
    expect(holder.address).toMatch(/^unix:.*pipe\.sock$/)
    const path = (holder.address as string).slice('unix:'.length)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const caller = localLinkHolderPipe({ stateDir: dir, holder: 'b' })
    const result = await caller.call(holder.address as string, CALL, {
      signal: new AbortController().signal,
    })
    expect(result).toEqual({ ok: true, answer: { text: 'there' } })
    expect(received).toEqual([CALL])
    expect(caller.privateTo(holder.address as string)).toBe(true)
  })

  it('a second live process over the same state folder takes a socket of its own', async () => {
    const dir = stateDir()
    const first = closing(localLinkHolderPipe({ stateDir: dir, holder: 'first-holder' }))
    const second = closing(localLinkHolderPipe({ stateDir: dir, holder: 'second-holder' }))
    await first.listen(async () => ({ held: false }), notHeld('first-holder'))
    await second.listen(async () => ({ held: false }), notHeld('second-holder'))
    expect(second.address).not.toBe(first.address)
  })

  it('closing the call aborts the handler', async () => {
    const dir = stateDir()
    const holder = closing(localLinkHolderPipe({ stateDir: dir, holder: 'a' }))
    let aborted!: () => void
    const handlerAborted = new Promise<void>((resolve) => {
      aborted = resolve
    })
    let started!: () => void
    const handlerStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    await holder.listen(
      (_call, signal) =>
        new Promise((resolve) => {
          started()
          signal.addEventListener(
            'abort',
            () => {
              aborted()
              resolve({ ok: false, reason: 'cancelled' })
            },
            { once: true },
          )
        }),
      notHeld('a'),
    )
    const close = new AbortController()
    const calling = localLinkHolderPipe({ stateDir: dir, holder: 'b' })
      .call(holder.address as string, CALL, { signal: close.signal })
      .catch((error: unknown) => error)
    await handlerStarted
    close.abort(new Error('the caller went away'))
    await handlerAborted
    expect(await calling).toMatchObject({ message: 'the caller went away' })
  })

  it('a listener that is gone: PipeBroken, at once', async () => {
    const dir = stateDir()
    const holder = localLinkHolderPipe({ stateDir: dir, holder: 'a' })
    await holder.listen(async () => ({ held: false }), notHeld('a'))
    const address = holder.address as string
    await holder.close()
    const caller = localLinkHolderPipe({ stateDir: dir, holder: 'b' })
    const started = performance.now()
    await expect(
      caller.call(address, CALL, { signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(PipeBroken)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('a listener that dies in the middle of a call: PipeBroken, not a wait', async () => {
    const dir = stateDir()
    const holder = localLinkHolderPipe({ stateDir: dir, holder: 'a' })
    let started!: () => void
    const handlerStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    await holder.listen(
      () =>
        new Promise(() => {
          started()
        }),
      notHeld('a'),
    )
    const calling = localLinkHolderPipe({ stateDir: dir, holder: 'b' }).call(
      holder.address as string,
      CALL,
      { signal: new AbortController().signal },
    )
    await handlerStarted
    await holder.close()
    await expect(calling).rejects.toBeInstanceOf(PipeBroken)
  })

  it('on Windows: a loopback port that refuses a call without its secret', async () => {
    const holder = closing(
      localLinkHolderPipe({ stateDir: stateDir(), holder: 'a', platform: 'win32' }),
    )
    await holder.listen(async () => ({ ok: true, answer: 1 }), notHeld('a'))
    expect(holder.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const bare = await fetch(`${holder.address}${MACHINE_QUERY_PIPE_PATH}`, {
      method: 'POST',
      body: JSON.stringify(CALL),
    })
    expect(bare.status).toBe(401)
    const child = localLinkHolderPipe({
      stateDir: stateDir(),
      holder: 'b',
      platform: 'win32',
      secret: holder.secret as string,
    })
    await expect(
      child.call(holder.address as string, CALL, { signal: new AbortController().signal }),
    ).resolves.toEqual({ ok: true, answer: 1 })
  })
})

describe('the holds question (POD-8180)', () => {
  it('the listener answers with its own id from its holds handler', async () => {
    const dir = stateDir()
    const holder = closing(localLinkHolderPipe({ stateDir: dir, holder: 'a' }))
    const asked: HoldsCall[] = []
    await holder.listen(
      async () => ({ held: false }),
      (call) => {
        asked.push(call)
        return { holder: 'process-a', loaded: call.workspaceId === 'ws-live' }
      },
    )
    const caller = localLinkHolderPipe({ stateDir: dir, holder: 'b' })
    const ask = (workspaceId: string) =>
      caller.holds(
        holder.address as string,
        { workspaceId, holder: 'process-a' },
        { signal: new AbortController().signal },
      )
    expect(await ask('ws-live')).toEqual({ holder: 'process-a', loaded: true })
    expect(await ask('ws-other')).toEqual({ holder: 'process-a', loaded: false })
    expect(asked.map((call) => call.workspaceId)).toEqual(['ws-live', 'ws-other'])
  })

  it('a socket nobody listens on is gone: PipeBroken with gone, at once', async () => {
    const dir = stateDir()
    const holder = localLinkHolderPipe({ stateDir: dir, holder: 'a' })
    await holder.listen(async () => ({ held: false }), notHeld('a'))
    const address = holder.address as string
    await holder.close()
    const caller = localLinkHolderPipe({ stateDir: dir, holder: 'b' })
    const error = await caller
      .holds(address, { workspaceId: 'ws', holder: 'a' }, { signal: new AbortController().signal })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PipeBroken)
    expect((error as PipeBroken).gone).toBe(true)
  })

  it('a port nobody listens on is gone; a wrong secret is broken but not gone', async () => {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const caller = networkLinkHolderPipe({ secret: SECRET, encrypted: false })
    const refused = await caller
      .holds(
        `http://127.0.0.1:${port}`,
        { workspaceId: 'ws', holder: 'a' },
        { signal: new AbortController().signal },
      )
      .catch((caught: unknown) => caught)
    expect(refused).toBeInstanceOf(PipeBroken)
    expect((refused as PipeBroken).gone).toBe(true)

    const pipe = closing(
      networkLinkHolderPipe({
        listen: { hostname: '127.0.0.1', port },
        advertise: `http://127.0.0.1:${port}`,
        secret: SECRET,
        encrypted: false,
      }),
    )
    await pipe.listen(async () => ({ held: false }), notHeld('network'))
    const wrong = await networkLinkHolderPipe({ secret: 'w'.repeat(40), encrypted: false })
      .holds(
        pipe.address as string,
        { workspaceId: 'ws', holder: 'network' },
        { signal: new AbortController().signal },
      )
      .catch((caught: unknown) => caught)
    expect(wrong).toBeInstanceOf(PipeBroken)
    expect((wrong as PipeBroken).gone).toBe(false)
    await expect(
      caller.holds(
        pipe.address as string,
        { workspaceId: 'ws', holder: 'network' },
        { signal: new AbortController().signal },
      ),
    ).resolves.toEqual({ holder: 'network', loaded: false })
  })
})

describe('the network adapter', () => {
  async function listening(encrypted = false, secret = SECRET, previousSecret?: string) {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const pipe = closing(
      networkLinkHolderPipe({
        listen: { hostname: '127.0.0.1', port },
        advertise: `http://127.0.0.1:${port}`,
        secret,
        ...(previousSecret === undefined ? {} : { previousSecret }),
        encrypted,
      }),
    )
    await pipe.listen(async () => ({ ok: true, answer: 'yes' }), notHeld('network'))
    return pipe
  }

  it('refuses a call without the secret or with a wrong one (401)', async () => {
    const pipe = await listening()
    const url = `${pipe.address}${MACHINE_QUERY_PIPE_PATH}`
    const post = (headers: Record<string, string>) =>
      fetch(url, { method: 'POST', headers, body: JSON.stringify(CALL) })
    expect((await post({})).status).toBe(401)
    expect((await post({ [PIPE_SECRET_HEADER]: 'x'.repeat(40) })).status).toBe(401)
    expect((await post({ [PIPE_SECRET_HEADER]: SECRET.slice(1) })).status).toBe(401)
    expect((await post({ [PIPE_SECRET_HEADER]: SECRET })).status).toBe(200)
  })

  it('a caller with the secret gets the answer; another path is 404', async () => {
    const pipe = await listening()
    const caller = networkLinkHolderPipe({ secret: SECRET, encrypted: false })
    await expect(
      caller.call(pipe.address as string, CALL, { signal: new AbortController().signal }),
    ).resolves.toEqual({ ok: true, answer: 'yes' })
    const other = await fetch(`${pipe.address}/trpc`, {
      headers: { [PIPE_SECRET_HEADER]: SECRET },
    })
    expect(other.status).toBe(404)
  })

  const oldSecret = 'a'.repeat(32)
  const newSecret = 'b'.repeat(40)
  for (const { phase, secret, previousSecret, accepted } of [
    {
      phase: 'expand acceptance while sending old',
      secret: oldSecret,
      previousSecret: newSecret,
      accepted: [oldSecret, newSecret],
    },
    {
      phase: 'switch callers to new',
      secret: newSecret,
      previousSecret: oldSecret,
      accepted: [oldSecret, newSecret],
    },
    {
      phase: 'drop old',
      secret: newSecret,
      previousSecret: undefined,
      accepted: [newSecret],
    },
  ]) {
    it(`rotation: ${phase}; accepts the right secrets and sends current only`, async () => {
      const pipe = await listening(false, secret, previousSecret)
      for (const sent of [oldSecret, newSecret, 'c'.repeat(40), 'short', undefined]) {
        for (const path of [MACHINE_QUERY_PIPE_PATH, HOLDS_PIPE_PATH]) {
          const response = await fetch(`${pipe.address}${path}`, {
            method: 'POST',
            headers: sent === undefined ? {} : { [PIPE_SECRET_HEADER]: sent },
            body: JSON.stringify(
              path === HOLDS_PIPE_PATH ? { workspaceId: 'ws-1', holder: 'network' } : CALL,
            ),
          })
          expect(response.status).toBe(sent !== undefined && accepted.includes(sent) ? 200 : 401)
          await response.text()
        }
      }

      const caller = networkLinkHolderPipe({
        secret,
        ...(previousSecret === undefined ? {} : { previousSecret }),
        encrypted: false,
      })
      const currentOnly = await listening(false, secret)
      const options = { signal: new AbortController().signal }
      const holds = { workspaceId: 'ws-1', holder: 'network' }
      await expect(caller.call(currentOnly.address as string, CALL, options)).resolves.toEqual({
        ok: true,
        answer: 'yes',
      })
      await expect(caller.holds(currentOnly.address as string, holds, options)).resolves.toEqual({
        holder: 'network',
        loaded: false,
      })
      if (previousSecret !== undefined) {
        const previousOnly = await listening(false, previousSecret)
        await expect(caller.call(previousOnly.address as string, CALL, options)).rejects.toThrow(
          '401',
        )
        await expect(caller.holds(previousOnly.address as string, holds, options)).rejects.toThrow(
          '401',
        )
      }
    })
  }

  it('a caller with the wrong secret gets PipeBroken', async () => {
    const pipe = await listening()
    const caller = networkLinkHolderPipe({ secret: 'w'.repeat(40), encrypted: false })
    await expect(
      caller.call(pipe.address as string, CALL, { signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(PipeBroken)
  })

  it('private only over https, loopback, or a path the deployment declares encrypted', () => {
    const plain = networkLinkHolderPipe({ secret: SECRET, encrypted: false })
    expect(plain.privateTo('http://10.0.0.2:18790')).toBe(false)
    expect(plain.privateTo('https://10.0.0.2:18790')).toBe(true)
    expect(plain.privateTo('http://127.0.0.1:18790')).toBe(true)
    const declared = networkLinkHolderPipe({ secret: SECRET, encrypted: true })
    expect(declared.privateTo('http://10.0.0.2:18790')).toBe(true)
  })
})

describe('the settings', () => {
  it('none set: the local adapter, nothing to configure', () => {
    expect(resolveLinkHolderPipeSettings({}, true)).toBeUndefined()
    expect(linkHolderPipeFor({ env: {}, listens: true, stateDir: '/tmp', holder: 'a' }).kind).toBe(
      'local',
    )
  })

  it('a machine process needs its listen address, its advertised address and the secret', () => {
    expect(() => resolveLinkHolderPipeSettings({ [INTERNAL_SECRET_ENV]: SECRET }, true)).toThrow(
      INTERNAL_LISTEN_ENV,
    )
    expect(() =>
      resolveLinkHolderPipeSettings(
        { [INTERNAL_LISTEN_ENV]: '0.0.0.0:18790', [INTERNAL_URL_ENV]: 'http://a:18790' },
        true,
      ),
    ).toThrow(INTERNAL_SECRET_ENV)
    expect(() =>
      resolveLinkHolderPipeSettings(
        { [INTERNAL_SECRET_ENV]: 'short', [INTERNAL_LISTEN_ENV]: '0.0.0.0:1' },
        true,
      ),
    ).toThrow(INTERNAL_SECRET_ENV)
    expect(
      resolveLinkHolderPipeSettings(
        {
          [INTERNAL_SECRET_ENV]: SECRET,
          [INTERNAL_LISTEN_ENV]: '0.0.0.0:18790',
          [INTERNAL_URL_ENV]: 'http://machine-1.internal:18790/',
          [INTERNAL_ENCRYPTED_ENV]: 'true',
        },
        true,
      ),
    ).toEqual({
      listen: { hostname: '0.0.0.0', port: 18790 },
      advertise: 'http://machine-1.internal:18790',
      secret: SECRET,
      encrypted: true,
    })
  })

  it('a process that only calls needs only the secret', () => {
    expect(resolveLinkHolderPipeSettings({ [INTERNAL_SECRET_ENV]: SECRET }, false)).toEqual({
      secret: SECRET,
      encrypted: false,
    })
  })

  it('accepts a distinct previous secret of at least 32 characters on listeners and callers', () => {
    const previousSecret = 'p'.repeat(32)
    for (const listens of [false, true]) {
      expect(
        resolveLinkHolderPipeSettings(
          {
            [INTERNAL_SECRET_ENV]: SECRET,
            [INTERNAL_SECRET_PREVIOUS_ENV]: previousSecret,
            [INTERNAL_LISTEN_ENV]: '127.0.0.1:18790',
            [INTERNAL_URL_ENV]: 'http://127.0.0.1:18790',
          },
          listens,
        ),
      ).toMatchObject({ secret: SECRET, previousSecret, encrypted: false })
    }
  })

  it('refuses a short or equal previous secret at boot, without printing its value', () => {
    for (const listens of [false, true]) {
      for (const previousSecret of ['p'.repeat(31), SECRET]) {
        const env = {
          [INTERNAL_SECRET_ENV]: SECRET,
          [INTERNAL_SECRET_PREVIOUS_ENV]: previousSecret,
        }
        expect(() => resolveLinkHolderPipeSettings(env, listens)).toThrow(
          INTERNAL_SECRET_PREVIOUS_ENV,
        )
        expect(() => resolveLinkHolderPipeSettings(env, listens)).not.toThrow(previousSecret)
      }
    }
  })

  it('a previous secret alone needs the current one instead of falling back to the local pipe', () => {
    expect(() =>
      resolveLinkHolderPipeSettings({ [INTERNAL_SECRET_PREVIOUS_ENV]: SECRET }, false),
    ).toThrow(INTERNAL_SECRET_ENV)
  })

  it('refuses a malformed listen address, advertised address or encrypted flag', () => {
    const base = { [INTERNAL_SECRET_ENV]: SECRET, [INTERNAL_URL_ENV]: 'http://a:1' }
    expect(() =>
      resolveLinkHolderPipeSettings({ ...base, [INTERNAL_LISTEN_ENV]: 'nope' }, true),
    ).toThrow(INTERNAL_LISTEN_ENV)
    expect(() =>
      resolveLinkHolderPipeSettings(
        { ...base, [INTERNAL_LISTEN_ENV]: '0.0.0.0:1', [INTERNAL_URL_ENV]: 'ftp://a' },
        true,
      ),
    ).toThrow(INTERNAL_URL_ENV)
    expect(() =>
      resolveLinkHolderPipeSettings(
        { [INTERNAL_SECRET_ENV]: SECRET, [INTERNAL_ENCRYPTED_ENV]: 'yes' },
        false,
      ),
    ).toThrow(INTERNAL_ENCRYPTED_ENV)
  })
})
