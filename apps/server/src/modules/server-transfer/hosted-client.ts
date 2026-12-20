/**
 * THE SOURCE SERVER'S CLIENT OF THE HOSTED IMPORT ROUTES (POD-9041). The server process that
 * owns the move calls them over HTTPS with the import grant as the bearer; the contract is
 * POD-9040's, read in `@podium/protocol` workspace-import.ts.
 *
 * Every answer is parsed with the contract's schema. A refusal becomes a `HostedRefusal` with
 * the hosted side's code and plain words; a request that got no answer becomes
 * `target-unreachable`. The grant is never part of an error, a log line or a thrown text:
 * errors are built from the route name, the HTTP status and the hosted refusal only.
 */

import {
  type TranscriptEntry,
  TranscriptFileAnswer,
  TranscriptPlanAnswer,
  TranscriptProof,
  WORKSPACE_IMPORT_PATH,
  WorkspaceImportBeginAnswer,
  WorkspaceImportRefusal,
  WorkspaceImportStatusAnswer,
  WorkspaceImportStepAnswer,
} from '@podium/protocol'
import type { SealedVaultKey } from '@podium/runtime/vault-key-handover'
import { z } from 'zod'
import { ServerTransferError } from './errors'
import { TRANSFER_FAILURE_CODES, type TransferFailureCode } from './types'

const REQUEST_TIMEOUT_MS = 30_000
const PART_TIMEOUT_MS = 5 * 60_000

/** The hosted side refused: `refusal` is its code, the message its plain words. */
export class HostedRefusal extends ServerTransferError {
  constructor(
    readonly refusal: string,
    message: string,
    readonly status: number,
    readonly state?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(failureCodeOf(refusal), message)
    this.name = 'HostedRefusal'
  }

  /** The import finished at the hosted side: every route answers so from then on. */
  get finished(): boolean {
    return this.refusal === 'grant-used' && this.state === 'finished'
  }

  /** The grant is unknown, expired or revoked (after an abort it is unknown). */
  get grantGone(): boolean {
    return (
      this.refusal === 'grant-invalid' ||
      this.refusal === 'grant-expired' ||
      this.refusal === 'grant-revoked'
    )
  }
}

