/**
 * The rig's administrator calls against the self-hosted server, through its public routes and
 * the signed-in first administrator (RIG_PASSWORD), as a person at the settings screens would.
 *
 *   bun --conditions=@podium/source scripts/hosted-move-rig/admin.ts <command> [args]
 *     pair-code                               a machine pairing code
 *     invite <email> <name> <password>        invite a member and accept the invitation as them
 *     login [<email> <password>]              print a sign-in cookie (the first admin without args)
 *     machines                                the workspace's machines and whether each is online
 *     wait-machines <n>                       wait until n machines are online
 *     setup                                   first-run setup (RIG_PASSWORD, RIG_PUBLIC_URL)
 *     connect [mode]                          a set-up server enrolls its own machine (default all-in-one)
 *
 * RIG_SERVER (default http://127.0.0.1:18787). Prints JSON on stdout.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from '../../apps/server/src/router'

const server = process.env.RIG_SERVER ?? 'http://127.0.0.1:18787'

/** Sign in, once per person per container: the server limits sign-in attempts. */
export async function login(email?: string, password = process.env.RIG_PASSWORD): Promise<string> {
  if (!password) throw new Error('RIG_PASSWORD is required')
  const cache = `/tmp/rig-cookie-${(email ?? 'admin').replace(/[^a-z0-9.@-]/gi, '_')}`
  if (existsSync(cache)) return readFileSync(cache, 'utf8')
  const response = await fetch(`${server}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...(email ? { email } : {}), password }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`sign-in ${response.status}: ${text.slice(0, 300)}`)
  const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0])
  if (cookies.length === 0) throw new Error('sign-in set no cookie')
  writeFileSync(cache, cookies.join('; '), { mode: 0o600 })
  return cookies.join('; ')
}

/**
 * The 64 KiB tool output the scripted agent writes for a prompt starting `rig-long-output`
 * (tests/e2e/delivery/fake-claude.ts builds the same lines): the daemon uploads it as a chat body.
 */
export function longOutputOf(prompt: string): string {
  const lines: string[] = []
  for (let i = 0; lines.join('\n').length < 64 * 1024; i++) lines.push(`${prompt} line ${i}`)
  return lines.join('\n')
}

export type RigApi = ReturnType<typeof createTRPCClient<AppRouter>>

export function trpc(cookie: string): RigApi {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `${server}/trpc`,
        headers: { ...TRPC_REQUEST_HEADERS, ...(cookie ? { cookie } : {}) },
      }),
    ],
  })
}

async function post(path: string, cookie: string, body: unknown): Promise<unknown> {
  const response = await fetch(`${server}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${path} ${response.status}: ${text.slice(0, 400)}`)
  return JSON.parse(text)
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'login') {
    console.log(
      JSON.stringify({ cookie: await login(args[0], args[1] ?? process.env.RIG_PASSWORD) }),
    )
  } else if (command === 'pair-code') {
    const cookie = await login()
    // biome-ignore lint/suspicious/noExplicitAny: the derived op's input and answer, read loosely
    const answer = (await (trpc(cookie).machines as any).pairingCode.mutate({})) as { code: string }
    console.log(JSON.stringify({ code: answer.code }))
  } else if (command === 'invite') {
    const [email, name, password] = args
    if (!email || !name || !password) throw new Error('usage: invite <email> <name> <password>')
    const cookie = await login()
    const made = (await post('/auth/members/invite', cookie, { email, role: 'member' })) as {
      invite: { token: string; memberId: string }
    }
    await post('/auth/members/complete', '', {
      token: made.invite.token,
      email,
      password,
      displayName: name,
    })
    console.log(JSON.stringify({ memberId: made.invite.memberId, email }))
  } else if (command === 'setup') {
    const password = process.env.RIG_PASSWORD
    const publicUrl = process.env.RIG_PUBLIC_URL
    if (!password || !publicUrl) throw new Error('setup needs RIG_PASSWORD and RIG_PUBLIC_URL')
    // biome-ignore lint/suspicious/noExplicitAny: the first-run call, as the setup screen makes it
    await (trpc('').setup as any).complete.mutate({ publicUrl, password })
    console.log(JSON.stringify({ setup: 'complete', publicUrl }))
  } else if (command === 'connect') {
    // A set-up server without its own machine (a copy of one started in server mode): the
    // settings screen's host mode choice, which enrolls this server's machine for the admin.
    const mode = args[0] ?? 'all-in-one'
    // biome-ignore lint/suspicious/noExplicitAny: the settings screen's call
    await (trpc(await login()).setup as any).connect.mutate({ mode })
    console.log(JSON.stringify({ connect: mode }))
  } else if (command === 'wait-machines') {
    const want = Number(args[0] ?? 3)
    const cookie = await login()
    const deadline = Date.now() + 180_000
    for (;;) {
      // biome-ignore lint/suspicious/noExplicitAny: read loosely
      const rows = (await (trpc(cookie).machines as any).list.query()) as any[]
      const online = rows.filter((m) => m.online === true || m.connected === true)
      if (online.length >= want) {
        console.log(JSON.stringify(online.map((m) => ({ id: m.id, name: m.name }))))
        break
      }
      if (Date.now() > deadline) {
        console.error(JSON.stringify(rows))
        throw new Error(`${online.length} of ${want} machines online after 180 s`)
      }
      await Bun.sleep(2000)
    }
  } else if (command === 'machines') {
    // biome-ignore lint/suspicious/noExplicitAny: read loosely; the rig prints what it gets
    const rows = (await (trpc(await login()).machines as any).list.query()) as any[]
    console.log(
      JSON.stringify(
        rows.map((m) => ({
          id: m.id,
          name: m.name,
          online: m.online ?? m.connected,
          status: m.status,
        })),
      ),
    )
  } else if (command === 'move-status') {
    // The server move as the settings screen reads it (also in a recovery-only start).
    // biome-ignore lint/suspicious/noExplicitAny: read loosely; the rig prints what it gets
    const active = (await (trpc(await login()).operations as any).active.query()) as any
    console.log(JSON.stringify(active))
  } else if (command === 'move-recover') {
    // The screen's "Check the new server" answer to the move's ask.
    const id = args[0]
    if (!id) throw new Error('usage: move-recover <operation id>')
    // biome-ignore lint/suspicious/noExplicitAny: the ask's answer, as the screen sends it
    await (trpc(await login()).operations as any).settleAsk.mutate({
      id,
      actionId: 'server-move-recovery',
    })
    console.log(JSON.stringify({ recovered: id }))
  } else {
    console.error(
      'usage: admin.ts pair-code | invite <email> <name> <password> | login [<email> <password>]',
    )
    process.exit(2)
  }
}
