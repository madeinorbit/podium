import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createStatusObserver, createStatusScanner, type StatusRecord } from './osc-status.js'

const osc = (body: string, end = '\x1b\\') => `\x1b]7501;${body}${end}`
const b64 = (value: string) => Buffer.from(value).toString('base64')

describe('OSC 7501 scanner', () => {
  it('handles every split, both terminators, unrelated OSCs, queries and replies', () => {
    const input = [
      'plain\x1b]2;state=working\x07',
      osc('?'),
      osc('?:states=idle,working,done,blocked,error:kinds=permission,question,auth'),
      osc('state=blocked:id=a/b:kind=auth:app=cli:msg=YQ:title=4pyT', '\x07'),
      osc('state=clear:id=a'),
      osc('state=idle'),
    ].join('')
    for (let cut = 0; cut <= input.length; cut++) {
      const s = createStatusScanner()
      expect([...s.push(input.slice(0, cut)), ...s.push(input.slice(cut))]).toEqual([
        { id: 'a/b', state: 'blocked', app: 'cli', kind: 'auth', msg: 'a', title: '✓' },
        { id: 'a', state: 'clear' },
        { id: '', state: 'idle' },
      ])
    }
  })

  it('keeps only valid fields, last key wins and only blocked has a kind', () => {
    const s = createStatusScanner()
    expect(
      s.push(osc(' state = idle :bad:state=error:kind=auth:future=key:app=not/valid:msg=')),
    ).toEqual([{ id: '', state: 'error', msg: '' }])
    expect(s.push(osc('state=blocked:kind=other'))).toEqual([{ id: '', state: 'blocked' }])
    expect(s.push(osc('state=working:kind=permission:id=.+_-/Task1'))).toEqual([
      { id: '.+_-/Task1', state: 'working' },
    ])
  })

  it('rejects bad base64, UTF-8, controls, unknown states and field overflows as a whole', () => {
    const s = createStatusScanner()
    for (const field of [
      'msg=!!!',
      'title=A',
      'msg=YQ=',
      'msg=YR==',
      'msg=YQ===',
      'msg=YQ==YQ==',
      'msg=/w==',
      'msg=AA',
      'msg=Cg==',
      'msg=fw',
      'title=woA=',
      'msg=wp8=',
      'id=',
      'id=a//b',
      'id=a/b/c/d/e/f/g/h/i',
      'id=x!',
      'id=/a',
      'id=a/',
      `id=${'x'.repeat(33)}`,
      `id=${(`${'x'.repeat(31)}/`).repeat(4)}x`,
      `app=${'a'.repeat(33)}`,
      `${'k'.repeat(17)}=x`,
      `title=${b64('a'.repeat(193))}`,
      `msg=${b64('a'.repeat(2049))}`,
      `msg=${b64('a'.repeat(2050))}:msg=YQ==`,
    ]) {
      expect(s.push(osc(`state=clear:${field}`)), field).toEqual([])
    }
    expect(s.push(osc('state=unknown') + osc('app=cli') + osc('state=idle', '\x18'))).toEqual([])
    const msg = 'a'.repeat(2048)
    const title = '✓'.repeat(64)
    expect(s.push(osc(`state=done:msg=${b64(msg)}:title=${b64(title)}`))).toEqual([
      { id: '', state: 'done', msg, title },
    ])
  })

  it('includes the introducer and terminator in the 4096 byte limit and recovers after overflow', () => {
    for (const end of ['\x07', '\x1b\\']) {
      const s = createStatusScanner()
      const start = 'state=done:future='
      const exact = start + 'a'.repeat(4096 - osc(start, end).length)
      expect(s.push(osc(exact, end))).toEqual([{ id: '', state: 'done' }])
      expect(s.push(osc(`${exact}a`, end))).toEqual([])
      expect(s.push(osc(`${exact.slice(0, -1)}é`, end))).toEqual([])
      expect(s.push(osc('state=working', '') + 'x'.repeat(100_000))).toEqual([])
      expect(s.push(osc('state=idle', '') + osc('state=done'))).toEqual([{ id: '', state: 'done' }])
    }
  })

  it('reads recorded permission and background task reports in order', () => {
    const input = [
      `state=blocked:app=claude-code:kind=permission:msg=${b64('trust this folder')}`,
      'state=clear',
      'state=idle:app=claude-code',
      'state=working:app=claude-code',
      `state=working:app=claude-code:id=task1:title=${b64('Sleep for 7 seconds in background')}`,
      `state=working:app=claude-code:msg=${b64('1 shell still running')}`,
      'state=clear:id=task1',
      'state=done:app=claude-code',
    ]
    const s = createStatusScanner()
    const out = input.flatMap((raw) => s.push(osc(raw)))
    expect(out.map((r) => r.state)).toEqual([
      'blocked',
      'clear',
      'idle',
      'working',
      'working',
      'working',
      'clear',
      'done',
    ])
    expect(out[0]).toMatchObject({ kind: 'permission', msg: 'trust this folder' })
    expect(out[4]).toMatchObject({ id: 'task1', title: 'Sleep for 7 seconds in background' })
    expect(out[5]?.msg).toBe('1 shell still running')
  })

  const recordings = fileURLToPath(
    new URL('../../harness/src/adapters/claude-code/__fixtures__/status/', import.meta.url),
  )
  it('accepts raw OSC reports in the terminal status recordings', () => {
    let count = 0
    for (const path of readdirSync(recordings).filter((file) => file.endsWith('.json'))) {
      const fixture = JSON.parse(readFileSync(join(recordings, path), 'utf8'))
      if (fixture.mode !== 'terminal') continue
      const scanner = createStatusScanner()
      for (const entry of fixture.entries) {
        if (entry.from !== 'osc' || entry.raw === '?') continue
        const raw: string = entry.raw
        const records = scanner.push(osc(raw))
        expect(records, path).toHaveLength(1)
        expect(records[0], path).toMatchObject({
          state: raw.match(/(?:^|:)state=([^:]+)/)?.[1],
          id: raw.match(/(?:^|:)id=([^:]+)/)?.[1] ?? '',
        })
        count++
      }
    }
    expect(count).toBeGreaterThan(0)
  })
})

