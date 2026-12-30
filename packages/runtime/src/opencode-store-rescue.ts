// LEGACY(remove-after: 2027-03): moves OpenCode conversations out of the installed program's folder; removing it deletes those of installs that jump from 0.4.0 or older straight to a later release.
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { createLogger } from '@podium/logger'
import { fsyncPath } from './fsync'

const log = createLogger('runtime:opencode-stores')

/** Where the store of each interactive OpenCode session lives: beside the program, not in it. */
export function opencodeStoreDir(home: string): string {
  return join(home, '.local', 'share', 'podium-opencode')
}

/**
 * Releases up to 0.4.0 kept the store of each OpenCode session in `<program>/opencode`, and the
 * default install's program folder is replaced whole by every update (POD-9519). The release
 * being left deletes the replaced folder, `<program>.old`, as soon as the new one is healthy. That
 * code is out in the field and cannot be changed, so the new version takes the stores out before
 * it starts anything, and so does every step of ours that deletes a program folder.
 *
 * Each `opencode` folder it finds becomes a link to the new place. That keeps the old path working
 * for a release that is rolled back to, for another instance still on an old release, and for an
 * OpenCode process that is running and closes its store by that path.
 *
 * Files are hard-linked, so a store that a process has open stays the same file, with its write
 * ahead log and its locks. One file that cannot be read never stops an update: it is moved aside as
 * it is. Any other failure throws, saying what to do, with every store back at its old path, so no
 * store is ever left in the old program once this returns.
 */
export function rescueOpencodeStores(
  programDir: string,
  // As the daemon resolves it; Bun reads `homedir()` once, at its own start.
  home: string = process.env.HOME || homedir(),
): void {
  // No Windows install ever had its program in this folder, and a link needs a privilege there.
  if (process.platform === 'win32') return
  const target = opencodeStoreDir(home)
  try {
    rescue(programDir, target)
  } catch (cause) {
    throw new Error(
      `Your OpenCode conversations could not be moved to ${target}: ${(cause as Error).message}. ` +
        'They are unchanged. Make sure that this is a folder you can write to and that the disk ' +
        'has free space, then update again',
      { cause },
    )
  }
}

function rescue(programDir: string, target: string): void {
  const places = [`${programDir}.old`, programDir].map((program) => join(program, 'opencode'))
  try {
    for (const place of places)
      for (const from of [`${place}.moving`, place])
        if (kindOf(from) === 'dir')
          takeOver(from, place, target, `${programDir}-opencode-unreadable`)
  } finally {
    // Also for the folder that is done when the other one fails.
    leaveLinks(places, target)
  }
}

function leaveLinks(places: string[], target: string): void {
  const kinds = places.flatMap((place) => [kindOf(place), kindOf(`${place}.done`)])
  if (kinds.every((kind) => kind === undefined)) return
  for (const place of places) {
    if (!existsSync(dirname(place)) || kindOf(place) !== undefined) continue
    try {
      symlinkSync(target, place)
    } catch (err) {
      log.warn('could not leave a link to the OpenCode conversations at their old path', {
        place,
        err,
      })
    }
  }
  // After the links: a run that was cut off knows by these folders that links are missing.
  for (const place of places) rmSync(`${place}.done`, { recursive: true, force: true })
}

function kindOf(path: string): 'dir' | 'other' | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return stat && (stat.isDirectory() ? 'dir' : 'other')
}

const SIDECARS = ['-journal', '-wal', '-shm']
/** `<store>.to` names the file a store is being brought to, so that it can be redone or undone. */
const NOTE = '.to'

/**
 * Bring every store in `from` to `target`: all of them, or none. The folder is called
 * `opencode.moving` meanwhile, and nobody uses what is in `target` before it is `opencode.done`. A
 * failure puts everything back, so that a release that is rolled back to finds all of it.
 */
