/**
 * PODIUM'S CLIENT OF THE CLOUD CONTROL PLANE (design records docs/design/cloud-machines.md 9.1
 * and docs/design/cloud-sandboxes.md section 5).
 *
 * The control plane is the private podium-cloud service that creates, sleeps, wakes and deletes
 * the virtual machines behind cloud machines. Podium keeps what a member sees and decides in its
 * own rows (`cloud_machines`, `store/cloud-machines.ts`); the control plane keeps what the
 * infrastructure needs. Neither copies the other's tables.
 *
 * WHO CALLS THIS. Only the background worker's cloud machine jobs (`modules/cloud/jobs.ts`) and
 * the `cloud.capabilities` query. A request handler never calls the control plane for a power
 * change: it writes rows and a job (`modules/cloud/service.ts`). No call runs inside a
 * transaction, and each is bounded by {@link CLOUD_REQUEST_TIMEOUT_MS}.
 *
 * THE TENANT IS THE WORKSPACE. Every call but `capabilities` names it, and it is always the
 * workspace of the job or request, never a client field. A runtime of another tenant answers 404
 * like an unknown one, on the control plane's side.
 *
 * IDEMPOTENCY. `createMachine` and `requestOperation` send `Idempotency-Key:
 * <machineId>:<kind>:<generation>`, so a job that runs again after a crash or a lost answer gets
 * the first operation back instead of making a second machine.
 *
 * CONFIGURATION. `PODIUM_CLOUD_PROVIDER=hosted`, `PODIUM_CLOUD_API_URL` and
 * `PODIUM_CLOUD_INTERNAL_TOKEN`; without them the disabled provider answers, and every cloud
 * command refuses. The control plane's end reports come back on
 * `POST /internal/cloud-machines/operation-ended` (`modules/cloud/operation-ended-route.ts`).
 */
import { CLIENT_REFUSAL, type RefusalCode } from './client-refusal'

export type CloudRuntimeSize = 'small' | 'medium' | 'large'

// ---------------------------------------------------------------------------
// THE CONTROL PLANE'S WIRE (design record 9.1; podium-cloud apps/control-plane/openapi.json)
// ---------------------------------------------------------------------------

/** A runtime's state as the control plane reports it. */
export type CloudRuntimeWireState =
  | 'provisioning'
  | 'awake'
  | 'sleeping'
  | 'asleep'
  | 'waking'
  | 'restoring'
  | 'failed'
  | 'deleting'
  | 'deleted'
  | 'quarantined'

/** A stable code and the sentence a person reads. */
export interface CloudFailure {
  code: string
  message: string
}

export type CloudOperationKind =
  | 'create'
  | 'sleep'
  | 'wake'
  | 'delete'
  | 'restore'
  | 'backup'
  | 'update'
  | 'reset'
  | 'reboot'

/** The kinds `POST /v1/runtimes/:id/operations` accepts. */
export type CloudRequestableKind = 'wake' | 'sleep' | 'reboot' | 'restore' | 'delete'

export interface CloudOperation {
  id: string
  runtimeId: string
  kind: CloudOperationKind
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  error: CloudFailure | null
  createdAt: string
  finishedAt: string | null
}

export interface CloudRuntime {
  id: string
  tenantId: string
  ownerId: string
  podiumMachineId: string
  size: CloudRuntimeSize
  /** The provider (`cloudkin`, `boat`, …). Provisional until placement finishes. */
  provider: string
  /** The version of the image it was made from; null until it was made. */
  imageVersion: string | null
  state: CloudRuntimeWireState
  failure: CloudFailure | null
  /** The queued or running operation, else the latest one; null when none ever ran. */
  operation: CloudOperation | null
  createdAt: string
}

/** One sandbox provider as the control plane offers it, in the operator's order. */
export interface CloudProviderOffer {
  id: string
  name: string
  sizes: CloudRuntimeSize[]
  available: boolean
  /** Why it is not available now. */
  reason?: string
}

/** `GET /v1/capabilities`. */
export interface CloudCapabilities {
  enabled: boolean
  sizes: CloudRuntimeSize[]
  providers: CloudProviderOffer[]
  /** The current sandbox image: the harnesses it holds, by Podium's harness ids. */
  image: { harnesses: string[] }
}

/** A sandbox a start made, or a long-lived machine of a member (cloud-sandboxes.md 3.1). */
export type CloudRuntimePurpose = 'sandbox' | 'machine'

/** `POST /v1/cloud-machines`'s body. The tenant is always the workspace (design 9.1). */
export interface CloudMachineCreateRequest {
  tenantId: string
  ownerId: string
  podiumMachineId: string
  size: CloudRuntimeSize
  displayName: string
  purpose: CloudRuntimePurpose
  /** The provider the member asked for; absent: the control plane places it. */
  provider?: string
  /** Workspace preference for automatic placement, in descending priority. */
  providers?: string[]
  /** For the operator's view: the task's ref, `POD-12`. */
  labels: { issue?: string }
}

