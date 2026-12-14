import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { firstAdminMemberId } from '@podium/model'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { startServer } from './server'

/**
 * THE FIRST INVITATION KEEPS ITS ADMIN SIGNED IN (POD-7838).
 *
 * An all-in-one install whose admin never set a password serves that admin by
 * the same-machine rule: one active member, no password, a request from this
 * machine. The rule holds no sign-in and ends when a second member becomes
 * active. Before the fix, accepting the first invitation therefore signed the
 * desktop out, and its sign-in screen asked for a password the admin never
 * had. The invite answer now carries a sign-in of the admin's own.
 *
 * A real server and real HTTP, as server.invite-login.test.ts does: the rule,
 * the resolver and the route are assembled in `startServer`.
 */
const priorStateDir = process.env.PODIUM_STATE_DIR
let stateDir: string
let handle: Awaited<ReturnType<typeof startServer>>
const url = (path: string) => `http://127.0.0.1:${handle.port}${path}`
const post = (path: string, body: unknown, cookie?: string) =>
  fetch(url(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  })
const status = async (cookie?: string) => {
  const response = await fetch(url('/auth/status'), { headers: cookie ? { cookie } : {} })
  expect(response.status).toBe(200)
  return (await response.json()) as { needsAuth: boolean; authed: boolean; memberId?: string }
}

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'podium-first-invite-'))
  writeFileSync(
    join(stateDir, 'config.json'),
    JSON.stringify({ configVersion: 2, mode: 'all-in-one', persistence: 'systemd' }),
  )
  process.env.PODIUM_STATE_DIR = stateDir
  handle = await startServer({
    apiAndMachineInOneProcessForTests: true,
    port: 0,
    skipSyncWorkerForTests: true,
  })
  // Settings > Account: an address, and still no password.
  const users = handle.registry.sessionStore.users
  const accountId = (await users.get(firstAdminMemberId()))?.accountId
  if (!accountId) throw new Error('the first admin has no account')
  await handle.identity.core.accounts.setEmail(accountId, 'admin@example.com')
})

afterAll(async () => {
  await handle?.close()
  if (priorStateDir === undefined) delete process.env.PODIUM_STATE_DIR
  else process.env.PODIUM_STATE_DIR = priorStateDir
  if (stateDir) rmSync(stateDir, { recursive: true, force: true })
})

test('a passwordless admin stays signed in on this machine after the first invitation is accepted', async () => {
  // The same-machine rule serves the admin: no sign-in, no prompt.
  expect(await status()).toMatchObject({
    needsAuth: false,
    authed: true,
    memberId: firstAdminMemberId(),
  })

  const invited = await post('/auth/members/invite', { role: 'member', deviceKind: 'desktop' })
  expect(invited.status).toBe(200)
  const cookie = invited.headers.get('set-cookie')?.split(';')[0] ?? ''
  expect(cookie).toMatch(/^podium\.session_token=.+/)
  const { invite } = (await invited.json()) as { invite: { token: string } }
  const [signIn, ...others] = (await handle.identity.listDeviceSignIns({ limit: 10 })).signIns
  expect(others).toEqual([])
  expect(signIn).toMatchObject({ memberId: firstAdminMemberId(), kind: 'desktop' })

  const completed = await post('/auth/members/complete', {
    token: invite.token,
    email: 'member@example.com',
    displayName: 'Member',
    password: 'member-fixture-password',
  })
  expect(completed.status).toBe(200)

  // A second active member ends the rule: a request without a sign-in is nobody.
  expect(await status()).toMatchObject({ needsAuth: true, authed: false })
  // The admin's own sign-in holds, on every transport behind the guard.
  expect(await status(cookie)).toMatchObject({ authed: true, memberId: firstAdminMemberId() })
  const profile = await fetch(url('/trpc/auth.profile'), {
    headers: { ...TRPC_REQUEST_HEADERS, cookie },
  })
  expect(profile.status).toBe(200)

  // A caller that already holds a sign-in takes no second one.
  const again = await post('/auth/members/invite', { role: 'member' }, cookie)
  expect(again.status).toBe(200)
  expect(again.headers.get('set-cookie')).toBeNull()
  const { signIns } = await handle.identity.listDeviceSignIns({ limit: 10 })
  expect(signIns.filter((row) => row.memberId === firstAdminMemberId())).toHaveLength(1)
})
