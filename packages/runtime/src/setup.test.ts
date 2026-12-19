import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CURRENT_CONFIG_VERSION, loadConfig, saveConfig } from './config'
import { encodeJoin } from './join'
import { loadSupervisorState } from './machine-supervisor'
import {
  applyJoin,
  applyLocalSetupDefault,
  applyMode,
  applyPublicUrl,
  applyServerUrl,
  applySetup,
  commandExists,
  consumePairCode,
  ephemeralTunnelWarning,
  fetchRemoteAppUrl,
  fetchServerIdentity,
  fetchTargetAppUrl,
  fetchTargetServerIdentity,
  getUpdateChannel,
  networkOptionCommand,
  networkOptionTool,
  setUpdateChannel,
  validatePublicUrl,
  wssFrom,
} from './setup'

const priorStateDir = process.env.PODIUM_STATE_DIR!

describe('setup core', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-setup-'))
    process.env.PODIUM_STATE_DIR = dir
  })
  afterEach(() => {
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(dir, { recursive: true, force: true })
  })

  it('funnel command includes the port', () => {
    expect(networkOptionCommand('tailscale-funnel', 18787).command).toBe('tailscale funnel 18787')
  })
  it('cloudflare command targets the IPv4 loopback address', () => {
    expect(networkOptionCommand('cloudflare-tunnel', 18787).command).toBe(
      'cloudflared tunnel --url http://127.0.0.1:18787',
    )
  })
  it('validatePublicUrl accepts https and strips a trailing slash', () => {
    expect(validatePublicUrl('https://box.ts.net/')).toEqual({
      ok: true,
      normalized: 'https://box.ts.net',
    })
  })
  it('validatePublicUrl rejects a non-http(s) url', () => {
    expect(validatePublicUrl('ftp://x').ok).toBe(false)
    expect(validatePublicUrl('not a url').ok).toBe(false)
  })
  it('wssFrom converts https→wss and http→ws', () => {
    expect(wssFrom('https://box.ts.net')).toBe('wss://box.ts.net')
    expect(wssFrom('http://10.0.0.1:18787')).toBe('ws://10.0.0.1:18787')
  })
  it('applySetup persists mode + publicUrl (first run → all-in-one)', () => {
    applySetup({ publicUrl: 'https://box.ts.net', networkOption: 'tailscale-serve' })
    expect(loadConfig()).toEqual({
      configVersion: CURRENT_CONFIG_VERSION,
      mode: 'all-in-one',
      publicUrl: 'https://box.ts.net',
      networkOption: 'tailscale-serve',
      // Web setup can't START the backend from inside the serving process, but
      // it records the CHOICE — one field, not an intent beside a result
      // (POD-333). The next `podium` invocation brings the split up.
      persistence: 'systemd',
    })
  })
  it('applySetup preserves a relay-only `server` mode when the URL is set later', () => {
    saveConfig({ mode: 'server' })
    applySetup({ publicUrl: 'https://relay.ts.net' })
    expect(loadConfig()).toMatchObject({ mode: 'server', publicUrl: 'https://relay.ts.net' })
  })
  it('applySetup takes an explicit mode (web server-only reachability, fresh config)', () => {
    applySetup({ publicUrl: 'https://relay.ts.net', mode: 'server', port: 24_444 })
    expect(loadConfig()).toMatchObject({
      mode: 'server',
      publicUrl: 'https://relay.ts.net',
      port: 24_444,
    })
  })
  it('applySetup does not overwrite a persistence the box already chose', () => {
    saveConfig({ mode: 'all-in-one', persistence: 'detached' })
    applySetup({ publicUrl: 'https://box.ts.net' })
    expect(loadConfig().persistence).toBe('detached')
  })
  it('applySetup invents no persistence for a box that already answered "none" [POD-2766]', () => {
    // A CONFIGURED box with no `persistence` HAS answered: since config v2 that
    // absence means "not headless-managed" — a desktop sidecar, or a container
    // running the binary in the foreground.
    //
    // The back-fill used to run on every call, so `setup.complete` — which is
    // also how a password is set — wrote `systemd` over that answer. Two things
    // went wrong at once: the box was told something untrue about how it is
    // supervised, and `persistence` is BOOT-RELEVANT, so the running server saw
    // its config change underneath it, declared itself stale and shut the data
    // plane. Login is behind the data plane, so setting a password locked the
    // operator out of their own server.
    saveConfig({ mode: 'all-in-one', publicUrl: 'https://sandbox.example.com' })
    applySetup({ publicUrl: 'https://sandbox.example.com' })
    expect(loadConfig().persistence).toBeUndefined()
    // Everything the caller DID ask for still lands.
    expect(loadConfig()).toMatchObject({
      mode: 'all-in-one',
      publicUrl: 'https://sandbox.example.com',
    })
  })
  it('applyJoin writes a daemon config from a join token', () => {
    const token = encodeJoin({ v: 1, serverUrl: 'wss://relay', pairCode: 'P1', name: 'box' })
    expect(applyJoin(token)).toEqual({ name: 'box' })
    expect(loadConfig()).toEqual({
      configVersion: CURRENT_CONFIG_VERSION,
      mode: 'daemon',
      serverUrl: 'wss://relay',
      pairCode: 'P1',
      persistence: 'systemd',
    })
  })
  it("applyJoin leaves the desktop's process owner alone (POD-5983)", () => {
    // The desktop's add-machine join runs in its own sidecar server; it wrote
    // `systemd` into a Mac's config, which has no systemd and is not headless.
    const token = encodeJoin({ v: 1, serverUrl: 'wss://relay', pairCode: 'P1' })
    vi.stubEnv('PODIUM_DESKTOP_SUPERVISED', '1')
    try {
      applyJoin(token)
    } finally {
      vi.unstubAllEnvs()
    }
    expect(loadConfig().persistence).toBeUndefined()
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    try {
      saveConfig({})
      applyJoin(token)
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
    expect(loadConfig().persistence).toBeUndefined()
  })
  it('applyJoin persists shared mode from the join token', () => {
    const token = encodeJoin({
      v: 1,
      serverUrl: 'wss://relay',
      pairCode: 'P1',
      podiumManaged: false,
    })
    applyJoin(token)
    expect(loadConfig().podiumManaged).toBe(false)
  })

  it('applyJoin PATCHES config: updateChannel/port/persistence survive; host fields drop (#20)', () => {
    // The install.sh --channel edge --join regression: the join must not revert the channel.
    saveConfig({
      mode: 'all-in-one',
      publicUrl: 'https://old-host.ts.net',
      bindHost: '0.0.0.0',
      networkOption: 'tailscale-serve',
      pairCode: 'STALE',
      updateChannel: 'edge',
      port: 19999,
      persistence: 'systemd',
    })
    const token = encodeJoin({ v: 1, serverUrl: 'wss://relay', pairCode: 'P2' })
    applyJoin(token)
    expect(loadConfig()).toEqual({
      configVersion: CURRENT_CONFIG_VERSION,
      mode: 'daemon',
      serverUrl: 'wss://relay',
      pairCode: 'P2', // fresh code replaces the stale one
      updateChannel: 'edge', // preserved
      port: 19999, // preserved
      persistence: 'systemd', // preserved, not re-decided
      // publicUrl, bindHost, and networkOption dropped: a daemon box hosts nothing
    })
  })
  it('applyJoin throws on a malformed token', () => {
    expect(() => applyJoin('garbage!')).toThrow()
  })
  it('applyMode persists client mode + server URL', () => {
    applyMode({ mode: 'client', serverUrl: 'ws://host:18787' })
    expect(loadConfig().mode).toBe('client')
    expect(loadConfig().serverUrl).toBe('ws://host:18787')
  })
  it('applyMode persists server mode (no URL needed)', () => {
    applyMode({ mode: 'server' })
    expect(loadConfig().mode).toBe('server')
  })
  it('applyMode requires a server URL for client mode', () => {
    expect(() => applyMode({ mode: 'client' })).toThrow()
    expect(loadConfig().mode).toBeUndefined()
  })
  /**
   * PDM-34. `uiUrl` is the client-side answer to "where is the UI for the server
   * I dial", and every writer here is re-pointing this box at a server — so the
   * cases that matter are as much about CLEARING a stale value as writing a new
   * one.
   */
  describe('uiUrl (split hosting)', () => {
    const token = (serverUrl: string) => encodeJoin({ v: 1, serverUrl, pairCode: 'P1' })

    it('applyJoin persists the UI origin the joined server advertised', () => {
      applyJoin(token('wss://api.example.com'), 'https://app.example.com')
      expect(loadConfig().uiUrl).toBe('https://app.example.com')
    })

    it('applyJoin without one leaves the key absent — the UI is the server', () => {
      applyJoin(token('wss://api.example.com'))
      expect(loadConfig()).not.toHaveProperty('uiUrl')
    })

    it('applyJoin CLEARS a uiUrl left behind by a previous server', () => {
      // The exact regression: re-join a self-hosted box and the window would
      // still open the previous deployment's app host.
      applyJoin(token('wss://api.example.com'), 'https://app.example.com')
      applyJoin(token('wss://elsewhere.example'))
      expect(loadConfig()).not.toHaveProperty('uiUrl')
      expect(loadConfig().serverUrl).toBe('wss://elsewhere.example')
    })

    it('applyMode persists and clears it for client mode', () => {
      applyMode({
        mode: 'client',
        serverUrl: 'wss://api.example.com',
        uiUrl: 'https://app.example.com',
      })
      expect(loadConfig().uiUrl).toBe('https://app.example.com')
      applyMode({ mode: 'client', serverUrl: 'wss://plain.example' })
      expect(loadConfig()).not.toHaveProperty('uiUrl')
    })

    it('applyMode back to all-in-one drops it: a local server serves its own UI', () => {
      applyMode({
        mode: 'client',
        serverUrl: 'wss://api.example.com',
        uiUrl: 'https://app.example.com',
      })
      applyMode({ mode: 'all-in-one' })
      expect(loadConfig()).not.toHaveProperty('uiUrl')
    })

    it('applyServerUrl re-decides it, because a rotated URL can be another deployment', () => {
      applyJoin(token('wss://api.example.com'), 'https://app.example.com')
      applyServerUrl('https://other.example', 'https://ui.other.example')
      expect(loadConfig().uiUrl).toBe('https://ui.other.example')
      applyServerUrl('https://third.example')
      expect(loadConfig()).not.toHaveProperty('uiUrl')
    })
  })

  /**
   * POD-4533. The paired-server identity lives next to `serverUrl`/`uiUrl`:
   * what the server claimed at (re-)point time, used to verify a resolved
   * candidate before adopting it. Both-or-neither, and legacy callers that
   * pass nothing preserve whatever is there.
   */
  describe('server identity (locator resolution)', () => {
    const ID = `pdm_${'a'.repeat(43)}`
    const KEY = `ed25519:${'B'.repeat(43)}`
    const ID2 = `pdm_${'z'.repeat(43)}`
    const KEY2 = `ed25519:${'C'.repeat(43)}`
    const token = (serverUrl: string) => encodeJoin({ v: 1, serverUrl, pairCode: 'P1' })

    it('applyJoin persists a probed identity alongside the server URL', () => {
      applyJoin(token('wss://api.example.com'), undefined, {
        installationId: ID,
        installationPublicKey: KEY,
      })
      expect(loadConfig()).toMatchObject({ installationId: ID, installationPublicKey: KEY })
    })

    it('applyJoin without one preserves the stored identity — legacy callers change nothing', () => {
      applyJoin(token('wss://api.example.com'), undefined, {
        installationId: ID,
        installationPublicKey: KEY,
      })
      applyJoin(token('wss://elsewhere.example'))
      expect(loadConfig()).toMatchObject({
        serverUrl: 'wss://elsewhere.example',
        installationId: ID,
        installationPublicKey: KEY,
      })
    })

    it('a partial probe answer clears a stale half rather than keeping it', () => {
      applyJoin(token('wss://api.example.com'), undefined, {
        installationId: ID,
        installationPublicKey: KEY,
      })
      applyJoin(token('wss://api.example.com'), undefined, { installationId: ID2 })
      expect(loadConfig()).not.toHaveProperty('installationId')
      expect(loadConfig()).not.toHaveProperty('installationPublicKey')
    })

    it('applyServerUrl preserves the identity when re-pointing without a probe', () => {
      saveConfig({
        mode: 'daemon',
        serverUrl: 'wss://old.example',
        installationId: ID,
        installationPublicKey: KEY,
      })
      applyServerUrl('https://new.example')
      expect(loadConfig()).toMatchObject({
        serverUrl: 'wss://new.example',
        installationId: ID,
        installationPublicKey: KEY,
      })
    })

    it('applyServerUrl adopts a probed identity on an explicit re-point', () => {
      saveConfig({
        mode: 'daemon',
        serverUrl: 'wss://old.example',
        installationId: ID,
        installationPublicKey: KEY,
      })
      applyServerUrl('https://new.example', undefined, {
        installationId: ID2,
        installationPublicKey: KEY2,
      })
      expect(loadConfig()).toMatchObject({ installationId: ID2, installationPublicKey: KEY2 })
    })

    it('applyMode persists the identity for client mode', () => {
      applyMode({
        mode: 'client',
        serverUrl: 'wss://api.example.com',
        identity: { installationId: ID, installationPublicKey: KEY },
      })
      expect(loadConfig()).toMatchObject({ installationId: ID, installationPublicKey: KEY })
    })

    it('a box that never learned both halves resolves nothing and dials as before', () => {
      applyJoin(token('wss://api.example.com'))
      expect(loadConfig()).not.toHaveProperty('installationId')
      expect(loadConfig()).not.toHaveProperty('installationPublicKey')
    })
  })

  describe('fetchServerIdentity', () => {
    const ID = `pdm_${'a'.repeat(43)}`
    const KEY = `ed25519:${'B'.repeat(43)}`
    const respondVersion = (body: unknown, ok = true) =>
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok,
        headers: new Headers(),
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
      } as Response)

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('reads the installation identity from the joined server /version', async () => {
      const fetchMock = respondVersion({ installationId: ID, installationPublicKey: KEY })
      await expect(fetchServerIdentity('wss://api.example.com')).resolves.toEqual({
        installationId: ID,
        installationPublicKey: KEY,
      })
      expect(String((fetchMock.mock.calls[0] as [URL])[0])).toBe('https://api.example.com/version')
    })

    it('is undefined for a server that names no installation — never fails the join', async () => {
      respondVersion({ instanceId: 'default' })
      await expect(fetchServerIdentity('wss://api.example.com')).resolves.toBeUndefined()
    })

    it('is undefined when the server is unreachable', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'))
      await expect(fetchServerIdentity('wss://api.example.com')).resolves.toBeUndefined()
    })

    it('fetchTargetServerIdentity asks the server named inside a join token', async () => {
      const fetchMock = respondVersion({ installationId: ID, installationPublicKey: KEY })
      const token = encodeJoin({ v: 1, serverUrl: 'wss://api.example.com', pairCode: 'P1' })
      await expect(fetchTargetServerIdentity(token)).resolves.toEqual({
        installationId: ID,
        installationPublicKey: KEY,
      })
      expect(String((fetchMock.mock.calls[0] as [URL])[0])).toBe('https://api.example.com/version')
    })
  })

  /**
   * The one network call in the setup core. Everything that is not a bare https
   * origin from a live server has to answer `undefined`, because `undefined`
   * means "load the server's own URL" — the behaviour every self-hosted install
   * already has, and the only safe thing to do when we cannot tell who answered.
   */
  describe('fetchRemoteAppUrl', () => {
    const respond = (body: unknown, ok = true) =>
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok,
        json: async () => body,
      } as Response)

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('reads appUrl from the remote /version, asking over http(s) not ws', async () => {
      const fetchMock = respond({ appUrl: 'https://app.meetpodium.com' })
      await expect(fetchRemoteAppUrl('wss://api.meetpodium.com')).resolves.toBe(
        'https://app.meetpodium.com',
      )
      expect(String((fetchMock.mock.calls[0] as [URL])[0])).toBe(
        'https://api.meetpodium.com/version',
      )
    })

    it('is undefined for a server that advertises nothing', async () => {
      respond({ instanceId: 'i1' })
      await expect(fetchRemoteAppUrl('wss://api.example.com')).resolves.toBeUndefined()
    })

    it('is undefined for a non-2xx answer', async () => {
      respond({ appUrl: 'https://app.example.com' }, false)
      await expect(fetchRemoteAppUrl('wss://api.example.com')).resolves.toBeUndefined()
    })

    it('is undefined when the server is unreachable — a join must not fail for this', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'))
      await expect(fetchRemoteAppUrl('wss://api.example.com')).resolves.toBeUndefined()
    })

    it.each([
      ['not https', 'http://app.example.com'],
      ['carries a path', 'https://app.example.com/ui'],
      ['carries a query', 'https://app.example.com/?x=1'],
      ['is not a URL', 'app.example.com'],
      ['is not a string', 42],
    ])('rejects an advertised value that %s', async (_why, appUrl) => {
      respond({ appUrl })
      await expect(fetchRemoteAppUrl('wss://api.example.com')).resolves.toBeUndefined()
    })

    it('normalizes a trailing slash to a bare origin', async () => {
      respond({ appUrl: 'https://app.example.com/' })
      await expect(fetchRemoteAppUrl('wss://api.example.com')).resolves.toBe(
        'https://app.example.com',
      )
    })

    it('is undefined for an unusable server URL, without calling out', async () => {
      const fetchMock = respond({ appUrl: 'https://app.example.com' })
      await expect(fetchRemoteAppUrl('not a url')).resolves.toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('fetchTargetAppUrl asks the server named inside a join token', async () => {
      const fetchMock = respond({ appUrl: 'https://app.meetpodium.com' })
      const token = encodeJoin({ v: 1, serverUrl: 'wss://api.meetpodium.com', pairCode: 'P1' })
      await expect(fetchTargetAppUrl(token)).resolves.toBe('https://app.meetpodium.com')
      expect(String((fetchMock.mock.calls[0] as [URL])[0])).toBe(
        'https://api.meetpodium.com/version',
      )
    })

    it('fetchTargetAppUrl accepts a bare server URL too — set-server takes either', async () => {
      const fetchMock = respond({ appUrl: 'https://app.meetpodium.com' })
      await expect(fetchTargetAppUrl('https://api.meetpodium.com')).resolves.toBe(
        'https://app.meetpodium.com',
      )
      expect(String((fetchMock.mock.calls[0] as [URL])[0])).toBe(
        'https://api.meetpodium.com/version',
      )
    })

    it('fetchTargetAppUrl is undefined for input that is neither, without calling out', async () => {
      const fetchMock = respond({ appUrl: 'https://app.example.com' })
      await expect(fetchTargetAppUrl('garbage!')).resolves.toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  it('applyLocalSetupDefault persists all-in-one on a fresh box and preserves config', () => {
    saveConfig({ updateChannel: 'edge' })
    expect(applyLocalSetupDefault()).toBe('applied')
    expect(loadSupervisorState(process.env.PODIUM_STATE_DIR!).setupEnrollment).toMatchObject({
      preauthorized: true,
      agentExecution: true,
    })
    expect(loadConfig()).toMatchObject({ mode: 'all-in-one', updateChannel: 'edge' })
  })
  it('applyLocalSetupDefault enrolls an all-in-one saved without a credential', () => {
    // The web setup's applyMode saves the mode alone; before the desktop launch was
    // recognised nothing enrolled this machine afterwards, and its daemon never connected.
    saveConfig({ mode: 'all-in-one' })
    expect(applyLocalSetupDefault()).toBe('applied')
    expect(loadSupervisorState(process.env.PODIUM_STATE_DIR!).setupEnrollment).toMatchObject({
      preauthorized: true,
      agentExecution: true,
    })
    // Once a request exists, a later launch leaves it alone.
    const request = loadSupervisorState(process.env.PODIUM_STATE_DIR!).setupEnrollment
    expect(applyLocalSetupDefault()).toBe('configured')
    expect(loadSupervisorState(process.env.PODIUM_STATE_DIR!).setupEnrollment).toEqual(request)
  })
  it('applyLocalSetupDefault never replaces an explicit advanced choice', () => {
    saveConfig({ mode: 'server', publicUrl: 'https://relay.example' })
    expect(applyLocalSetupDefault()).toBe('configured')
    expect(loadConfig()).toMatchObject({ mode: 'server', publicUrl: 'https://relay.example' })
  })
  describe('applyServerUrl — URL rotation without re-setup (#19)', () => {
    it('patches ONLY serverUrl on a daemon box, preserving every other field', () => {
      saveConfig({
        mode: 'daemon',
        serverUrl: 'wss://old.example',
        updateChannel: 'edge',
        persistence: 'systemd',
        port: 19999,
      })
      const res = applyServerUrl('https://new.example')
      expect(res.serverUrl).toBe('wss://new.example') // http(s) is ws-ified
      expect(loadConfig()).toEqual({
        configVersion: CURRENT_CONFIG_VERSION,
        mode: 'daemon',
        serverUrl: 'wss://new.example',
        updateChannel: 'edge',
        persistence: 'systemd',
        port: 19999,
      })
    })
    it('accepts a pasted join code — takes its URL and fresh pair code', () => {
      saveConfig({ mode: 'daemon', serverUrl: 'wss://old.example', updateChannel: 'edge' })
      const token = encodeJoin({ v: 1, serverUrl: 'wss://new.example', pairCode: 'P9' })
      const res = applyServerUrl(token)
      expect(res).toMatchObject({ serverUrl: 'wss://new.example', pairCode: 'P9' })
      expect(loadConfig()).toEqual({
        configVersion: CURRENT_CONFIG_VERSION,
        mode: 'daemon',
        serverUrl: 'wss://new.example',
        pairCode: 'P9',
        updateChannel: 'edge',
      })
    })
    it('replaces the old workspace selector only when given the hosted join token', () => {
      saveConfig({ mode: 'daemon', serverUrl: 'wss://old.example', workspaceId: 'ws_old' })
      applyServerUrl('https://cloud.example')
      expect(loadConfig().workspaceId).toBe('ws_old')
      const token = encodeJoin({
        v: 1,
        serverUrl: 'wss://cloud.example',
        workspaceId: 'ws_hosted',
        pairCode: 'P9',
      })
      applyServerUrl(token)
      expect(loadConfig()).toMatchObject({
        serverUrl: 'wss://cloud.example',
        workspaceId: 'ws_hosted',
      })
    })
    it('refuses on a host box (mode all-in-one/server/unset) — that is `podium setup`', () => {
      saveConfig({ mode: 'all-in-one', publicUrl: 'https://box.ts.net' })
      expect(() => applyServerUrl('wss://new.example')).toThrow(/set-server only applies/)
      expect(loadConfig().publicUrl).toBe('https://box.ts.net') // untouched
    })
    it('rejects garbage that is neither a URL nor a join code, leaving config intact', () => {
      saveConfig({ mode: 'daemon', serverUrl: 'wss://old.example' })
      expect(() => applyServerUrl('not a url')).toThrow(/not a server URL or join code/)
      expect(loadConfig().serverUrl).toBe('wss://old.example')
    })
    it('does not warn about a quick-tunnel server: its podium-tunnel publishes each new URL', () => {
      // A server reached through a Cloudflare quick tunnel runs podium-tunnel, which records
      // every new URL with Podium Connect; a connected machine follows it (POD-5969).
      saveConfig({ mode: 'daemon', serverUrl: 'wss://old.example' })
      const res = applyServerUrl('wss://rand.trycloudflare.com')
      expect(res.warning).toBeUndefined()
    })
  })

  describe('consumePairCode (#19)', () => {
    it('drops the exact consumed code, preserving the rest of the config', () => {
      saveConfig({
        mode: 'daemon',
        serverUrl: 'wss://relay',
        pairCode: 'P1',
        persistence: 'systemd',
      })
      consumePairCode('P1')
      expect(loadConfig()).toEqual({
        configVersion: CURRENT_CONFIG_VERSION,
        mode: 'daemon',
        serverUrl: 'wss://relay',
        persistence: 'systemd',
      })
    })
    it('preserves unrecognized settings while durably consuming the acknowledged code', () => {
      saveConfig({ mode: 'client', serverUrl: 'wss://relay', pairCode: 'P1' })
      const path = join(dir, 'config.json')
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      writeFileSync(path, JSON.stringify({ ...raw, futurePolicy: { keep: true } }))
      consumePairCode('P1')
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
        configVersion: CURRENT_CONFIG_VERSION,
        mode: 'client',
        serverUrl: 'wss://relay',
        futurePolicy: { keep: true },
      })
    })
    it('sees a native replacement immediately even inside the live config cache window', () => {
      saveConfig({ mode: 'client', serverUrl: 'wss://relay', pairCode: 'OLD' })
      expect(loadConfig().pairCode).toBe('OLD')
      const path = join(dir, 'config.json')
      const replacement = {
        configVersion: CURRENT_CONFIG_VERSION,
        mode: 'client',
        serverUrl: 'wss://relay',
        pairCode: 'NEW',
        futurePolicy: true,
      }
      const bytes = JSON.stringify(replacement)
      writeFileSync(path, bytes)
      consumePairCode('OLD')
      expect(readFileSync(path, 'utf8')).toBe(bytes)
      expect(loadConfig().pairCode).toBe('NEW')
    })
    it('never drops a NEWER code written by a concurrent re-join', () => {
      saveConfig({ mode: 'daemon', serverUrl: 'wss://relay', pairCode: 'P2-newer' })
      consumePairCode('P1-old')
      expect(loadConfig().pairCode).toBe('P2-newer')
    })
  })

  describe('ephemeralTunnelWarning (#19)', () => {
    it('flags *.trycloudflare.com in any scheme', () => {
      expect(ephemeralTunnelWarning('https://a-b-c.trycloudflare.com')).toMatch(/quick tunnel/i)
      expect(ephemeralTunnelWarning('wss://a-b-c.trycloudflare.com')).toMatch(/quick tunnel/i)
    })
    it('names the supervised tunnel, and keeps the manual re-point for boxes without it (POD-4640)', () => {
      const warning = ephemeralTunnelWarning('https://a-b-c.trycloudflare.com')
      expect(warning).toContain('podium tunnel enable')
      expect(warning).toContain('podium set-server <new-url>')
    })
    it('does not flag stable hosts (incl. lookalike domains)', () => {
      expect(ephemeralTunnelWarning('https://box.ts.net')).toBeUndefined()
      expect(ephemeralTunnelWarning('https://nottrycloudflare.com')).toBeUndefined()
      expect(ephemeralTunnelWarning('garbage')).toBeUndefined()
    })
    it('applyJoin does not warn for a quick-tunnel join code (POD-5969)', () => {
      const token = encodeJoin({ v: 1, serverUrl: 'wss://x.trycloudflare.com', pairCode: 'P1' })
      expect(applyJoin(token).warning).toBeUndefined()
    })
  })

  describe('destructive re-setup over a corrupt config is refused (#21)', () => {
    it('every setup mutation throws and leaves the broken file for --repair', () => {
      const { writeFileSync, readFileSync } = require('node:fs')
      const configFile = join(dir, 'config.json')
      writeFileSync(configFile, '{not json')
      expect(() => applySetup({ publicUrl: 'https://box.ts.net' })).toThrow(/--repair/)
      expect(() =>
        applyJoin(encodeJoin({ v: 1, serverUrl: 'wss://relay', pairCode: 'P1' })),
      ).toThrow(/--repair/)
      expect(() => applyMode({ mode: 'server' })).toThrow(/--repair/)
      expect(applyLocalSetupDefault()).toBe('blocked')
      expect(() => applyServerUrl('wss://new.example')).toThrow(/--repair/)
      // The broken file is untouched — the operator's data is recoverable.
      expect(readFileSync(configFile, 'utf8')).toBe('{not json')
    })
  })

  it('getUpdateChannel defaults to stable when unset', () => {
    expect(getUpdateChannel()).toBe('stable')
  })
  it('setUpdateChannel persists and getUpdateChannel reflects it', () => {
    expect(setUpdateChannel('edge')).toBe('edge')
    expect(getUpdateChannel()).toBe('edge')
    expect(loadConfig().updateChannel).toBe('edge')
  })
  it('setUpdateChannel round-trips back to stable', () => {
    setUpdateChannel('edge')
    setUpdateChannel('stable')
    expect(getUpdateChannel()).toBe('stable')
    expect(loadConfig().updateChannel).toBe('stable')
  })
})

