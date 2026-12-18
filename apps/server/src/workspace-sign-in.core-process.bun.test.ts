/** Sign-in and people routes on an api-only process, with sockets on a separate machine. */
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  decodePairingEnvelope,
  SIGN_IN_ENDED_CLOSE,
} from '@podium/protocol'
import WebSocket from 'ws'
import { fetchCoreDiagnostics, startCoreTestCluster } from './test-support/core-test-cluster'
import { ON_DEMAND_WORKSPACES_ENV } from './test-support/core-test-on-demand'
import { liveDial } from './test-support/live-dial'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>
const A = 'ws_sign_in_a'
const B = 'ws_sign_in_b'
const P = 0
const M = 1
const PASSWORD = 'core-test-password'
const POLL_MS = 500
interface Member {
  memberId: string
  accountId: string
  cookie: string
  signInId: string
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting for workspace sign-in state')
    await delay(10)
  }
}

async function split(engine: 'sqlite' | 'pg') {
  const env = {
    [ON_DEMAND_WORKSPACES_ENV]: `${A},${B}`,
    PODIUM_DEVELOPMENT: '1',
    PODIUM_PUBLIC_URL: 'https://podium.example',
  }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles: { [P]: 'api', [M]: 'machine' },
    env: { [P]: env, [M]: env },
    wakeUpPollMs: POLL_MS,
  })
  expect(cluster.route(P).pid).not.toBe(cluster.route(M).pid)
  return cluster
}

