import { credentialRefusalOfCode } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { credentialRefusedError } from '../credentials/refusal-error'

/** The record code of a launch that failed rather than refused. */
export const LAUNCH_FAULT = 'failed'

/** The record code of a launch refused in its caller's words. */
export const LAUNCH_REFUSED = 'refused'

/**
 * What a refused launch's record carries beside its error (POD-8161): the tRPC code its refusal
 * was thrown with, so the caller that waits for the record, in any process, answers with the
 * same code as the start's own refusal. Absent: `PRECONDITION_FAILED`.
 */
export interface LaunchRefusalResult {
  readonly refusedAs: TRPCError['code']
}

const refusedAsOf = (result: unknown): TRPCError['code'] | undefined => {
  const code = (result as Partial<LaunchRefusalResult> | null | undefined)?.refusedAs
  return typeof code === 'string' ? (code as TRPCError['code']) : undefined
}

/**
 * The error a failed launch's caller gets, from its record alone (POD-8161: the start runs in
 * the machine process, the caller waits in any process): a credential refusal as the refusal
 * error it was (its code names it), any other refusal in its own words and with its own tRPC
 * code, and a fault as a plain error, which every transport answers with a generic sentence
 * (POD-7617).
 */
export function launchErrorOfRecord(
  row: {
    readonly error?: { readonly code: string; readonly message: string } | undefined
    readonly result?: unknown
  },
  fallback: string,
): Error {
  const message = row.error?.message ?? fallback
  if (row.error === undefined || row.error.code === LAUNCH_FAULT) return new Error(message)
  const refusal = credentialRefusalOfCode(row.error.code)
  if (refusal !== undefined) return credentialRefusedError(refusal, message)
  return new TRPCError({ code: refusedAsOf(row.result) ?? 'PRECONDITION_FAILED', message })
}