/**
 * Podium's client of the control plane. Every call but `capabilities` names the tenant, which
 * is always the workspace the caller acts for. `createMachine` and `requestOperation` carry an
 * `Idempotency-Key`, so a repeat after a lost answer returns the first operation.
 *
 * Refusals are thrown as {@link CloudControlPlaneError} (the route's status and `error` code);
 * a rejected token as {@link CloudRuntimeCredentialError}; a network failure or a timeout as
 * whatever `fetch` threw. Each request is bounded by {@link CLOUD_REQUEST_TIMEOUT_MS}.
 */
export interface CloudRuntimeProvider {
  /** False for the disabled provider: no control plane is configured. */
  readonly configured: boolean
  capabilities(): Promise<CloudCapabilities>
  createMachine(
    request: CloudMachineCreateRequest,
    idempotencyKey: string,
  ): Promise<{ runtime: CloudRuntime; operation: CloudOperation }>
  requestOperation(
    runtimeId: string,
    request: { tenantId: string; kind: CloudRequestableKind },
    idempotencyKey: string,
  ): Promise<{ operation: CloudOperation }>
  /** The tenant's runtimes, and the ones deleted in the last 7 days. */
  listRuntimes(tenantId: string): Promise<CloudRuntime[]>
  /** The operation, or null when the control plane does not know it for this tenant. */
  getOperation(tenantId: string, id: string): Promise<CloudOperation | null>
}

/** One request's bound (design record 5.5: a lifecycle job calls once, with a 10 s timeout). */
export const CLOUD_REQUEST_TIMEOUT_MS = 10_000

export interface HostedCloudRuntimeProviderOptions {
  baseUrl: string
  token: string
  fetch?: typeof fetch
  /** Per request; default {@link CLOUD_REQUEST_TIMEOUT_MS}. */
  timeoutMs?: number
}

/**
 * A refusal of the control plane: its status and its `error` code (`not_found`, `conflict`,
 * `idempotency_mismatch`, `quota_exceeded`, `invalid_request`, `unavailable`, …). `reason` is
 * the control plane's sentence for `quota_exceeded`, which a person may read; nothing else of
 * the body is kept.
 */
export class CloudControlPlaneError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly reason?: string,
  ) {
    super(`cloud control plane answered ${status}${code === undefined ? '' : ` (${code})`}`)
    this.name = 'CloudControlPlaneError'
  }
}

/** A provider's deliberate, actionable refusal. The message is authored for the
 * user, locally or in a documented provider user-message field, never arbitrary
 * response text, a stack or a driver error. Only these explicit refusals may
 * keep their text at the cloud service boundary. Provider token problems use
 * PRECONDITION_FAILED; UNAUTHORIZED means Podium's login expired. */
export class CloudRuntimeUserError extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return this.code
  }
  constructor(
    readonly code: 'BAD_REQUEST' | 'FORBIDDEN' | 'PRECONDITION_FAILED' | 'TOO_MANY_REQUESTS',
    message: string,
  ) {
    super(message)
    this.name = 'CloudRuntimeUserError'
  }
}

/** A server-wide credential failure, independent of any runtime's owner. */
export class CloudRuntimeCredentialError extends CloudRuntimeUserError {
  readonly status = 401

  constructor() {
    super(
      'PRECONDITION_FAILED',
      "The cloud service rejected this server's credentials; ask your admin to check the cloud settings.",
    )
    this.name = 'CloudRuntimeCredentialError'
  }
}

export class CloudRuntimeUnavailableError extends CloudRuntimeUserError {
  constructor() {
    super('PRECONDITION_FAILED', 'cloud runtime provider is not configured')
    this.name = 'CloudRuntimeUnavailableError'
  }
}

export const disabledCloudRuntimeProvider: CloudRuntimeProvider = {
  configured: false,
  async capabilities() {
    return { enabled: false, sizes: [], providers: [], image: { harnesses: [] } }
  },
  async createMachine() {
    throw new CloudRuntimeUnavailableError()
  },
  async requestOperation() {
    throw new CloudRuntimeUnavailableError()
  },
  async listRuntimes() {
    throw new CloudRuntimeUnavailableError()
  },
  async getOperation() {
    throw new CloudRuntimeUnavailableError()
  },
}

/** A stalled body must not hold the caller open after the error headers arrive.
 * Cancel via the reader, so the deadline also works with injected fetches that
 * do not implement AbortSignal. Cancellation itself is not awaited. */
async function readHostedCloudErrorBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined)
      void reader.cancel().catch(() => {})
    }, 5_000)
  })
  const read = async (): Promise<unknown> => {
    try {
      const decoder = new TextDecoder()
      let text = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return JSON.parse(text + decoder.decode()) as unknown
        text += decoder.decode(value, { stream: true })
      }
    } catch {
      return undefined
    }
  }
  try {
    return await Promise.race([read(), timeout])
  } finally {
    clearTimeout(timer)
    reader.releaseLock()
  }
}

