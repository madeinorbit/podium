import { TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { ControlMessage, DaemonMessage } from './daemon'
import { DirListRequestMessage, DirListResultMessage } from './messages'
import {
  MACHINE_COMMAND_FILE_CHUNK_BYTES,
  MachineCommandFileDataMessage,
  MachineCommandFileReadMessage,
  MachineCommandFileWriteMessage,
  MachineCommandFileWrittenMessage,
} from './messages/machine-command-files'
import { FileWriteCommandBody, MACHINE_COMMAND_KINDS } from './messages/machine-commands'
import { MACHINE_QUERY_KINDS } from './messages/machine-queries'
import { CONTROL_PLANE_CLASS, DAEMON_PLANE_CLASS } from './messages/message-class'

describe('file RPC messages', () => {
  it('declares file.read with server-supplied sandbox fields', () => {
    expect(
      MACHINE_QUERY_KINDS.fileRead.request.parse({
        sessionId: 's1',
        path: '/repo/a.ts',
        cwd: '/repo',
        knownPath: false,
      }),
    ).toMatchObject({ cwd: '/repo', knownPath: false })
    expect(
      MACHINE_QUERY_KINDS.fileRead.answer.parse({
        ok: true,
        path: '/repo/a.ts',
        content: 'hi',
        baseHash: '123:2',
      }),
    ).toMatchObject({ content: 'hi' })
  })

  it('a save is the machine command file.write, whose body holds no text (POD-8060)', () => {
    expect(MACHINE_COMMAND_KINDS).toContain('file.write')
    const body = FileWriteCommandBody.parse({
      cwd: '/repo',
      repoRoot: '/repo',
      path: '/repo/a.ts',
      baseHash: '1:1',
      size: 1,
      content: 'x',
    })
    expect(body).toEqual({
      cwd: '/repo',
      repoRoot: '/repo',
      path: '/repo/a.ts',
      baseHash: '1:1',
      size: 1,
    })
  })

  it('TranscriptItem accepts optional toolPaths', () => {
    const item = TranscriptItem.parse({
      id: '1',
      role: 'tool',
      text: '',
      toolPaths: ['/repo/a.ts'],
    })
    expect(item.toolPaths).toEqual(['/repo/a.ts'])
  })
})

describe('command file frames (POD-8060)', () => {
  it('a read goes daemon to server, its chunk or refusal server to daemon', () => {
    const read = {
      type: 'machineCommandFileRead',
      requestId: 'r1',
      commandId: 'effect:eff_1',
      name: 'text',
      offset: 0,
      length: MACHINE_COMMAND_FILE_CHUNK_BYTES,
    }
    expect(DaemonMessage.parse(read)).toEqual(MachineCommandFileReadMessage.parse(read))
    expect(
      MachineCommandFileReadMessage.safeParse({
        ...read,
        length: MACHINE_COMMAND_FILE_CHUNK_BYTES + 1,
      }).success,
    ).toBe(false)
    expect(MachineCommandFileReadMessage.safeParse({ ...read, name: '../x' }).success).toBe(false)
    const data = {
      type: 'machineCommandFileData',
      requestId: 'r1',
      ok: true,
      size: 1,
      sha256: 'a'.repeat(64),
      dataBase64: 'eA==',
    }
    expect(ControlMessage.parse(data)).toEqual(MachineCommandFileDataMessage.parse(data))
    const refused = {
      type: 'machineCommandFileData',
      requestId: 'r1',
      ok: false,
      reason: 'not-yours',
    }
    expect(ControlMessage.parse(refused)).toMatchObject({ ok: false, reason: 'not-yours' })
    expect(
      MachineCommandFileDataMessage.safeParse({ ...refused, reason: 'something-else' }).success,
    ).toBe(false)
  })

  it('parses bounded write parts and every write refusal without a capability', () => {
    const frame = {
      type: 'machineCommandFileWrite',
      requestId: 'w1',
      commandId: 'c1',
      name: 'bundle',
      generation: 1,
      restart: true,
      part: 0,
      dataBase64: 'eA==',
      partSha256: 'a'.repeat(64),
      last: true,
      fileSize: 1,
    }
    expect(DaemonMessage.parse(frame)).toEqual(MachineCommandFileWriteMessage.parse(frame))
    expect(MachineCommandFileWriteMessage.safeParse({ ...frame, part: -1 }).success).toBe(false)
    expect(MachineCommandFileWriteMessage.safeParse({ ...frame, name: '../file' }).success).toBe(
      false,
    )
    expect(MachineCommandFileWriteMessage.safeParse({ ...frame, generation: 0 }).success).toBe(
      false,
    )
    expect(
      MachineCommandFileWriteMessage.safeParse({
        ...frame,
        dataBase64: 'A'.repeat(2 * MACHINE_COMMAND_FILE_CHUNK_BYTES),
      }).success,
    ).toBe(false)
    const answer = {
      type: 'machineCommandFileWritten',
      requestId: 'w1',
      ok: true,
      generation: 1,
      parts: 1,
    }
    expect(ControlMessage.parse(answer)).toEqual(MachineCommandFileWrittenMessage.parse(answer))
    for (const reason of [
      'not-yours',
      'not-declared',
      'command-ended',
      'cancel-requested',
      'too-large',
      'bad-part',
      'stale-generation',
    ]) {
      expect(
        ControlMessage.parse({
          type: 'machineCommandFileWritten',
          requestId: 'w1',
          ok: false,
          reason,
        }),
      ).toMatchObject({ reason })
    }
  })

  it('the old file save request and result are gone', () => {
    // Every frame type is in these tables (they are exhaustive over the unions).
    const types = [...Object.keys(CONTROL_PLANE_CLASS), ...Object.keys(DAEMON_PLANE_CLASS)]
    expect(types).toContain('machineCommandFileRead')
    expect(types.filter((type) => type.startsWith('fileWrite'))).toEqual([])
  })
})

describe('dir list messages', () => {
  it('parses a dirListRequest in ControlMessage', () => {
    const msg = { type: 'dirListRequest', requestId: 'dl1', root: '/w', path: '/w/src' }
    expect(DirListRequestMessage.parse(msg).path).toBe('/w/src')
    expect(ControlMessage.parse(msg).type).toBe('dirListRequest')
  })

  it('parses a dirListResult carrying entries in DaemonMessage', () => {
    const msg = {
      type: 'dirListResult',
      requestId: 'dl1',
      ok: true,
      path: '/w/src',
      entries: [
        { name: 'lib', isDir: true },
        { name: 'index.ts', isDir: false },
      ],
    }
    expect(DirListResultMessage.parse(msg).entries).toHaveLength(2)
    expect(DaemonMessage.parse(msg).type).toBe('dirListResult')
  })
})
