import { TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { ControlMessage, DaemonMessage } from './daemon'
import {
  DirListRequestMessage,
  DirListResultMessage,
  FileWriteRequestMessage,
  FileWriteResultMessage,
} from './messages'
import { MACHINE_QUERY_KINDS } from './messages/machine-queries'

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

  it('parses a fileWriteRequest and a conflict result', () => {
    expect(
      FileWriteRequestMessage.parse({
        type: 'fileWriteRequest',
        requestId: 'fw1',
        cwd: '/repo',
        path: '/repo/a.ts',
        content: 'x',
        baseHash: '1:1',
      }).type,
    ).toBe('fileWriteRequest')
    expect(
      FileWriteResultMessage.parse({
        type: 'fileWriteResult',
        requestId: 'fw1',
        ok: false,
        conflict: true,
      }).conflict,
    ).toBe(true)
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