function takeOver(from: string, place: string, target: string, aside: string): void {
  // Fails before anything moves when nothing could be put there.
  mkdirSync(target, { recursive: true })
  accessSync(target, constants.W_OK | constants.X_OK)
  const moving = `${place}.moving`
  if (from !== moving) renameSync(from, moving)
  try {
    // Again while the previous daemon, still running, has added one in between.
    const taken = new Set<string>()
    for (let count = -1; count !== taken.size; ) {
      count = taken.size
      const names = readdirSync(moving).sort()
      for (const name of names) {
        // A sidecar moves with its store. Without one it holds nothing.
        if (taken.has(name) || [...SIDECARS, NOTE].some((end) => name.endsWith(end))) continue
        const parts = [...SIDECARS.filter((end) => names.includes(name + end)), '']
        takeStore(moving, name, parts, target, aside)
        taken.add(name)
      }
    }
    fsyncPath(target)
    rmSync(`${place}.done`, { recursive: true, force: true })
    renameSync(moving, `${place}.done`)
    log.info('moved the OpenCode conversations out of the program folder', {
      from: place,
      to: target,
      stores: taken.size,
    })
  } catch (error) {
    putBack(moving, place)
    throw error
  }
}

function takeStore(from: string, name: string, parts: string[], target: string, aside: string) {
  const source = join(from, name)
  const note = source + NOTE
  const to = readNote(note) ?? freePlace(target, name)
  writeFileSync(note, `${to}\n`)
  try {
    // The store itself comes last: without it, its sidecars are nothing to anybody.
    for (const end of parts) bring(source + end, to + end)
  } catch (err) {
    if (!['EACCES', 'EPERM', 'EIO'].includes((err as { code?: string }).code ?? '')) throw err
    mkdirSync(aside, { recursive: true })
    const kept = freePlace(aside, name)
    for (const end of parts) renameSync(existsSync(source + end) ? source + end : to + end, kept + end)
    for (const end of parts) rmSync(to + end, { force: true })
    rmSync(note)
    log.error('an OpenCode conversation cannot be read; it is moved aside unchanged', { kept, err })
    return
  }
  if (to !== join(target, name))
    log.warn('an OpenCode conversation exists in both places; the older copy is kept beside it', {
      inUse: join(target, name),
      kept: to,
    })
}

/** Undefined for a note that was cut short: nothing was brought anywhere on it yet. */
function readNote(path: string): string | undefined {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  return text.endsWith('\n') ? text.slice(0, -1) : undefined
}

function putBack(moving: string, place: string): void {
  for (const note of readdirSync(moving).filter((name) => name.endsWith(NOTE))) {
    const source = join(moving, note.slice(0, -NOTE.length))
    const to = readNote(join(moving, note))
    for (const end of to ? ['', ...SIDECARS] : []) {
      if (existsSync(source + end)) rmSync(to + end, { force: true })
      else if (existsSync(to + end)) renameSync(to + end, source + end)
    }
    rmSync(join(moving, note))
  }
  if (kindOf(place) === undefined) renameSync(moving, place)
}

/** `folder/name`, or a name beside it when another file is already there. */
function freePlace(folder: string, name: string): string {
  const { name: stem, ext } = parse(name)
  let to = join(folder, name)
  for (let n = 1; existsSync(to); n++) to = join(folder, `${stem}.from-install-${n}${ext}`)
  return to
}

function bring(source: string, to: string): void {
  rmSync(to, { force: true })
  if (kindOf(source) !== 'other') return renameSync(source, to)
  try {
    return linkSync(source, to)
  } catch (error) {
    // No hard links here, or not to this file.
    if ((error as { code?: string }).code !== 'EXDEV') return renameSync(source, to)
  }
  // Another filesystem. The index of a write ahead log is not copied: SQLite rebuilds it.
  if (source.endsWith('-shm')) return
  copyFileSync(source, to)
  fsyncPath(to)
  if (!readFileSync(source).equals(readFileSync(to)))
    throw new Error(`${source} changed while it was copied`)
}
