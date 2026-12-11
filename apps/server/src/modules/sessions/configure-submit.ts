/**
 * `sessions.configure` as a `session.configure` machine command (POD-6416, POD-8065): the route
 * creates the command's record as its caller and answers the old shape once the record has
 * ended. It never asks the driver itself, and holds no session object.
 */
import { randomUUID } from 'node:crypto'
import { asMutationId, mintDeviceId, type SessionId } from '@podium/model'
import { SessionConfigureCommandResult } from '@podium/protocol/daemon'
import type { CommandPrincipal } from '../../command-principal'
import type { RecordServices } from '../effects/record-services'
import { SESSION_CONFIGURE_KIND } from './model-commands'
import type { ConfigureOutcome } from './runtime-gateway'

export { SESSION_CONFIGURE_KIND }
/** How long the old route waits for its record to settle. */
export const SESSION_CONFIGURE_WAIT_MS = 30_000

/** A refusal the driver gave, kept on the failed command's result. */
function driverRefusal(result: unknown): ConfigureOutcome | undefined {
  if (result === null || typeof result !== 'object' || !('reason' in result)) return undefined
  const { reason, detail } = result as { reason?: unknown; detail?: unknown }
  if (typeof reason !== 'string') return undefined
  return {
    reason: reason as Extract<ConfigureOutcome, { reason: unknown }>['reason'],
    ...(typeof detail === 'string' ? { detail } : {}),
  }
}

/**
 * `sessions.configure` through the machine command, as its caller: create a `session.configure`
 * record and answer the old shape once it settles.
 */
export async function configureThroughEffect(
  /** The api services: the record is created and read on rows, in any process (POD-8161). */
  modules: RecordServices,
  principal: CommandPrincipal,
  input: { sessionId: SessionId; model?: string; effort?: string },
): Promise<ConfigureOutcome> {
  const effects = modules.effects
  const unknown: ConfigureOutcome = { reason: 'not_running', detail: 'unknown session' }
  if (principal.kind === 'system') return unknown
  const id = mintDeviceId('eff_')
  const { reply, cause } = await modules.syncWrite.submitDetailed(
    {
      mutationId: asMutationId(`mut_configure_${randomUUID()}`),
      command: 'effects.create',
      version: 1,
      input: {
        id,
        kind: SESSION_CONFIGURE_KIND,
        target: { kind: 'session', id: input.sessionId },
        input: {
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
        },
      },
    },
    principal,
    'trpc',
  )
  if (reply.outcome !== 'applied') {
    if (cause !== undefined) throw cause
    // The route's gate passed on this full id a moment ago: a refusal on the
    // target now is a session gone out of reach, which reads as an unknown one.
    if (reply.refusal.kind === 'unauthorized' || reply.refusal.kind === 'target-not-found') {
      return unknown
    }
    // A session that does not run, or is moving, says so in the refusal's message.
    const message = 'message' in reply.refusal ? reply.refusal.message : undefined
    return {
      reason: 'not_running',
      detail: message ?? `the change was refused (${reply.refusal.kind})`,
    }
  }
  const row = await effects.awaitSettled(id, SESSION_CONFIGURE_WAIT_MS)
  if (row?.status === 'succeeded') {
    const granted = SessionConfigureCommandResult.safeParse(row.result)
    if (granted.success) return { ok: true, effective: granted.data.effective }
  }
  if (row !== undefined && row.status !== 'pending' && row.status !== 'running') {
    return (
      driverRefusal(row.result) ?? {
        reason: 'not_running',
        detail: row.error?.message ?? `the change ended ${row.status}`,
      }
    )
  }
  return {
    reason: 'not_running',
    detail: `the change is ${row?.status ?? 'still pending'}; it was not confirmed in time`,
  }
}
