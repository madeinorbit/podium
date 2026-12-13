import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WORKSPACE_GONE_AFTER_MS, workspaceLinkState } from './workspace-link-state'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-link-'))
  roots.push(dir)
  let now = 1_000
  const options = { dir, serverUrl: 'wss://podium.example', workspaceId: 'ws-a', now: () => now }
  return {
    options,
    advance: (ms: number) => {
      now += ms
    },
    open: () => workspaceLinkState(options),
  }
}

it('never erases an unadmitted link or a self-hosted link after 404', () => {
  const f = fixture()
  const unadmitted = f.open()
  expect(unadmitted.answered(true)).toBe(false)
  f.advance(WORKSPACE_GONE_AFTER_MS)
  expect(unadmitted.answered(true)).toBe(false)
  const selfHosted = workspaceLinkState({
    ...f.options,
    workspaceId: undefined,
    previouslyAdmitted: true,
  })
  expect(selfHosted.answered(true)).toBe(false)
  f.advance(WORKSPACE_GONE_AFTER_MS)
  expect(selfHosted.answered(true)).toBe(false)
})

it('retains the 404 window across restart, and breaks it on any other answer', () => {
  const f = fixture()
  const first = f.open()
  first.admitted()
  expect(first.answered(true)).toBe(false)
  f.advance(WORKSPACE_GONE_AFTER_MS - 1)
  const restarted = f.open()
  expect(restarted.answered(true)).toBe(false)
  expect(restarted.answered(false)).toBe(false)
  f.advance(WORKSPACE_GONE_AFTER_MS)
  expect(restarted.answered(true)).toBe(false)
  f.advance(WORKSPACE_GONE_AFTER_MS)
  expect(f.open().answered(true)).toBe(true)
})

it('keeps independent evidence for links sharing an identity directory', () => {
  const f = fixture()
  const a = f.open()
  a.admitted()
  a.answered(true)
  const b = workspaceLinkState({ ...f.options, workspaceId: 'ws-b' })
  b.admitted()
  b.delete()
  f.advance(WORKSPACE_GONE_AFTER_MS)
  expect(f.open().deleted).toBe(false)
  expect(f.open().answered(true)).toBe(true)
  expect(workspaceLinkState({ ...f.options, workspaceId: 'ws-b' }).deleted).toBe(true)
})

it('a recovered link, a clock rollback and a changed target cannot inherit a gone verdict', () => {
  const f = fixture()
  const link = f.open()
  link.admitted()
  link.answered(true)
  f.advance(WORKSPACE_GONE_AFTER_MS)
  link.admitted()
  expect(link.answered(true)).toBe(false)
  f.advance(-WORKSPACE_GONE_AFTER_MS)
  expect(link.answered(true)).toBe(false)
  const changed = workspaceLinkState({ ...f.options, workspaceId: 'ws-b' })
  expect(changed.hasAdmission).toBe(false)
  expect(changed.deleted).toBe(false)
})
