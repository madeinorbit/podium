import { describe, expect, it } from 'vitest'
import { machineUploadUrl } from './daemon-host-config'

describe('machineUploadUrl', () => {
  const path = '/machine-upload/chat-body/s1/abc'

  it('names the workspace the link serves now, not the one the daemon started with (POD-9045)', () => {
    // Joined to a self-hosted server, then moved to Podium Cloud by the endpoint commit.
    const url = machineUploadUrl(
      path,
      { serverUrl: 'wss://cloud.example', workspaceId: 'ws_hosted' },
      { serverUrl: 'ws://server:18787', workspaceId: undefined },
    )
    expect(url).toBe('https://cloud.example/machine-upload/chat-body/s1/abc?workspace=ws_hosted')
  })

  it("uses the start's server and workspace before the link exists", () => {
    expect(
      machineUploadUrl(path, undefined, { serverUrl: 'ws://server:18787', workspaceId: undefined }),
    ).toBe('http://server:18787/machine-upload/chat-body/s1/abc')
  })
})
