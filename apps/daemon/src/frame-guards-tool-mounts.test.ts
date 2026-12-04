/**
 * A frame that carries tool mounts is never logged (POD-7776, criterion 5): a mount's headers
 * hold the session tool token. The one frame type that carries mounts, the `sessionStartMaterial`
 * answer (every start is a session.run command, POD-7758), is a secret carrier; a malformed one is warned about by its
 * type and failing paths only, never by its fields.
 */
import { describe, expect, it, vi } from 'vitest'
import type { DaemonContext } from './control/context'
import { createFrameGuard } from './frame-guards'

const CANARY = 'session-token-canary-7776'
const MOUNT = {
  // Not a mount name: the frame fails to parse at the mount.
  name: 'Not A Name',
  url: 'http://127.0.0.1:4100/mcp',
  headers: { 'x-podium-mcp-session': CANARY },
}

describe('a malformed frame carrying tool mounts', () => {
  for (const frame of [
    { type: 'sessionStartMaterial', requestId: 'r1', ok: true, toolMounts: [MOUNT] },
  ]) {
    it(`is warned about by its type only: ${frame.type}`, () => {
      const warn = vi.fn()
      const ctx = { send: vi.fn() } as unknown as DaemonContext
      const guard = createFrameGuard(ctx, { warn })
      guard.receive(Buffer.from(JSON.stringify(frame)))
      expect(warn).toHaveBeenCalledTimes(1)
      const [message, fields] = warn.mock.calls[0] ?? []
      expect(message).toBe('dropped a malformed control frame')
      expect(fields).toMatchObject({ direction: 'inbound', type: frame.type })
      expect(fields).not.toHaveProperty('err')
      expect(JSON.stringify(warn.mock.calls)).not.toContain(CANARY)
      expect(JSON.stringify((ctx.send as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(
        CANARY,
      )
    })
  }
})