function failureCodeOf(refusal: string): TransferFailureCode {
  switch (refusal) {
    case 'grant-invalid':
    case 'grant-used':
    case 'grant-expired':
    case 'grant-too-short':
    case 'grant-revoked':
      return TRANSFER_FAILURE_CODES.GRANT_REFUSED
    case 'schema-level':
      return TRANSFER_FAILURE_CODES.SCHEMA_LEVEL
    case 'too-large':
    case 'package-too-large':
    case 'plan-limit':
      return TRANSFER_FAILURE_CODES.TARGET_TOO_SMALL
    case 'vault-key':
      return TRANSFER_FAILURE_CODES.VAULT_CHECK_FAILED
    default:
      return TRANSFER_FAILURE_CODES.TARGET_REJECTED
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

export type HostedStatus = z.infer<typeof WorkspaceImportStatusAnswer>
export type HostedBegin = z.infer<typeof WorkspaceImportBeginAnswer>

const VersionAnswer = z.object({ appUrl: z.string() })
const PartAnswer = z.object({ index: z.number().int(), held: z.literal(true) }).passthrough()
const HeldAnswer = z.object({ held: z.literal(true) }).passthrough()

export interface HostedImportClient {
  /** Browser origin advertised by the hosted API at `/version`. */
  appUrl(): Promise<string>
  prepareTranscripts(
    grant: string,
    entries: TranscriptEntry[],
  ): Promise<z.infer<typeof TranscriptPlanAnswer>>
  transcriptFile(
    grant: string,
    offset: number,
    version: string,
    bytes?: Uint8Array,
    rangeStart?: number,
  ): Promise<TranscriptFileAnswer>
  verifyTranscripts(grant: string, receipts: string): Promise<TranscriptProof>
  begin(
    grant: string,
    body: { manifest: string; figures: { members: number; machines: number } },
  ): Promise<HostedBegin>
  putPart(grant: string, index: number, bytes: Uint8Array): Promise<void>
  status(grant: string): Promise<HostedStatus>
  vaultKey(grant: string, sealed: SealedVaultKey): Promise<void>
  finish(grant: string, moverMemberId: string): Promise<string>
  abort(grant: string): Promise<string>
}

export function hostedImportClient(
  origin: string,
  fetchImpl: FetchLike = fetch,
): HostedImportClient {
  const root = origin.replace(/\/$/, '')
  const base = `${root}${WORKSPACE_IMPORT_PATH}`
  const unreachable = (route: string, reason: string) =>
    new ServerTransferError(
      TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE,
      `Podium Cloud at ${origin} did not answer (${route}: ${reason})`,
    )

  async function call<T>(
    route: string,
    path: string,
    grant: string,
    schema: z.ZodType<T>,
    init: { method: string; body?: BodyInit; headers?: Record<string, string>; timeoutMs?: number },
  ): Promise<T> {
    let response: Response
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: init.method,
        headers: { authorization: `Bearer ${grant}`, ...(init.headers ?? {}) },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : 'error'
      throw unreachable(route, name === 'TimeoutError' ? 'timed out' : 'no connection')
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      throw unreachable(route, `HTTP ${response.status} without an answer of the import routes`)
    }
    if (!response.ok) {
      const refused = WorkspaceImportRefusal.safeParse(body)
      // Gateway JSON can also have error and message. The import service's only
      // own 503 is the plan lookup refusal from begin.
      const limitsUnavailable = refused.success && refused.data.error === 'limits-unavailable'
      // The import routes' own 500 `internal` is a step that failed there and asks to be tried
      // again (its database restarting, say): every one of these steps replays.
      const stepFailedThere =
        response.status === 500 && refused.success && refused.data.error === 'internal'
      if (
        ['begin', 'part', 'finish', 'status', 'transcripts'].includes(route) &&
        (response.status === 502 ||
          response.status === 504 ||
          stepFailedThere ||
          (response.status === 503 && !limitsUnavailable))
      ) {
        throw unreachable(route, `HTTP ${response.status}`)
      }
      if (refused.success) {
        const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN)
        throw new HostedRefusal(
          refused.data.error,
          refused.data.message,
          response.status,
          refused.data.state,
          Number.isFinite(retryAfter) ? retryAfter : refused.data.retryAfterSeconds,
        )
      }
      throw new ServerTransferError(
        TRANSFER_FAILURE_CODES.TARGET_REJECTED,
        `Podium Cloud refused ${route} with HTTP ${response.status}`,
      )
    }
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      throw new ServerTransferError(
        TRANSFER_FAILURE_CODES.TARGET_REJECTED,
        `Podium Cloud answered ${route} with HTTP ${response.status} in a shape this server does not read`,
      )
    }
    return parsed.data
  }

  const json = (body: unknown) => ({
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

  return {
    async appUrl() {
      let response: Response
      try {
        response = await fetchImpl(`${root}/version`, {
          method: 'GET',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
      } catch {
        throw unreachable('version', 'no connection')
      }
      if (!response.ok) throw unreachable('version', `HTTP ${response.status}`)
      const version = VersionAnswer.safeParse(await response.json().catch(() => null))
      if (version.success && URL.canParse(version.data.appUrl)) {
        const url = new URL(version.data.appUrl)
        if (url.protocol === 'https:' && url.href === `${url.origin}/` && url.origin !== root) {
          return url.origin
        }
      }
      throw new ServerTransferError(
        TRANSFER_FAILURE_CODES.TARGET_REJECTED,
        'Podium Cloud did not advertise a valid HTTPS app address at /version',
      )
    },
    prepareTranscripts: (grant, entries) =>
      call('transcripts', '/transcript-inventory', grant, TranscriptPlanAnswer, {
        method: 'POST',
        ...json(entries),
        timeoutMs: PART_TIMEOUT_MS,
      }),
    async transcriptFile(grant, offset, version, bytes, rangeStart) {
      const answer = await call(
        'transcripts',
        `/transcripts/${offset}`,
        grant,
        TranscriptFileAnswer,
        {
          method: bytes === undefined ? 'GET' : 'PUT',
          headers: {
            'x-transcript-version': version,
            'content-type': 'application/octet-stream',
            ...(rangeStart === undefined ? {} : { 'x-transcript-range-start': String(rangeStart) }),
          },
          ...(bytes === undefined ? {} : { body: new Uint8Array(bytes) }),
          timeoutMs: PART_TIMEOUT_MS,
        },
      )
      return answer
    },
    verifyTranscripts: (grant, receipts) =>
      call('transcripts', '/transcripts/verify', grant, TranscriptProof, {
        method: 'POST',
        ...json({ receipts }),
        timeoutMs: PART_TIMEOUT_MS,
      }),
    begin: (grant, body) =>
      call('begin', '/begin', grant, WorkspaceImportBeginAnswer, { method: 'POST', ...json(body) }),
    async putPart(grant, index, bytes) {
      const answer = await call('part', `/parts/${index}`, grant, PartAnswer, {
        method: 'PUT',
        body: new Uint8Array(bytes),
        headers: { 'content-type': 'application/octet-stream' },
        timeoutMs: PART_TIMEOUT_MS,
      })
      if (answer.index !== index) {
        throw new ServerTransferError(
          TRANSFER_FAILURE_CODES.TARGET_REJECTED,
          `Podium Cloud answered part ${index} for another part`,
        )
      }
    },
    status: (grant) =>
      call('status', '/status', grant, WorkspaceImportStatusAnswer, { method: 'GET' }),
    async vaultKey(grant, sealed) {
      await call('vault-key', '/vault-key', grant, HeldAnswer, { method: 'POST', ...json(sealed) })
    },
    async finish(grant, moverMemberId) {
      const answer = await call('finish', '/finish', grant, WorkspaceImportStepAnswer, {
        method: 'POST',
        ...json({ moverMemberId }),
      })
      return answer.state
    },
    async abort(grant) {
      const answer = await call('abort', '/abort', grant, WorkspaceImportStepAnswer, {
        method: 'POST',
        ...json({}),
      })
      return answer.state
    },
  }
}
