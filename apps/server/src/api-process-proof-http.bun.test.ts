import { expect, test } from 'bun:test'
import { asMachineId, asSessionId, asWorkspaceId } from '@podium/model'
import { mintSigningKeyPair } from '@podium/runtime/signing'
import { FakeClient } from './test-support/many-workspaces/driver'

async function call(response: Response) {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => response })
  const client = new FakeClient(
    {
      index: 0,
      id: asWorkspaceId('ws_http'),
      marker: 'mwmark-000-',
      email: 'person@example.com',
      password: 'fixture-password',
      machineId: asMachineId('machine-http'),
      key: mintSigningKeyPair(),
      sessionId: asSessionId('session-http'),
      cwd: '/work/http',
      members: [],
    },
    () => server.url.origin,
    { foreignRecords: 0, foreignBytes: 0, foreignDaemonFrames: 0 },
  )
  try {
    return await client.call(
      'sessions.rename',
      { sessionId: client.sessionId, name: 'renamed' },
      'mutation',
    )
  } finally {
    await server.stop(true)
  }
}

test('harness retains workspace admission refusals before tRPC without retrying them', async () => {
  const body = { error: 'workspace_http_limit', message: 'mwmark-001-refused' }
  expect(await call(Response.json(body, { status: 429, headers: { 'retry-after': '1' } }))).toEqual(
    {
      ok: false,
      status: 429,
      code: 'workspace_http_limit',
      text: JSON.stringify(body),
      full: JSON.stringify(body),
      foreign: 1,
    },
  )
})

test('harness retains an unreachable upstream answer from the router', async () => {
  const body = { error: 'upstream_unreachable' }
  expect(await call(Response.json(body, { status: 502 }))).toMatchObject({
    ok: false,
    status: 502,
    code: 'upstream_unreachable',
    text: JSON.stringify(body),
  })
})

test('harness preserves a tRPC refusal and a successful answer', async () => {
  expect(
    await call(
      Response.json(
        [
          {
            error: {
              message: 'Access refused',
              code: -32003,
              data: { code: 'FORBIDDEN', httpStatus: 403 },
            },
          },
        ],
        { status: 403 },
      ),
    ),
  ).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN', text: 'Access refused' })
  expect(await call(Response.json([{ result: { data: { name: 'renamed' } } }]))).toMatchObject({
    ok: true,
    status: 200,
    code: 'OK',
    value: { name: 'renamed' },
  })
})