describe('host status observer', () => {
  function observe() {
    const observer = createStatusObserver()
    const seen: StatusRecord[] = []
    const off = observer.subscribe((record) => seen.push(record))
    const data = (body: string) => observer.feed(Buffer.from(body), false)
    const snapshot = () => {
      const current: StatusRecord[] = []
      observer.subscribe((record) => current.push(record))()
      return current
    }
    return { observer, seen, off, data, snapshot }
  }

  it('replaces records, resolves the nearest app and clears only a subtree', () => {
    const { data, seen, snapshot, off } = observe()
    data(
      osc('state=idle:app=one') +
        osc('state=working:id=a:app=two') +
        osc('state=blocked:id=a/b:kind=auth'),
    )
    expect(seen.at(-1)).toEqual({ id: 'a/b', state: 'blocked', kind: 'auth', app: 'two' })
    data(osc('state=done:id=a') + osc('state=working:id=aa'))
    expect(snapshot().find((r) => r.id === 'a/b')?.app).toBe('one')
    data(osc('state=clear:id=a'))
    expect(seen.slice(-2)).toEqual([
      { id: 'a/b', state: 'clear' },
      { id: 'a', state: 'clear' },
    ])
    expect(snapshot().map((r) => r.id)).toEqual(['', 'aa'])
    off()
    data(osc('state=clear'))
    expect(seen.at(-1)?.id).toBe('a')
    expect(snapshot()).toEqual([])
  })

  it('announces working and blocked removals at a prompt, children first, but stays silent at exit', () => {
    const { data, seen, snapshot, observer } = observe()
    data(osc('state=idle') + osc('state=done:id=d') + osc('state=error:id=e'))
    const saved = snapshot()
    for (const exit of [false, true]) {
      data(osc('state=working:id=w') + osc('state=blocked:id=w/b'))
      expect(snapshot()).toHaveLength(5)
      seen.length = 0
      if (exit) observer.exit()
      else data('\x1b]133;A;cl=line\x07\x1b]133;A\x07')
      expect(seen).toEqual(
        exit
          ? []
          : [
              { id: 'w/b', state: 'clear' },
              { id: 'w', state: 'clear' },
            ],
      )
      expect(snapshot()).toEqual(saved)
    }
  })

  it('reports every record removed by RIS exactly once, children before parents', () => {
    const { data, seen, snapshot } = observe()
    data(osc('state=done') + osc('state=error:id=a') + osc('state=idle:id=a/b'))
    seen.length = 0
    data('\x1bc\x1bc')
    expect(seen).toEqual([
      { id: 'a/b', state: 'clear' },
      { id: 'a', state: 'clear' },
      { id: '', state: 'clear' },
    ])
    expect(snapshot()).toEqual([])
  })

  it('clears only missing records after a complete picture and stays silent on equal pictures', () => {
    const { observer, data, seen } = observe()
    const picture = (body: string) => observer.feed(Buffer.from(`\x1bc${body}`), true)
    const root = osc('state=working')
    const branch = osc('state=working:id=a') + osc('state=blocked:id=a/b')
    const child = osc('state=blocked:id=other')
    data(root + branch + child)
    seen.length = 0
    picture(root + branch + child)
    expect(seen).toEqual([])
    // The picture can start by resetting or replacing a still-present record.
    picture(osc('state=done') + root + branch)
    expect(seen).toEqual([{ id: 'other', state: 'clear' }])
    seen.length = 0
    picture(root + branch)
    expect(seen).toEqual([])
    picture(osc('state=idle'))
    expect(seen).toEqual([
      { id: 'a/b', state: 'clear' },
      { id: 'a', state: 'clear' },
      { id: '', state: 'idle' },
    ])
  })

  it('keeps 256 records, evicting the least recently updated', () => {
    const { data, seen, snapshot } = observe()
    for (let i = 0; i < 256; i++) data(osc(`state=idle:id=${i}`))
    data(osc('state=idle:id=0') + osc('state=done:id=new'))
    const ids = snapshot().map((r) => r.id)
    expect(ids).toHaveLength(256)
    expect(ids).toContain('0')
    expect(ids).not.toContain('1')
    expect(seen.slice(-2)).toEqual([
      { id: '1', state: 'clear' },
      { id: 'new', state: 'done' },
    ])
  })

  it('deduplicates pictures and continues their unfinished sequence in DATA', () => {
    const { observer, data, seen } = observe()
    const first = osc('state=working')
    const partial = '\x1b]7501;state=blo'
    data(partial)
    observer.gap()
    data('cked\x07')
    expect(seen).toEqual([])
    data(first + partial)
    observer.feed(Buffer.from(`\x1bc${first}${partial}`), true)
    data('cked:kind=question\x07')
    observer.feed(Buffer.from(`\x1bc${osc('state=blocked:kind=question')}`), true)
    expect(seen).toEqual([
      { id: '', state: 'working' },
      { id: '', state: 'blocked', kind: 'question' },
    ])
  })
})