const priorStateDirForEnvTests = process.env.PODIUM_STATE_DIR!

describe('the deployment owns mode and public URL (PDM-26)', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-setup-env-'))
    process.env.PODIUM_STATE_DIR = dir
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    process.env.PODIUM_STATE_DIR = priorStateDirForEnvTests
    rmSync(dir, { recursive: true, force: true })
  })

  it('applySetup refuses when PODIUM_MODE is set', () => {
    vi.stubEnv('PODIUM_MODE', 'server')
    expect(() => applySetup({ publicUrl: 'https://a.example' })).toThrow(/PODIUM_MODE/)
  })

  it('applySetup refuses when PODIUM_PUBLIC_URL is set', () => {
    vi.stubEnv('PODIUM_PUBLIC_URL', 'https://a.example')
    expect(() => applySetup({ publicUrl: 'https://b.example' })).toThrow(/PODIUM_PUBLIC_URL/)
  })

  it('applyMode and applyJoin refuse under PODIUM_MODE, before they parse anything', () => {
    vi.stubEnv('PODIUM_MODE', 'server')
    expect(() => applyMode({ mode: 'all-in-one' })).toThrow(/PODIUM_MODE/)
    expect(() => applyJoin('not-even-a-token')).toThrow(/PODIUM_MODE/)
  })

  it('applyLocalSetupDefault is blocked under PODIUM_MODE — it must not contradict the env', () => {
    vi.stubEnv('PODIUM_MODE', 'server')
    expect(applyLocalSetupDefault()).toBe('blocked')
    expect(loadConfig().mode).toBeUndefined()
  })

  it('a SECOND, different public URL needs confirmation; the same URL is idempotent', () => {
    expect(applySetup({ publicUrl: 'https://a.example' }).publicUrl).toBe('https://a.example')
    expect(() => applySetup({ publicUrl: 'https://b.example' })).toThrow(
      /already set to https:\/\/a\.example/,
    )
    expect(applySetup({ publicUrl: 'https://a.example' }).publicUrl).toBe('https://a.example')
    expect(applySetup({ publicUrl: 'https://b.example', confirmUrlChange: true }).publicUrl).toBe(
      'https://b.example',
    )
  })

  describe('applyPublicUrl — a local program sets the server URL (POD-4640)', () => {
    const A = 'https://prairie-otter-lamp-nine.trycloudflare.com'
    const B = 'https://copper-hill-mango-seven.trycloudflare.com'

    it('records the URL on a host and keeps everything else', () => {
      saveConfig({ mode: 'server', networkOption: 'cloudflare-tunnel', port: 18787 })
      expect(applyPublicUrl(`${A}/`)).toEqual({ ok: true, publicUrl: A, changed: true })
      expect(loadConfig()).toMatchObject({
        mode: 'server',
        publicUrl: A,
        networkOption: 'cloudflare-tunnel',
        port: 18787,
      })
    })

    it('the same URL writes nothing', () => {
      saveConfig({ mode: 'all-in-one', publicUrl: A })
      expect(applyPublicUrl(A)).toEqual({ ok: true, publicUrl: A, changed: false })
    })

    it('replacing a different live URL needs the explicit confirmation', () => {
      saveConfig({ mode: 'all-in-one', publicUrl: A })
      expect(applyPublicUrl(B)).toMatchObject({ ok: false, reason: 'refused' })
      expect(loadConfig().publicUrl).toBe(A)
      expect(applyPublicUrl(B, { confirmUrlChange: true })).toEqual({
        ok: true,
        publicUrl: B,
        changed: true,
      })
    })

    it('refuses while PODIUM_PUBLIC_URL owns the URL, and says so', () => {
      saveConfig({ mode: 'all-in-one', publicUrl: A })
      vi.stubEnv('PODIUM_PUBLIC_URL', 'https://podium.example.com')
      expect(applyPublicUrl(B, { confirmUrlChange: true })).toMatchObject({
        ok: false,
        reason: 'refused',
        error: expect.stringContaining('PODIUM_PUBLIC_URL'),
      })
      expect(loadConfig().publicUrl).toBe(A)
    })

    it('never turns a daemon, a client or an unconfigured box into a host', () => {
      for (const config of [
        { mode: 'daemon' as const, serverUrl: 'wss://x' },
        { mode: 'client' as const, serverUrl: 'wss://x' },
        {},
      ]) {
        saveConfig(config)
        expect(applyPublicUrl(A, { confirmUrlChange: true })).toMatchObject({
          ok: false,
          reason: 'refused',
        })
        expect(loadConfig().publicUrl).toBeUndefined()
      }
    })

    it('a string that is not a URL is invalid, not refused', () => {
      saveConfig({ mode: 'server' })
      expect(applyPublicUrl('not a url')).toMatchObject({ ok: false, reason: 'invalid' })
    })
  })

  it('confirmUrlChange is a flag, never a config key', () => {
    applySetup({ publicUrl: 'https://a.example', confirmUrlChange: true })
    expect(loadConfig()).not.toHaveProperty('confirmUrlChange')
  })
})

