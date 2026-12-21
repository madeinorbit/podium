import { describe, expect, it } from 'vitest'
import { clientLogFile, fleetLogFile, logFileKey, workspaceLogFolder } from './forwarded-log-files'

describe('the forwarded log files of a workspace (POD-8104)', () => {
  it('files a machine and a client origin in the folder of their workspace', () => {
    expect(fleetLogFile('local', 'Workstation')).toBe('fleet/local/workstation.ndjson')
    expect(fleetLogFile('ws_2abc', 'workstation')).toBe('fleet/ws_2abc/workstation.ndjson')
    expect(clientLogFile('ws_2abc', 'web-m1')).toBe('clients/ws_2abc/web-m1.ndjson')
  })

  it('keeps two ids that differ only in case in two folders', () => {
    expect(workspaceLogFolder('ws_A')).not.toBe(workspaceLogFolder('ws_a'))
  })

  it('cannot be walked out of its folder by an id', () => {
    expect(workspaceLogFolder('../../etc')).toBe('etc')
    expect(workspaceLogFolder('a/b')).toBe('a_b')
    expect(workspaceLogFolder('')).toBe('unknown')
    expect(logFileKey('../../etc/passwd')).toBe('etc_passwd')
    expect(fleetLogFile('..', '..')).toBe('fleet/unknown/unknown.ndjson')
  })
})
