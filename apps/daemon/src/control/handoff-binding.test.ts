import { asSessionId } from '@podium/model'
import { expect, it } from 'vitest'
import type { DaemonContext } from './context'
import { exportCwd } from './handoff'

it.each([
  ['/repo', '/repo/src', '/repository/src'],
  [String.raw`c:\repo`, 'C:/REPO/src', String.raw`C:\repository\src`],
])('machine paths: handoff exports the actual cwd within %s', (root, cwd, sibling) => {
  let raw: string | undefined = cwd
  const ctx = { sessionCwdTracker: { rawCwd: () => raw } } as unknown as DaemonContext
  const sessionId = asSessionId('cwd-guard')
  expect(exportCwd(ctx, sessionId, root)).toBe(cwd)
  raw = sibling
  expect(exportCwd(ctx, sessionId, root)).toBe(root)
  raw = undefined
  expect(exportCwd(ctx, sessionId, root)).toBe(root)
})
