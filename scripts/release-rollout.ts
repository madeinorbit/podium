/**
 * CAN THIS RELEASE ROLL OUT? (POD-9187) `bun run test:release-rollout [-- --from <commit>]…`
 *
 * A fleet update moves the server last (POD-3170), so every other machine runs the new release
 * against the previous release's server first. A release whose daemon or supervisor cannot link to
 * that server fails on every fleet, and no test of one commit against itself can see it. This runs
 * the REAL previous release: its own source, dependencies and compiled binary serve a hub and a
 * second machine, and the hub's own `updates.start` moves both to this checkout's commit.
 *
 * It passes when, for each previous release: the hub refuses a release that states it cannot link;
 * the second machine takes the candidate, reports healthy and is tracked while the hub still runs
 * the old release; the hub updates last; and the same daemon and supervisor processes of the second
 * machine then link to the updated server.
 *
 * Without `--from` it uses the last stable and the last edge release. A previous release that
 * cannot be found, installed or built FAILS the check; nothing is skipped. It compiles the CLI
 * alone, without the web and phone clients or the native helpers: no part of a rollout uses them.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { previousReleases } from './release-cut'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const CHECKOUTS =
  process.env.PODIUM_ROLLOUT_DIR ?? join(dirname(ROOT), 'podium-release-rollout-checkouts')
const DRIVER = 'scripts/release-rollout-driver.ts'

const git = (...args: string[]): string =>
  execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim()
const commitOf = (rev: string): string => git('rev-parse', '--verify', `${rev}^{commit}`)

/** The revisions to roll out from: every `--from`, or the last stable and the last edge release. */
function previous(argv: readonly string[]): string[] {
  const named = argv.flatMap((arg, i) => {
    if (arg !== '--from') return []
    const rev = argv[i + 1]
    if (!rev) throw new Error('--from needs a commit or a tag')
    return [rev]
  })
  if (named.length > 0) return named
  const version = (
    JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }
  ).version
  const head = commitOf('HEAD')
  const tags = git('tag', '--list', 'v*').split('\n').filter(Boolean)
  // On the release commit its own tag names the candidate; anywhere else it names a past release.
  const released = tags.includes(`v${version}`) && commitOf(`v${version}`) !== head
  const found = previousReleases(version, tags, { released })
  if (found.length === 0)
    throw new Error('no release tag to roll out from: fetch the tags, or name a commit with --from')
  return found
}

function run(from: string): number {
  const started = Date.now()
  const commit = commitOf(from)
  console.log(
    `[release-rollout] from ${from} (${commit.slice(0, 7)}) to ${git('rev-parse', '--short=7', 'HEAD')}`,
  )
  const old = join(CHECKOUTS, commit)
  const work = mkdtempSync(join(tmpdir(), 'podium-release-rollout-'))
  try {
    mkdirSync(CHECKOUTS, { recursive: true })
    if (existsSync(old)) git('worktree', 'remove', '--force', old)
    git('worktree', 'add', '--quiet', '--detach', old, commit)
    execFileSync('bun', ['install', '--frozen-lockfile', '--ignore-scripts'], {
      cwd: old,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    // The driver runs inside the old release, whose own code creates its state and its records.
    cpSync(join(ROOT, DRIVER), join(old, DRIVER))
    const { status } = spawnSync('bun', ['--conditions=@podium/source', DRIVER, work, old, ROOT], {
      cwd: old,
      stdio: 'inherit',
      timeout: 15 * 60_000,
    })
    return status ?? 1
  } finally {
    rmSync(work, { recursive: true, force: true })
    if (existsSync(old)) git('worktree', 'remove', '--force', old)
    console.log(`[release-rollout] from ${from}: ${Math.round((Date.now() - started) / 1000)} s`)
  }
}

function main(): void {
  if (git('status', '--porcelain', '--untracked-files=no'))
    throw new Error('commit your changes first: the old server reads this release from HEAD')
  const failed = previous(process.argv.slice(2)).filter((from) => run(from) !== 0)
  if (failed.length > 0) {
    console.error(
      `[release-rollout] FAILED: this release cannot roll out from ${failed.join(', ')}`,
    )
    process.exit(1)
  }
  console.log('[release-rollout] passed')
}

if (import.meta.main) main()