/**
 * What a reachability command ASSUMES is already on the box. The pre-check exists because
 * the old flow handed an operator `tailscale funnel 18787` on a machine with no tailscale:
 * a copy-paste step whose only possible outcome was `command not found`.
 */
describe('networkOptionTool / commandExists', () => {
  it('names tailscale for both tailscale options, with the sign-in step they also need', () => {
    for (const opt of ['tailscale-funnel', 'tailscale-serve'] as const) {
      expect(networkOptionTool(opt)).toMatchObject({
        binary: 'tailscale',
        install: 'curl -fsSL https://tailscale.com/install.sh | sh',
        signIn: 'sudo tailscale up',
      })
    }
  })

  it('names cloudflared with the asset for THIS architecture, not a fixed one', () => {
    expect(networkOptionTool('cloudflare-tunnel', 'arm64')?.install).toContain(
      'cloudflared-linux-arm64',
    )
    expect(networkOptionTool('cloudflare-tunnel', 'x64')?.install).toContain(
      'cloudflared-linux-amd64',
    )
  })

  it('gives the docs and NO download command on an architecture with no published asset', () => {
    // A wrong URL is worse than no URL: it 404s after the operator has already run it.
    const tool = networkOptionTool('cloudflare-tunnel', 'riscv64')
    expect(tool?.install).toBeUndefined()
    expect(tool?.docs).toContain('cloudflare.com')
  })

  it('has no tool for a manual reverse proxy — we hand out no command there', () => {
    expect(networkOptionTool('manual')).toBeUndefined()
  })

  it('commandExists finds an executable on the supplied PATH and ignores a non-executable one', () => {
    const bin = mkdtempSync(join(tmpdir(), 'podium-path-'))
    try {
      writeFileSync(join(bin, 'tailscale'), '#!/bin/sh\n')
      chmodSync(join(bin, 'tailscale'), 0o755)
      writeFileSync(join(bin, 'cloudflared'), 'not executable')
      chmodSync(join(bin, 'cloudflared'), 0o644)
      expect(commandExists('tailscale', { PATH: bin })).toBe(true)
      expect(commandExists('cloudflared', { PATH: bin })).toBe(false)
      expect(commandExists('nothing-here', { PATH: bin })).toBe(false)
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('commandExists answers false rather than throwing on an empty or absent PATH', () => {
    expect(commandExists('tailscale', {})).toBe(false)
    expect(commandExists('tailscale', { PATH: '' })).toBe(false)
  })
})
