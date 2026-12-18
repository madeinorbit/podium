/**
 * The rig's administrator calls against the self-hosted server, through its public routes and
 * the signed-in first administrator (RIG_PASSWORD), as a person at the settings screens would.
 *
 *   bun --conditions=@podium/source scripts/hosted-move-rig/admin.ts <command> [args]
 *     pair-code                               a machine pairing code
 *     invite <email> <name> <password>        invite a member and accept the invitation as them
 *     login [<email> <password>]              print a sign-in cookie (the first admin without args)
 *     machines                                the workspace's machines and whether each is online
 *
 * RIG_SERVER (default http://127.0.0.1:18787). Prints JSON on stdout.
 */
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from '../../apps/server/src/router'

const server = process.env.RIG_SERVER ?? 'http://127.0.0.1:18787'

export async function login(email?: string, password = process.env.RIG_PASSWORD): Promise<string> {
  if (!password) throw new Error('RIG_PASSWORD is required')
  const response = await fetch(`${server}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...(email ? { email } : {}), password }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`sign-in ${response.status}: ${text.slice(0, 300)}`)
  const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0])
  if (cookies.length === 0) throw new Error('sign-in set no cookie')
  return cookies.join('; ')
}

export function trpc(cookie: string) {
  return createTRPCClient<AppRouter>({
    links: [httpBatchLink({ url: `${server}/trpc`, headers: { cookie } })],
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
  } else {
    console.error(
      'usage: admin.ts pair-code | invite <email> <name> <password> | login [<email> <password>]',
    )
    process.exit(2)
  }
}
