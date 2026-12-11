/**
 * THE API-ALONE HARNESS'S CLOUD CONTROL PLANE (POD-8364): a fake of the hosted control plane
 * (`cloud-runtime.ts`, `createHostedCloudRuntimeProvider`), which A, M and C are pointed at with
 * `PODIUM_CLOUD_PROVIDER=hosted`, so `cloud.createAgent`, `cloud.wake` and `cloud.moveSession`
 * run their provisioning branch in an api process as in the combined one.
 *
 * A runtime it creates holds the request it was created from in its `metadata.request`: what a
 * process forwarded (the source session built from its rows, the repository, the issue) is part
 * of the answer the harness compares. Each create mints its runtime's id, as the control plane
 * does; the harness names it by creation order in each world.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** The runtime the fake holds from the start, of the workspace `seed` names: `cloud.wake`'s. */
export const API_ALONE_WAKE_RUNTIME = 'rt-api-alone-wake'

const TOKEN = 'api-alone-cloud-token'
const CREATED_AT = '2026-12-01T00:00:00.000Z'

interface Runtime {
  readonly id: string
  readonly kind: 'cloud-agent' | 'cloud-machine'
  readonly tenantId: string
  state: 'provisioning' | 'running' | 'stopped'
  readonly provider: string
  readonly displayName: string
  readonly machineId: string
  readonly createdAt: string
  updatedAt: string
  readonly metadata: Record<string, unknown>
}

export interface ApiAloneCloud {
  /** The environment of a process that provisions through it. */
  readonly env: Readonly<Record<string, string>>
  /** Hold {@link API_ALONE_WAKE_RUNTIME}, stopped, for `tenantId` (the harness's workspace). */
  seed(tenantId: string): void
  close(): Promise<void>
}

async function bodyOf(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = ''
  for await (const chunk of request) text += String(chunk)
  return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

export async function startApiAloneCloud(): Promise<ApiAloneCloud> {
  const runtimes = new Map<string, Runtime>()
  let created = 0
  const create = (kind: Runtime['kind'], request: Record<string, unknown>): Runtime => {
    created += 1
    const id = `rt-api-alone-${created}`
    const runtime: Runtime = {
      id,
      kind,
      tenantId: String(request.tenantId),
      state: 'provisioning',
      provider: 'api-alone',
      displayName: String(request.displayName),
      machineId: `mach-cloud-api-alone-${created}`,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      metadata: { request },
    }
    runtimes.set(id, runtime)
    return runtime
  }

  const server: Server = createServer((request, response) => {
    void (async () => {
      if (request.headers.authorization !== `Bearer ${TOKEN}`) {
        return send(response, 401, { error: 'unauthorized' })
      }
      const path = new URL(request.url ?? '/', 'http://cloud.invalid').pathname
      const runtimeId = /^\/v1\/runtimes\/([^/]+)(\/(?:stop|wake))?$/.exec(path)
      if (request.method === 'GET' && path === '/v1/capabilities') {
        return send(response, 200, {
          provider: 'api-alone',
          cloudMachines: true,
          cloudAgents: true,
          previews: false,
          artifacts: false,
          wake: true,
          suspend: true,
          destroy: false,
        })
      }
      if (request.method === 'POST' && path === '/v1/cloud-agents') {
        return send(response, 200, create('cloud-agent', await bodyOf(request)))
      }
      if (request.method === 'POST' && path === '/v1/cloud-machines') {
        return send(response, 200, create('cloud-machine', await bodyOf(request)))
      }
      if (runtimeId) {
        const runtime = runtimes.get(decodeURIComponent(runtimeId[1] ?? ''))
        if (runtime === undefined) return send(response, 404, { error: 'not_found' })
        if (request.method === 'GET' && runtimeId[2] === undefined) {
          return send(response, 200, runtime)
        }
        if (request.method === 'POST' && runtimeId[2] !== undefined) {
          runtime.state = runtimeId[2] === '/wake' ? 'running' : 'stopped'
          return send(response, 200, runtime)
        }
      }
      return send(response, 400, { error: 'invalid_request' })
    })().catch(() => send(response, 400, { error: 'invalid_request' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    env: {
      PODIUM_CLOUD_PROVIDER: 'hosted',
      PODIUM_CLOUD_API_URL: `http://127.0.0.1:${port}`,
      PODIUM_CLOUD_INTERNAL_TOKEN: TOKEN,
    },
    seed(tenantId) {
      runtimes.set(API_ALONE_WAKE_RUNTIME, {
        id: API_ALONE_WAKE_RUNTIME,
        kind: 'cloud-agent',
        tenantId,
        state: 'stopped',
        provider: 'api-alone',
        displayName: 'api-alone wake',
        machineId: 'mach-cloud-api-alone-wake',
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        metadata: {},
      })
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
