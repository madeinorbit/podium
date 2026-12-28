import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACHINE_QUERY_KINDS, machineQueryAnswerBytes } from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mapLimit } from '../map-limit'
import { fitCheckoutScan, listDirectories } from './discovery'

// The browse target is the DAEMON's disk (POD-814): these exercise
// the real filesystem in a tmp tree rather than a mocked readdir, so the ~ / realpath
// / hidden-filter behaviour is checked against the thing that actually decides.
describe('listDirectories (daemon-side repo picker browse)', () => {
  let root: string
  let home: string
  const realHome = process.env.HOME

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'podium-browse-'))
    home = join(root, 'home', 'user')
    await mkdir(join(home, 'src'), { recursive: true })
    await mkdir(join(home, 'archive'), { recursive: true })
    await mkdir(join(home, '.config'), { recursive: true })
    await writeFile(join(home, 'notes.md'), 'not a directory')
    process.env.HOME = home
  })

  afterEach(async () => {
    if (realHome === undefined) delete process.env.HOME
    else process.env.HOME = realHome
    await rm(root, { recursive: true, force: true })
  })

  it('browses $HOME when no path is given, directories only, hidden filtered', async () => {
    const listing = await listDirectories(undefined)
    expect(listing.path).toBe(await realpathOf(home))
    expect(listing.homePath).toBe(home)
    expect(listing.entries.map((e) => e.name)).toEqual(['archive', 'src'])
  })

  it('includes dot-directories only when includeHidden is set', async () => {
    const listing = await listDirectories(home, { includeHidden: true })
    expect(listing.entries.map((e) => e.name)).toEqual(['.config', 'archive', 'src'])
  })

  it('expands ~ against the live $HOME', async () => {
    const listing = await listDirectories('~/src')
    expect(listing.path).toBe(await realpathOf(join(home, 'src')))
    expect(await listDirectories('~').then((l) => l.path)).toBe(await realpathOf(home))
  })

  it('prefers live $HOME over the snapshotted ctx home', async () => {
    const other = join(root, 'other-home')
    await mkdir(other, { recursive: true })
    const listing = await listDirectories(undefined, { homeDir: other })
    expect(listing.homePath).toBe(home)
  })

  it('falls back to the ctx home when $HOME is unset', async () => {
    delete process.env.HOME
    const listing = await listDirectories(undefined, { homeDir: home })
    expect(listing.homePath).toBe(home)
  })

  it('reports parentPath, and null at the filesystem root', async () => {
    expect((await listDirectories(join(home, 'src'))).parentPath).toBe(await realpathOf(home))
    expect((await listDirectories('/')).parentPath).toBeNull()
  })

  it('resolves a symlinked path to its realpath', async () => {
    const link = join(root, 'link-to-src')
    await symlink(join(home, 'src'), link)
    expect((await listDirectories(link)).path).toBe(await realpathOf(join(home, 'src')))
  })

  it('rejects a relative path', async () => {
    await expect(listDirectories('src')).rejects.toThrow(/must be absolute/)
  })

  it('rejects a file and a missing directory', async () => {
    await expect(listDirectories(join(home, 'notes.md'))).rejects.toThrow(/not a directory/)
    await expect(listDirectories(join(home, 'nope'))).rejects.toThrow(/Could not open directory/)
  })

  // Git-aware browse (POD-855): the browser badges repo subfolders,
  // and the current folder carries its own repo identity to gate + name "Add repo".
  describe('git awareness', () => {
    it('flags which subfolders are git repos, not the plain ones', async () => {
      await mkdir(join(home, 'src', 'a-repo', '.git'), { recursive: true })
      await mkdir(join(home, 'src', 'plain'), { recursive: true })
      const listing = await listDirectories(join(home, 'src'))
      const byName = Object.fromEntries(listing.entries.map((e) => [e.name, e.isRepo]))
      expect(byName['a-repo']).toBe(true)
      expect(byName.plain).toBe(false)
    })

    it('detects a worktree (.git file) too, not only a .git directory', async () => {
      await mkdir(join(home, 'src', 'wt'), { recursive: true })
      await writeFile(join(home, 'src', 'wt', '.git'), 'gitdir: /somewhere/.git/worktrees/wt')
      const listing = await listDirectories(join(home, 'src'))
      expect(listing.entries.find((e) => e.name === 'wt')?.isRepo).toBe(true)
    })

    it('marks the current folder isRepo and reads its origin when it is a real repo', async () => {
      const repo = join(home, 'proj')
      await initRepo(repo, 'git@github.com:lumenfall/proj.git')
      const listing = await listDirectories(repo)
      expect(listing.isRepo).toBe(true)
      expect(listing.originUrl).toContain('lumenfall/proj')
    })

    it('leaves isRepo unset for a plain directory', async () => {
      const listing = await listDirectories(join(home, 'archive'))
      expect(listing.isRepo).toBeUndefined()
      expect(listing.originUrl).toBeUndefined()
    })

    it('marks isRepo but omits origin for a repo with no remote', async () => {
      const repo = join(home, 'local-only')
      await initRepo(repo)
      const listing = await listDirectories(repo)
      expect(listing.isRepo).toBe(true)
      expect(listing.originUrl).toBeUndefined()
    })
  })
})

