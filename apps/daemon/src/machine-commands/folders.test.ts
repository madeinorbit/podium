import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { daemonDatabaseIdentity, openMachineCommandStore } from '../db'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import { folderCommand, folderMarkerPath } from './folders'
import { type CommandRunContext, createCommandKinds, NO_COMMAND_FILES } from './kinds'
import { MachineCommandRunner } from './runner'

const roots: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture(op: 'createFolder' | 'renameFolder' | 'createRepo') {
  const root = mkdtempSync(join(tmpdir(), 'folder-command-'))
  roots.push(root)
  const parent = join(root, 'work')
  mkdirSync(parent)
  const stateDir = join(root, 'daemon')
  mkdirSync(stateDir)
  const env = {
    ...process.env,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Person',
    GIT_AUTHOR_EMAIL: 'person@example.com',
    GIT_COMMITTER_NAME: 'Person',
    GIT_COMMITTER_EMAIL: 'person@example.com',
  }
  const kind = folderCommand(op, { stateDir, homePath: root, machine: 'test-machine', env })
  const body = {
    machineId: 'm',
    parentPath: parent,
    name: 'new',
    ...(op === 'renameFolder' ? { currentName: 'old' } : {}),
  }
  const ctx: CommandRunContext = {
    commandId: 'effect:opaque/id',
    partition: `path:m:${parent}`,
    signal: new AbortController().signal,
    repeated: false,
    ...NO_COMMAND_FILES,
  }
  const marker = folderMarkerPath(stateDir, ctx.commandId)
  const target = join(parent, 'new')
  const source = join(parent, 'old')
  const mark = (existedBefore: boolean) => {
    mkdirSync(join(stateDir, 'command-markers'), { recursive: true })
    writeFileSync(marker, JSON.stringify({ existedBefore, path: target, source }))
  }
  const check = () => {
    if (typeof kind.onRestart !== 'object') throw new Error('check missing')
    return kind.onRestart.check(body, ctx)
  }
  return { root, parent, stateDir, kind, body, ctx, marker, target, source, mark, check, env }
}

describe('folder command runs', () => {
  it.each([
    'createFolder',
    'renameFolder',
    'createRepo',
  ] as const)('%s uses daemon-owned markers and removes them only after the result is saved', async (op) => {
    const r = fixture(op)
    if (op === 'renameFolder') mkdirSync(r.source)
    expect(await r.kind.run(r.body, r.ctx)).toMatchObject({
      state: 'succeeded',
      result: { path: r.target },
    })
    expect(JSON.parse(readFileSync(r.marker, 'utf8'))).toMatchObject({
      existedBefore: false,
      path: r.target,
    })
    expect(readdirSync(r.parent)).toEqual(['new'])
    expect(await r.check()).toMatchObject({ state: 'succeeded', result: { path: r.target } })
    // Even an accidental second ACT for the same id only checks its marker.
    expect(await r.kind.run(r.body, r.ctx)).toMatchObject({ state: 'succeeded' })
    await r.kind.resultSaved!(r.body, r.ctx)
    expect(existsSync(r.marker)).toBe(false)
    if (op === 'createRepo')
      expect(
        execFileSync('git', ['-C', r.target, 'log', '--oneline'], { env: r.env, encoding: 'utf8' })
          .trim()
          .split('\n'),
      ).toHaveLength(1)
  })

  it.each([
    'createFolder',
    'createRepo',
  ] as const)('%s never claims or removes a folder that existed before', async (op) => {
    const r = fixture(op)
    mkdirSync(r.target)
    writeFileSync(join(r.target, 'keep'), 'mine')
    expect(await r.kind.run(r.body, r.ctx)).toMatchObject({
      state: 'failed',
      reason: 'already-exists',
      result: { error: 'The folder already exists' },
    })
    expect(await r.check()).toMatchObject({ state: 'failed', reason: 'already-exists' })
    expect(readFileSync(join(r.target, 'keep'), 'utf8')).toBe('mine')
  })

  it('validation is still on the machine, and no marker is written for an invalid segment', async () => {
    const r = fixture('createFolder')
    expect(await r.kind.run({ ...r.body, name: '../elsewhere' }, r.ctx)).toMatchObject({
      state: 'failed',
      reason: 'dir-op',
    })
    expect(existsSync(r.marker)).toBe(false)
  })
})