async function request(
  cluster: Cluster,
  workspace: string,
  path: string,
  cookie?: string,
  body?: unknown,
) {
  const route = cluster.routeIn(P, workspace, cookie)
  const response = await fetch(`${route.httpUrl}${path}`, {
    headers: { ...route.clientHeaders, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })
  return { status: response.status, headers: response.headers, body: await response.json() }
}

async function member(
  cluster: Cluster,
  workspaceId: string,
  name: string,
  accountId?: string,
  memberId?: string,
) {
  return (await cluster.workspace(P, {
    op: 'member',
    workspaceId,
    name,
    role: 'admin',
    ...(accountId === undefined ? {} : { accountId }),
    ...(memberId === undefined ? {} : { memberId }),
  })) as Member
}

async function apiHasNoRegistry(cluster: Cluster) {
  const version = await (await fetchCoreDiagnostics(cluster.route(P))).json()
  expect(version.process.registriesConstructed).toBe(0)
  expect(version.process.liveHost).toBeNull()
}

async function client(cluster: Cluster, workspace: string, cookie: string) {
  const route = cluster.routeIn(M, workspace, cookie)
  const socket = new WebSocket(liveDial(route.clientSocketUrl), { headers: route.clientHeaders })
  const frames: { type: string }[] = []
  let end: { code: number; reason: string } | undefined
  socket.on('message', (raw, binary) => {
    if (!binary) frames.push(JSON.parse(raw.toString()))
  })
  socket.on('close', (code, reason) => {
    end = { code, reason: reason.toString() }
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
    socket.once('unexpected-response', (_req, response) =>
      reject(new Error(`upgrade: ${response.statusCode}`)),
    )
  })
  socket.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: [CAP_SYNC_HTTP_V1],
      wireVersion: CLIENT_WIRE_VERSION,
    }),
  )
  await until(() => frames.some((frame) => frame.type === 'welcome'))
  return {
    socket,
    ended: () => end,
    async ping() {
      const before = frames.filter((frame) => frame.type === 'pong').length
      socket.send(JSON.stringify({ type: 'ping' }))
      await until(() => frames.filter((frame) => frame.type === 'pong').length > before)
    },
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: signing out one of two devices through the API closes only its sockets on the machine process`, async () => {
    const cluster = await split(engine)
    const sockets: WebSocket[] = []
    try {
      const bob = await member(cluster, A, 'bob')
      const alice = await member(cluster, A, 'alice')
      const second = (await cluster.workspace(P, {
        op: 'renewalSignIn',
        workspaceId: A,
        accountId: bob.accountId,
      })) as { cookie: string }
      const first = await client(cluster, A, bob.cookie)
      const sameDevice = await client(cluster, A, bob.cookie)
      const other = await client(cluster, A, second.cookie)
      const bystander = await client(cluster, A, alice.cookie)
      sockets.push(first.socket, sameDevice.socket, other.socket, bystander.socket)
      const endedAt = Date.now()
      expect((await request(cluster, A, '/auth/logout', bob.cookie, {})).status).toBe(200)
      await until(
        () => first.ended() !== undefined && sameDevice.ended() !== undefined,
        Math.max(1, 2_000 - (Date.now() - endedAt)),
      )
      expect(Date.now() - endedAt).toBeLessThan(2_000)
      await other.ping()
      await bystander.ping()
      expect(other.ended()).toBeUndefined()
      expect(bystander.ended()).toBeUndefined()
      expect((await request(cluster, A, '/auth/status', second.cookie)).body).toMatchObject({
        authed: true,
        memberId: bob.memberId,
      })
      expect((await request(cluster, A, '/trpc/machines.list', bob.cookie)).status).toBe(401)
      await apiHasNoRegistry(cluster)
    } finally {
      for (const socket of sockets) socket.terminate()
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: sign-in, people, invitations, phone codes and renewal use the request workspace without a registry`, async () => {
    const cluster = await split(engine)
    try {
      const alice = await member(cluster, A, 'alice')
      const bob = await member(cluster, B, 'bob')
      for (const [workspace, other, person, name] of [
        [A, B, alice, 'alice'],
        [B, A, bob, 'bob'],
      ] as const) {
        const signed = await request(cluster, workspace, '/auth/login', undefined, {
          email: `${name}@example.com`,
          password: PASSWORD,
        })
        expect(signed.status).toBe(200)
        expect(signed.body).toMatchObject({ ok: true, memberId: person.memberId })
        const cookie = signed.headers
          .getSetCookie()
          .map((value) => value.split(';')[0])
          .join('; ')
        const status = await request(cluster, workspace, '/auth/status', cookie)
        expect(status.status).toBe(200)
        expect(status.body).toMatchObject({ authed: true, memberId: person.memberId })
        expect(
          (await request(cluster, workspace, '/auth/members/list', cookie)).body.members,
        ).toContainEqual(expect.objectContaining({ id: person.memberId }))
        const denied = await request(cluster, other, '/auth/members/list', cookie)
        expect(denied.status).toBe(404)
        expect(denied.body).toEqual({ error: 'workspace_not_found' })
        const hidden = await request(cluster, other, '/auth/status', cookie)
        expect(hidden.status).toBe(404)
        expect(hidden.body).toEqual(denied.body)

        const invite = await request(cluster, workspace, '/auth/members/invite', cookie, {
          email: `invite-${name}@example.com`,
        })
        expect(invite.status).toBe(200)
        const inspectWrong = await request(cluster, other, '/auth/members/inspect', undefined, {
          token: invite.body.invite.token,
        })
        expect(inspectWrong.status).toBe(400)
        expect(inspectWrong.body).toEqual({
          error: 'Link is invalid or no longer available',
          code: 'invitation-invalid',
        })
        const accept = {
          token: invite.body.invite.token,
          email: `invite-${name}@example.com`,
          password: PASSWORD,
          displayName: `Invited ${name}`,
        }
        const wrongAccept = await request(
          cluster,
          other,
          '/auth/members/complete',
          undefined,
          accept,
        )
        expect(wrongAccept.status).toBe(400)
        expect(wrongAccept.body).toEqual(inspectWrong.body)
        expect(
          (await request(cluster, workspace, '/auth/members/complete', undefined, accept)).status,
        ).toBe(200)

        const pairing = await request(cluster, workspace, '/auth/mobile-pair/start', cookie, {})
        expect(pairing.status).toBe(200)
        expect(pairing.body.workspaceId).toBe(workspace)
        const envelope = decodePairingEnvelope(pairing.body.envelope)
        if (envelope.v !== 2 || envelope.mode !== 'pair') throw new Error('wrong pairing envelope')
        const secret = Buffer.alloc(32, name === 'alice' ? 1 : 2)
        const claim = {
          pairCode: envelope.pairCode,
          claimHash: createHash('sha256').update(secret).digest('hex'),
          deviceId: `phone-${name}`,
          deviceName: 'Test phone',
          platform: 'ios',
        }
        const wrongClaim = await request(
          cluster,
          other,
          '/auth/mobile-pair/claim',
          undefined,
          claim,
        )
        expect(wrongClaim.status).toBe(400)
        expect(wrongClaim.body).toEqual({ error: 'pairing unavailable' })
        const claimed = await request(
          cluster,
          workspace,
          '/auth/mobile-pair/claim',
          undefined,
          claim,
        )
        expect(claimed.status).toBe(200)
        expect(
          (
            await request(cluster, workspace, '/auth/mobile-pair/approve', cookie, {
              pairingId: pairing.body.pairingId,
            })
          ).status,
        ).toBe(200)
        const complete = {
          claimId: claimed.body.claimId,
          claimSecret: secret.toString('base64url'),
        }
        const wrongComplete = await request(
          cluster,
          other,
          '/auth/mobile-pair/complete',
          undefined,
          complete,
        )
        expect(wrongComplete.status).toBe(400)
        expect(wrongComplete.body).toEqual({ error: 'pairing unavailable' })
        expect(
          (await request(cluster, workspace, '/auth/mobile-pair/complete', undefined, complete))
            .body,
        ).toMatchObject({ status: 'complete', userId: person.memberId })

        const due = (await cluster.workspace(P, {
          op: 'renewalSignIn',
          workspaceId: workspace,
          accountId: person.accountId,
        })) as { cookie: string }
        const route = cluster.routeIn(P, workspace, due.cookie)
        const renewed = await fetch(`${route.httpUrl}/sync/bootstrap`, {
          headers: route.clientHeaders,
        })
        await renewed.arrayBuffer()
        expect(renewed.status).toBe(200)
        const renewedCookie = renewed.headers
          .getSetCookie()
          .map((value) => value.split(';')[0])
          .join('; ')
        expect(renewedCookie).toContain('session_token=')
        const cross = await request(cluster, other, '/auth/members/list', renewedCookie)
        expect(cross.status).toBe(404)
        expect(cross.body.error).toBe('workspace_not_found')
      }
      expect(await cluster.workspace(P, { op: 'authLogins' })).toEqual([
        { workspaceId: A, userId: alice.memberId, delivery: 'cookie' },
        { workspaceId: B, userId: bob.memberId, delivery: 'cookie' },
      ])
      await apiHasNoRegistry(cluster)
    } finally {
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: API writes rescope a role in place, remove only A's same-id member and sign out both workspaces`, async () => {
    const cluster = await split(engine)
    const sockets: WebSocket[] = []
    const bound = engine === 'pg' ? 2_000 : POLL_MS + 1_000
    try {
      const sameA = await member(cluster, A, 'same-id-a', undefined, 'mem_same_in_both')
      const sameB = await member(cluster, B, 'same-id-b', undefined, sameA.memberId)
      expect(sameB.memberId).toBe(sameA.memberId)
      // Same id, independent accounts: local-account removal in this fixture must not
      // erase B's row. The account-wide pairing and sign-out case uses another account.
      const twice = await member(cluster, A, 'twice')
      await member(cluster, B, 'twice', twice.accountId)
      const pairing = await request(cluster, A, '/auth/mobile-pair/start', twice.cookie, {})
      expect(pairing.status).toBe(200)
      const envelope = decodePairingEnvelope(pairing.body.envelope)
      if (envelope.v !== 2 || envelope.mode !== 'pair') throw new Error('wrong pairing envelope')
      const crossClaim = {
        pairCode: envelope.pairCode,
        claimHash: createHash('sha256').update('same-account-phone').digest('hex'),
        deviceId: 'same-account-phone',
        deviceName: 'Test phone',
        platform: 'ios',
      }
      const refused = await request(cluster, B, '/auth/mobile-pair/claim', twice.cookie, crossClaim)
      expect(refused.status).toBe(400)
      expect(refused.body).toEqual({ error: 'pairing unavailable' })
      expect(
        (
          await request(cluster, B, '/auth/mobile-pair/status', twice.cookie, {
            pairingId: pairing.body.pairingId,
          })
        ).body,
      ).toEqual({ state: 'expired' })
      expect(
        (
          await request(cluster, B, '/auth/mobile-pair/approve', twice.cookie, {
            pairingId: pairing.body.pairingId,
          })
        ).body,
      ).toEqual({ error: 'pairing unavailable' })
      expect(
        (await request(cluster, A, '/auth/mobile-pair/claim', twice.cookie, crossClaim)).status,
      ).toBe(200)
      const admin = await member(cluster, A, 'another-admin')
      const inA = await client(cluster, A, sameA.cookie)
      const inB = await client(cluster, B, sameB.cookie)
      sockets.push(inA.socket, inB.socket)
      const role = await request(cluster, A, '/auth/members/role', admin.cookie, {
        id: sameA.memberId,
        current: PASSWORD,
        role: 'member',
      })
      expect(role.status).toBe(200)
      await until(
        async () =>
          (
            (await cluster.workspace(M, { op: 'clientRoles', workspaceId: A })) as {
              memberId: string
              role: string
            }[]
          ).some((row) => row.memberId === sameA.memberId && row.role === 'member'),
        bound,
      )
      await inA.ping()
      expect(inA.ended()).toBeUndefined()
      expect(await cluster.workspace(M, { op: 'clientRoles', workspaceId: B })).toContainEqual({
        memberId: sameA.memberId,
        role: 'admin',
      })

      const removedAt = Date.now()
      expect(
        (
          await request(cluster, A, '/auth/members/remove', admin.cookie, {
            id: sameA.memberId,
            current: PASSWORD,
          })
        ).status,
      ).toBe(200)
      await until(() => inA.ended() !== undefined, Math.max(1, bound - (Date.now() - removedAt)))
      expect(Date.now() - removedAt).toBeLessThan(bound)
      expect(inA.ended()).toEqual(SIGN_IN_ENDED_CLOSE.accessEnded)
      await inB.ping()
      expect(inB.ended()).toBeUndefined()
      expect(
        (await request(cluster, B, '/auth/members/list', sameB.cookie)).body.members,
      ).toContainEqual(expect.objectContaining({ id: sameA.memberId, status: 'active' }))
      expect((await request(cluster, B, '/auth/status', sameB.cookie)).body).toMatchObject({
        authed: true,
        memberId: sameA.memberId,
      })

      const twiceA = await client(cluster, A, twice.cookie)
      const twiceB = await client(cluster, B, twice.cookie)
      sockets.push(twiceA.socket, twiceB.socket)
      const endedAt = Date.now()
      expect((await request(cluster, A, '/auth/logout', twice.cookie, {})).status).toBe(200)
      await until(
        () => twiceA.ended() !== undefined && twiceB.ended() !== undefined,
        Math.max(1, bound - (Date.now() - endedAt)),
      )
      expect(Date.now() - endedAt).toBeLessThan(bound)
      await inB.ping()
      expect(inB.ended()).toBeUndefined()

      // Another request ends several sign-ins together; notification is memoized only for
      // this ceremony, so the earlier one-sign-in logout cannot suppress its wake-up.
      const bulkSignIns: { cookie: string }[] = []
      for (const workspaceId of [A, B]) {
        bulkSignIns.push(
          (await cluster.workspace(P, {
            op: 'renewalSignIn',
            workspaceId,
            accountId: twice.accountId,
          })) as { cookie: string },
        )
      }
      const [cookieA, cookieB] = bulkSignIns.map((issued) => issued.cookie)
      if (!cookieA || !cookieB) throw new Error('bulk sign-ins missing')
      const bulkA = await client(cluster, A, cookieA)
      const bulkB = await client(cluster, B, cookieB)
      sockets.push(bulkA.socket, bulkB.socket)
      const bulkEndedAt = Date.now()
      expect(
        (await request(cluster, A, '/auth/members/sign-out-everywhere', cookieA, {})).status,
      ).toBe(200)
      await until(
        () => bulkA.ended() !== undefined && bulkB.ended() !== undefined,
        Math.max(1, bound - (Date.now() - bulkEndedAt)),
      )
      expect(Date.now() - bulkEndedAt).toBeLessThan(bound)
      await inB.ping()
      expect(inB.ended()).toBeUndefined()
      await apiHasNoRegistry(cluster)
    } finally {
      for (const socket of sockets) socket.terminate()
      await cluster.close()
    }
  }, 120_000)
}