export function createHostedCloudRuntimeProvider({
  baseUrl,
  token,
  fetch: fetchImpl = fetch,
  timeoutMs = CLOUD_REQUEST_TIMEOUT_MS,
}: HostedCloudRuntimeProviderOptions): CloudRuntimeProvider {
  const root = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const url = (path: string) => new URL(path.replace(/^\//, ''), root)

  async function send(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${token}`)
    if (init.body !== undefined) headers.set('content-type', 'application/json')
    return await fetchImpl(url(path), { ...init, headers, signal: AbortSignal.timeout(timeoutMs) })
  }

  /** A `/v1` call of the machine surface: a refusal is a {@link CloudControlPlaneError}. */
  async function call<T>(path: string, init: RequestInit = {}, legacyBody?: string): Promise<T> {
    const response = await send(path, init)
    if (!response.ok) {
      const body = await readHostedCloudErrorBody(response)
      const envelope =
        typeof body === 'object' && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {}
      if (response.status === 401 && envelope.error === 'unauthorized') {
        throw new CloudRuntimeCredentialError()
      }
      const code =
        typeof envelope.error === 'string' &&
        (envelope.error === 'no-capacity' || /^[a-z][a-z0-9_]{0,63}$/.test(envelope.error))
          ? envelope.error
          : undefined
      // Older control planes strictly reject the new field before accepting a
      // create. Replay only that refusal, once, with the original idempotency key.
      if (
        legacyBody &&
        response.status === 400 &&
        code === 'invalid_request' &&
        Array.isArray(envelope.issues) &&
        envelope.issues.length === 1 &&
        envelope.issues.some(
          (issue) =>
            issue?.code === 'unrecognized_keys' &&
            Array.isArray(issue.keys) &&
            issue.keys.length === 1 &&
            issue.keys[0] === 'providers',
        )
      )
        return call<T>(path, { ...init, body: legacyBody })
      const reason =
        code === 'quota_exceeded' && typeof envelope.reason === 'string'
          ? plainSentence(envelope.reason)
          : undefined
      throw new CloudControlPlaneError(response.status, code, reason)
    }
    return (await response.json()) as T
  }

  const tenant = (tenantId: string) => `tenantId=${encodeURIComponent(tenantId)}`

  return {
    configured: true,
    capabilities: async () => await call<CloudCapabilities>('/v1/capabilities'),
    createMachine: async (body, idempotencyKey) =>
      await call(
        '/v1/cloud-machines',
        {
          method: 'POST',
          headers: { 'idempotency-key': idempotencyKey },
          body: JSON.stringify(body),
        },
        body.providers ? JSON.stringify({ ...body, providers: undefined }) : undefined,
      ),
    requestOperation: async (runtimeId, body, idempotencyKey) =>
      await call(`/v1/runtimes/${encodeURIComponent(runtimeId)}/operations`, {
        method: 'POST',
        headers: { 'idempotency-key': idempotencyKey },
        body: JSON.stringify(body),
      }),
    listRuntimes: async (tenantId) =>
      (await call<{ runtimes: CloudRuntime[] }>(`/v1/runtimes?${tenant(tenantId)}`)).runtimes,
    async getOperation(tenantId, id) {
      try {
        return await call<CloudOperation>(
          `/v1/operations/${encodeURIComponent(id)}?${tenant(tenantId)}`,
        )
      } catch (error) {
        if (error instanceof CloudControlPlaneError && error.code === 'not_found') return null
        throw error
      }
    },
  }
}

/** A control-plane sentence a person may read: one line of plain text, at most 240 characters. */
function plainSentence(text: string): string | undefined {
  const trimmed = text.trim()
  return trimmed.length > 0 &&
    trimmed.length <= 240 &&
    !/[<>\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(trimmed)
    ? trimmed
    : undefined
}

export type CloudRuntimeEnv = Partial<Record<string, string | undefined>>

export function createCloudRuntimeProviderFromEnv(
  env: CloudRuntimeEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): CloudRuntimeProvider {
  if (env.PODIUM_CLOUD_PROVIDER !== 'hosted') return disabledCloudRuntimeProvider

  const baseUrl = env.PODIUM_CLOUD_API_URL
  const token = env.PODIUM_CLOUD_INTERNAL_TOKEN
  if (!baseUrl)
    throw new Error('PODIUM_CLOUD_API_URL is required when PODIUM_CLOUD_PROVIDER=hosted')
  if (!token) {
    throw new Error('PODIUM_CLOUD_INTERNAL_TOKEN is required when PODIUM_CLOUD_PROVIDER=hosted')
  }

  return createHostedCloudRuntimeProvider({ baseUrl, token, fetch: fetchImpl })
}
