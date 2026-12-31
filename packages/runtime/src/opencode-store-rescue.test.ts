import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { rescueOpencodeStores } from './opencode-store-rescue'
import { PARENT_HANDOVER_DEADLINE_ENV, rescueOpencodeStoresAtStart } from './parent-process'
import { openDatabase } from './sqlite'
import { describeGateFailure } from './update-failure'
import { activatePreparedBundle, pruneOldBundle, restoreOldBundle } from './update-install'

/**
 * The outgoing side of an update is always the PREVIOUS release, so these tests do its two
 * renames and its recursive delete by hand: they are what 0.3.1 and 0.4.0 really run.
 */
let home: string
let program: string
let old: string
let stores: string

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'podium-store-rescue-')))
  program = join(home, '.local/share/podium')
  old = `${program}.old`
  stores = join(home, '.local/share/podium-opencode')
  bundle(program, '0.4.0')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function bundle(dir: string, version: string): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'VERSION'), version)
  return dir
}
function store(dir: string, name: string, text: string): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), text)
  return join(dir, name)
}
/** What 0.4.0 does with a verified bundle. */
function oldReleaseSwaps(version = '0.5.0'): void {
  rmSync(old, { recursive: true, force: true })
  renameSync(program, old)
  bundle(program, version)
}
/** What 0.4.0 does the moment the new version is healthy. */
const oldReleasePrunes = (): void => rmSync(old, { recursive: true, force: true })
const read = (...path: string[]): string => readFileSync(join(...path), 'utf8')