// The per-entry `.git` fan-out is bounded so a directory-heavy path can't spawn
// tens of thousands of concurrent stats (POD-867).
describe('mapLimit', () => {
  it('never runs more than `limit` calls at once, even with far more items', async () => {
    let inFlight = 0
    let peak = 0
    const items = Array.from({ length: 500 }, (_, i) => i)
    const out = await mapLimit(items, 8, async (n) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 1))
      inFlight--
      return n * 2
    })
    expect(peak).toBeLessThanOrEqual(8)
    expect(peak).toBeGreaterThan(1) // it IS concurrent, just capped
    // Results stay in input order regardless of completion order.
    expect(out).toEqual(items.map((n) => n * 2))
  })

  it('handles an empty list and a limit larger than the list', async () => {
    expect(await mapLimit([], 8, async () => 1)).toEqual([])
    let peak = 0
    let inFlight = 0
    const out = await mapLimit([1, 2, 3], 32, async (n) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 1))
      inFlight--
      return n
    })
    expect(out).toEqual([1, 2, 3])
    expect(peak).toBeLessThanOrEqual(3) // never more workers than items
  })
})

/** A real git repo so the origin read exercises the same plumbing discovery uses. */
async function initRepo(dir: string, origin?: string): Promise<void> {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
  await run('git', ['init', '-q'], { cwd: dir })
  if (origin) await run('git', ['remote', 'add', 'origin', origin], { cwd: dir })
}

/** macOS tmpdir is itself a symlink (/var → /private/var), so expectations that
 *  compare against a tmp path must compare realpaths too. */
async function realpathOf(path: string): Promise<string> {
  const { realpath } = await import('node:fs/promises')
  return realpath(path)
}

// POD-8196: a `checkout.scan` answer over the kind's limit is cut to fit, and says so.
describe('fitCheckoutScan', () => {
  const repository = (at: number) => ({
    path: `/home/user/src/repository-${String(at).padStart(4, '0')}`,
    kind: 'repository' as const,
    branch: 'main',
    worktrees: [],
  })
  const scan = {
    repositories: Array.from({ length: 200 }, (_, at) => repository(at)),
    diagnostics: [{ severity: 'error' as const, path: '/broken', message: 'not readable' }],
  }

  it('keeps an answer that fits unchanged', () => {
    expect(fitCheckoutScan(scan, MACHINE_QUERY_KINDS.checkoutScan.maxAnswerBytes)).toBe(scan)
  })

  it('cuts an answer over the limit to a prefix that fits, with a warning last', () => {
    const limit = 4096
    expect(machineQueryAnswerBytes(scan)).toBeGreaterThan(limit)
    const fitted = fitCheckoutScan(scan, limit)
    expect(machineQueryAnswerBytes(fitted)).toBeLessThanOrEqual(limit)
    // The scan's order: the first repositories, none skipped.
    expect(fitted.repositories.length).toBeGreaterThan(0)
    expect(fitted.repositories).toEqual(scan.repositories.slice(0, fitted.repositories.length))
    const warning = fitted.diagnostics.at(-1)
    expect(warning).toMatchObject({ severity: 'warning', path: '' })
    expect(warning?.message).toContain(`${fitted.repositories.length} of 200 repositories`)
    // The answer still fits its kind's shape.
    expect(MACHINE_QUERY_KINDS.checkoutScan.answer.parse(fitted)).toEqual(fitted)
  })
})