describe('restart checks', () => {
  it.each([
    'createFolder',
    'createRepo',
  ] as const)('%s without a marker or target is not-done', async (op) => {
    const r = fixture(op)
    expect(await r.check()).toMatchObject({ state: 'failed', reason: 'not-done' })
    r.mark(false)
    expect(await r.check()).toMatchObject({ state: 'failed', reason: 'not-done' })
  })
  it('createFolder recognizes a completed mkdir', async () => {
    const r = fixture('createFolder')
    r.mark(false)
    mkdirSync(r.target)
    expect(await r.check()).toMatchObject({ state: 'succeeded' })
  })
  it('rename checks both names and reports ambiguous states as unknown', async () => {
    const r = fixture('renameFolder')
    r.mark(false)
    expect(await r.check()).toMatchObject({ state: 'unknown', reason: 'lost-track' })
    mkdirSync(r.source)
    expect(await r.check()).toMatchObject({ state: 'failed', reason: 'not-done' })
    mkdirSync(r.target)
    expect(await r.check()).toMatchObject({ state: 'unknown' })
    rmSync(r.source, { recursive: true })
    expect(await r.check()).toMatchObject({ state: 'succeeded' })
  })
  it('repo.create cleans only a folder the command made without the seed commit', async () => {
    const r = fixture('createRepo')
    r.mark(false)
    mkdirSync(r.target)
    execFileSync('git', ['-C', r.target, 'init'], { env: r.env, stdio: 'pipe' })
    expect(await r.check()).toMatchObject({ state: 'failed', reason: 'not-done' })
    expect(existsSync(r.target)).toBe(false)
  })
  it('repo.create keeps a git lock file and answers unknown', async () => {
    const r = fixture('createRepo')
    r.mark(false)
    mkdirSync(r.target)
    execFileSync('git', ['-C', r.target, 'init'], { env: r.env, stdio: 'pipe' })
    const lock = join(r.target, '.git', 'index.lock')
    writeFileSync(lock, 'held')
    expect(await r.check()).toMatchObject({ state: 'unknown', reason: 'git-locked' })
    expect(readFileSync(lock, 'utf8')).toBe('held')
  })
})

it('duplicate delivery creates one folder, and marker cleanup follows the stored result', async () => {
  const r = fixture('createFolder')
  const reports = testReportStore(r.stateDir)
  const store = openMachineCommandStore(reports.db, reports)
  const kinds = createCommandKinds()
  let saved = false
  kinds.register('folder.create', {
    ...r.kind,
    resultSaved: async (body, ctx) => {
      expect(store.get(ctx.commandId)?.state).toBe('succeeded')
      expect(existsSync(r.marker)).toBe(true)
      await r.kind.resultSaved!(body, ctx)
      saved = true
    },
  })
  const runner = new MachineCommandRunner({
    store,
    kinds,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: () => {},
    linked: () => false,
  })
  const frame = {
    type: 'machineCommand' as const,
    epoch: 0,
    seq: 1,
    after: 0,
    id: r.ctx.commandId,
    kind: 'folder.create',
    partition: r.ctx.partition,
    body: r.body,
  }
  try {
    runner.onCommand(frame)
    runner.onCommand(frame)
    await runner.idle()
    runner.onCommand(frame)
    await runner.idle()
    expect(store.get(frame.id)?.state).toBe('succeeded')
    expect(saved).toBe(true)
    expect(readdirSync(r.parent)).toEqual(['new'])
    expect(existsSync(r.marker)).toBe(false)
  } finally {
    runner.close()
  }
})

it('a new runner checks a stored running command without another mkdir', async () => {
  const r = fixture('createFolder')
  const reports = testReportStore(r.stateDir)
  const store = openMachineCommandStore(reports.db, reports)
  store.receive({
    seq: 1,
    after: 0,
    id: r.ctx.commandId,
    kind: 'folder.create',
    partition: r.ctx.partition,
    body: r.body,
  })
  store.start(r.ctx.commandId)
  r.mark(false)
  mkdirSync(r.target)
  const kinds = createCommandKinds()
  kinds.register('folder.create', r.kind)
  const runner = new MachineCommandRunner({
    store,
    kinds,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: () => {},
    linked: () => false,
  })
  try {
    runner.start()
    await runner.idle()
    expect(store.get(r.ctx.commandId)?.state).toBe('succeeded')
    expect(existsSync(r.marker)).toBe(false)
  } finally {
    runner.close()
  }
})