describe('rescueOpencodeStores', () => {
  it('has moved every store out before the outgoing release deletes the old program', () => {
    store(join(program, 'opencode'), 'a.db', 'A')
    store(join(program, 'opencode'), 'a.db-wal', 'A wal')
    store(join(program, 'opencode'), 'a.db-shm', 'A shm')
    store(join(program, 'opencode'), 'b.db', 'B')
    oldReleaseSwaps()
    rescueOpencodeStores(program, home)
    oldReleasePrunes()
    expect(readdirSync(stores).sort()).toEqual(['a.db', 'a.db-shm', 'a.db-wal', 'b.db'])
    expect(read(stores, 'a.db') + read(stores, 'a.db-wal') + read(stores, 'b.db')).toBe('AA walB')
  })

  it('leaves the old path working: for the new program and for a rollback to the old one', () => {
    store(join(program, 'opencode'), 'a.db', 'A')
    oldReleaseSwaps()
    rescueOpencodeStores(program, home)
    expect(read(program, 'opencode/a.db')).toBe('A')
    // restoreOldBundle of 0.4.0, then a conversation made on 0.4.0, then the next update.
    rmSync(program, { recursive: true, force: true })
    renameSync(old, program)
    expect(read(program, 'opencode/a.db')).toBe('A')
    store(join(program, 'opencode'), 'c.db', 'C')
    oldReleaseSwaps('0.5.1')
    rescueOpencodeStores(program, home)
    oldReleasePrunes()
    expect(readdirSync(stores).sort()).toEqual(['a.db', 'c.db'])
    expect(read(program, 'opencode/c.db')).toBe('C')
  })

  it('takes a store the still running old daemon made inside the new program', () => {
    store(join(program, 'opencode'), 'a.db', 'A')
    oldReleaseSwaps()
    store(join(program, 'opencode'), 'late.db', 'late')
    rescueOpencodeStores(program, home)
    expect(readdirSync(stores).sort()).toEqual(['a.db', 'late.db'])
    expect(lstatSync(join(program, 'opencode')).isSymbolicLink()).toBe(true)
  })

  it('never overwrites a store that is already there, and keeps the other one beside it', () => {
    store(stores, 'a.db', 'in use')
    store(join(program, 'opencode'), 'a.db', 'older')
    store(join(program, 'opencode'), 'a.db-wal', 'older wal')
    oldReleaseSwaps()
    rescueOpencodeStores(program, home)
    oldReleasePrunes()
    expect(read(stores, 'a.db')).toBe('in use')
    expect(existsSync(join(stores, 'a.db-wal'))).toBe(false)
    expect(read(stores, 'a.from-install-1.db')).toBe('older')
    expect(read(stores, 'a.from-install-1.db-wal')).toBe('older wal')
  })

  it('finishes a run that was cut off in the middle', () => {
    // a.db had arrived; of b only the write ahead log had, and not whole.
    const moving = join(old, 'opencode.moving')
    store(moving, 'a.db', 'A')
    store(moving, 'a.db.to', `${store(stores, 'a.db', 'A')}\n`)
    store(moving, 'b.db', 'B')
    store(moving, 'b.db-wal', 'B wal')
    store(stores, 'b.db-wal', 'half')
    store(moving, 'b.db.to', `${join(stores, 'b.db')}\n`)
    // The note for c had not been written whole.
    store(moving, 'c.db', 'C')
    store(moving, 'c.db.to', join(stores, 'c'))
    rescueOpencodeStores(program, home)
    expect(readdirSync(stores).sort()).toEqual(['a.db', 'b.db', 'b.db-wal', 'c.db'])
    expect(read(stores, 'a.db') + read(stores, 'b.db') + read(stores, 'b.db-wal')).toBe('ABB wal')
    expect(readdirSync(old).sort()).toEqual(['opencode'])
  })

  it('leaves the links that a run cut off at its very end had not left', () => {
    store(stores, 'a.db', 'A')
    store(join(old, 'opencode.done'), 'a.db', 'A')
    rescueOpencodeStores(program, home)
    expect(read(old, 'opencode/a.db') + read(program, 'opencode/a.db')).toBe('AA')
    expect(readdirSync(stores)).toEqual(['a.db'])
  })

  it('counts as failed when only some could be moved, and the next try takes them all', () => {
    // The name of the third leaves no room for the note about it.
    const third = `c${'c'.repeat(249)}.db`
    for (const name of ['a.db', 'b.db', third, 'd.db', 'e.db'])
      store(join(program, 'opencode'), name, name)
    store(join(program, 'opencode'), 'a.db-wal', 'A wal')
    oldReleaseSwaps()
    expect(() => rescueOpencodeStores(program, home)).toThrow(/update again/)
    // 0.4.0 is put back and finds every conversation where it left it; one of them goes on.
    expect(readdirSync(stores)).toEqual([])
    expect(readdirSync(join(old, 'opencode')).sort()).toEqual(
      ['a.db', 'a.db-wal', 'b.db', third, 'd.db', 'e.db'].sort(),
    )
    writeFileSync(join(old, 'opencode/a.db-wal'), 'A wal, longer')
    renameSync(join(old, 'opencode', third), join(old, 'opencode/c.db'))
    rescueOpencodeStores(program, home)
    expect(lstatSync(join(old, 'opencode')).isSymbolicLink()).toBe(true)
    oldReleasePrunes()
    expect(readdirSync(stores).sort()).toEqual([
      'a.db',
      'a.db-wal',
      'b.db',
      'c.db',
      'd.db',
      'e.db',
    ])
    expect(read(stores, 'a.db-wal')).toBe('A wal, longer')
  })

  it('leaves a link for the folder that is done when the other one fails', () => {
    store(join(old, 'opencode'), 'a.db', 'A')
    store(join(program, 'opencode'), `b${'b'.repeat(249)}.db`, 'B')
    expect(() => rescueOpencodeStores(program, home)).toThrow()
    expect(read(old, 'opencode/a.db')).toBe('A')
    expect(readdirSync(join(program, 'opencode'))).toHaveLength(1)
  })

  it('drops a write ahead log whose store already left, instead of putting it beside that store', () => {
    store(join(old, 'opencode.moving'), 'a.db-wal', 'stale')
    store(stores, 'a.db', 'A')
    rescueOpencodeStores(program, home)
    expect(readdirSync(stores)).toEqual(['a.db'])
  })

  // The program folder may be a link to another disk, where files can only be copied.
  const otherDisk = '/dev/shm'
  it.skipIf(!existsSync(otherDisk) || statSync(otherDisk).dev === statSync(tmpdir()).dev)(
    'copies a store whole when the program is on another filesystem',
    () => {
      const root = mkdtempSync(join(otherDisk, 'podium-store-rescue-'))
      try {
        const far = join(root, 'podium')
        bundle(far, '0.5.0')
        store(join(`${far}.old`, 'opencode'), 'a.db', 'A')
        store(join(`${far}.old`, 'opencode'), 'a.db-wal', 'A wal')
        store(join(`${far}.old`, 'opencode'), 'a.db-shm', 'an index that is rebuilt')
        // One damaged file must not stop this update, and the next one, for ever.
        chmodSync(store(join(`${far}.old`, 'opencode'), 'bad.db', 'unreadable'), 0o000)
        store(join(`${far}.old`, 'opencode'), 'bad.db-wal', 'its wal')
        rescueOpencodeStores(far, home)
        rmSync(`${far}.old`, { recursive: true })
        expect(readdirSync(stores).sort()).toEqual(['a.db', 'a.db-wal'])
        const aside = `${far}-opencode-unreadable`
        expect(readdirSync(aside).sort()).toEqual(['bad.db', 'bad.db-wal'])
        chmodSync(join(aside, 'bad.db'), 0o600)
        expect(read(aside, 'bad.db')).toBe('unreadable')
        expect(read(stores, 'a.db') + read(far, 'opencode/a.db-wal')).toBe('AA wal')
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it('creates nothing on an install that never had OpenCode', () => {
    oldReleaseSwaps()
    rescueOpencodeStores(program, home)
    expect(existsSync(stores)).toBe(false)
    expect(existsSync(join(program, 'opencode'))).toBe(false)
  })

  it('throws, with the conversations untouched, when they cannot be moved', () => {
    store(join(program, 'opencode'), 'a.db', 'A')
    oldReleaseSwaps()
    writeFileSync(stores, 'a file where the folder must go')
    expect(() => rescueOpencodeStores(program, home)).toThrow(/folder you can write to.*update again/)
    expect(read(old, 'opencode/a.db')).toBe('A')
  })

  it('keeps a store whole while another process has it open and writes on', async () => {
    const path = join(program, 'opencode', 'live.db')
    mkdirSync(join(program, 'opencode'))
    const writer = spawn(
      'bun',
      [
        '-e',
        `const { Database } = require('bun:sqlite')
         const db = new Database(${JSON.stringify(path)}, { create: true })
         db.exec('PRAGMA journal_mode = WAL; CREATE TABLE said (text)')
         const say = (text) => db.query('INSERT INTO said VALUES (?)').run(text)
         say('before')
         console.log('ready')
         process.stdin.once('data', () => { say('after'); console.log('said'); db.close(); process.exit(0) })`,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    )
    const next = (): Promise<string> =>
      new Promise((resolve) => writer.stdout.once('data', (data) => resolve(String(data).trim())))
    expect(await next()).toBe('ready')
    oldReleaseSwaps()
    rescueOpencodeStores(program, home)
    oldReleasePrunes()
    // A reader of the new path sees the writer's uncommitted-to-file pages, and the reverse.
    const texts = (): unknown[] => {
      const db = openDatabase(join(stores, 'live.db'))
      try {
        return db.prepare('SELECT text FROM said ORDER BY rowid').all()
      } finally {
        db.close()
      }
    }
    expect(texts()).toEqual([{ text: 'before' }])
    const exited = new Promise((resolve) => writer.once('exit', resolve))
    const said = next()
    writer.stdin.write('go\n')
    expect(await said).toBe('said')
    await exited
    expect(texts()).toEqual([{ text: 'before' }, { text: 'after' }])
  })
})

describe('the places that delete a program', () => {
  const savedHome = process.env.HOME
  beforeEach(() => {
    process.env.HOME = home
  })
  afterEach(() => {
    process.env.HOME = savedHome
  })

  it('a successor that cannot move the stores ends, so that the old release takes over again', () => {
    store(join(old, 'opencode'), 'a.db', 'A')
    writeFileSync(stores, 'a file where the folder must go')
    const env = { PODIUM_HOME: program, PODIUM_STATE_DIR: join(home, 'state') }
    const successor = {
      ...env,
      PODIUM_PARENT_SUCCESSOR: '1',
      [PARENT_HANDOVER_DEADLINE_ENV]: '1234',
    }
    expect(() => rescueOpencodeStoresAtStart(successor)).toThrow()
    // What the old release reads, by its deadline, and shows as the reason.
    const verdict = JSON.parse(read(home, `state/run/supervisor-gate-${process.pid}.json`))
    expect(verdict.deadline).toBe(1234)
    expect(describeGateFailure(verdict.detail).detail).toMatch(/conversations.*update again/)
    rescueOpencodeStoresAtStart(env)
    expect(read(old, 'opencode/a.db')).toBe('A')
    rmSync(stores)
    rescueOpencodeStoresAtStart(successor)
    expect(read(stores, 'a.db')).toBe('A')
  })

  it('pruneOldBundle moves the stores out first, and keeps the old program when it cannot', () => {
    store(join(old, 'opencode'), 'a.db', 'A')
    writeFileSync(stores, 'a file where the folder must go')
    pruneOldBundle(program)
    expect(read(old, 'opencode/a.db')).toBe('A')
    rmSync(stores)
    pruneOldBundle(program)
    expect(existsSync(old)).toBe(false)
    expect(read(stores, 'a.db')).toBe('A')
  })

  it('activatePreparedBundle does not delete the stores of an unsupervised earlier update', () => {
    store(join(old, 'opencode'), 'a.db', 'A')
    activatePreparedBundle(bundle(join(home, 'prepared'), '0.5.1'), program)
    expect(read(stores, 'a.db')).toBe('A')
    expect(read(old, 'VERSION')).toBe('0.4.0')
  })

  it('restoreOldBundle keeps what was written into the program that failed', () => {
    bundle(old, '0.4.0')
    writeFileSync(join(program, 'VERSION'), '0.5.0')
    store(join(program, 'opencode'), 'late.db', 'late')
    restoreOldBundle(program)
    expect(read(program, 'VERSION')).toBe('0.4.0')
    expect(read(stores, 'late.db')).toBe('late')
    expect(read(program, 'opencode/late.db')).toBe('late')
  })

  it('follows a program folder that is itself a link', () => {
    const real = join(home, 'elsewhere/podium')
    mkdirSync(join(home, 'elsewhere'))
    renameSync(program, real)
    symlinkSync(real, program)
    store(join(`${real}.old`, 'opencode'), 'a.db', 'A')
    pruneOldBundle(real)
    expect(read(stores, 'a.db')).toBe('A')
  })
})
