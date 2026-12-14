import { spawnSync } from 'node:child_process'
import { installerUrls } from '@podium/runtime/installer'
import { decodeJoin } from '@podium/runtime/join'
import { describe, expect, it } from 'vitest'
import { buildJoinCommand } from './machines-join'

describe('buildJoinCommand', () => {
  it('uses only the deployment matching installer when supplied', () => {
    const line = buildJoinCommand({
      publicUrl: 'https://podium.example',
      pairCode: 'AB12',
      workspaceId: 'ws_hosted',
      installerUrl: 'https://podium.example/updates/daemon/install.sh',
    })
    expect(line).toContain('"https://podium.example/updates/daemon/install.sh" --channel stable')
    for (const publicInstaller of installerUrls('stable'))
      expect(line).not.toContain(publicInstaller)
    expect(spawnSync('sh', ['-n', '-c', line]).status).toBe(0)
  })
  it('embeds a wss serverUrl + pair code in a decodable token', () => {
    const line = buildJoinCommand({
      publicUrl: 'https://box.ts.net',
      pairCode: 'AB12',
      name: 'vps',
    })
    expect(line).toContain(
      `"${installerUrls('stable').join(' ')}" --channel stable --agents codex,claude-code,grok --managed --join `,
    )
    expect(line).toContain('apt-get install -y --no-install-recommends ca-certificates curl')
    expect(line).toContain('apk add --no-cache ca-certificates curl')
    expect(line).toContain('podium-install.$$')
    const marker = '--join '
    const token = line.slice(line.indexOf(marker) + marker.length).trim()
    expect(decodeJoin(token)).toEqual({
      v: 1,
      serverUrl: 'wss://box.ts.net',
      pairCode: 'AB12',
      name: 'vps',
    })
  })

  it('encodes shared mode in both the command and token', () => {
    const line = buildJoinCommand({
      publicUrl: 'https://box.ts.net',
      pairCode: 'AB12',
      podiumManaged: false,
    })
    expect(line).toContain('--agents codex,claude-code,grok --shared --join ')
    const marker = '--join '
    const token = line.slice(line.indexOf(marker) + marker.length).trim()
    expect(decodeJoin(token).podiumManaged).toBe(false)
  })

  it('throws when no publicUrl is configured yet', () => {
    expect(() => buildJoinCommand({ publicUrl: undefined, pairCode: 'AB12' })).toThrow()
  })

  it('uses and persists the edge release train when the server runs edge', () => {
    const line = buildJoinCommand({
      publicUrl: 'https://box.ts.net',
      pairCode: 'AB12',
      channel: 'edge',
    })
    expect(line).toContain(
      `"${installerUrls('edge').join(' ')}" --channel edge --agents codex,claude-code,grok --managed --join `,
    )
  })

  // The whole value of the join command is that it is PASTED. A server running a hand-cut dev
  // build used to hand out an `edge` command, so the operator either installed the wrong train
  // or edited the line by hand — and an edited paste is the one that goes wrong [POD-3274].
  it('hands out the dev train when the server runs dev', () => {
    const line = buildJoinCommand({
      publicUrl: 'https://box.ts.net',
      pairCode: 'AB12',
      channel: 'dev',
    })
    expect(line).toContain(
      `"${installerUrls('dev').join(' ')}" --channel dev --agents codex,claude-code,grok --managed --join `,
    )
  })

  it('produces valid POSIX shell syntax', () => {
    const line = buildJoinCommand({
      publicUrl: 'https://box.ts.net',
      pairCode: 'AB12',
      channel: 'edge',
    })

    const parsed = spawnSync('sh', ['-n', '-c', line], { encoding: 'utf8' })
    expect(parsed.stderr).toBe('')
    expect(parsed.status).toBe(0)
  })
  it('embeds the stable workspace target for hosted pairing', () => {
    const line = buildJoinCommand({
      publicUrl: 'https://box.ts.net',
      pairCode: 'AB12',
      workspaceId: 'ws_hosted',
    })
    const marker = '--join '
    const token = line.slice(line.indexOf(marker) + marker.length).trim()
    expect(decodeJoin(token)).toMatchObject({
      serverUrl: 'wss://box.ts.net',
      pairCode: 'AB12',
      workspaceId: 'ws_hosted',
    })
  })
})
