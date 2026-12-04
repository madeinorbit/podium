import { TRPCError } from '@trpc/server'

/** The record code of a launch that failed rather than refused. */
export const LAUNCH_FAULT = 'failed'

/**
 * The error a failed launch's caller gets when the run's own error is not in
 * this process (`errorOf` no longer holds it, or another
 * process ran the record): a refusal in its own words, a fault as a plain error,
 * which every transport answers with a generic sentence (POD-7617).
 */
export function launchErrorOfRecord(
  row: { readonly error?: { readonly code: string; readonly message: string } | undefined },
  fallback: string,
): Error {
  const message = row.error?.message ?? fallback
  if (row.error === undefined || row.error.code === LAUNCH_FAULT) return new Error(message)
  return new TRPCError({ code: 'PRECONDITION_FAILED', message })
}
