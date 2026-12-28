/**
 * UNTIL WHEN AN ASSISTANT STAYS SIGNED IN (POD-9279).
 *
 * A connection is live until its person revokes it, but the assistant can only use it while the
 * platform's sign-in server renews its tokens. Those tokens are the platform's rows. They end
 * after a month without use, and the platform withdraws them when one is used twice. Settings
 * must not show such a connection as working, so it asks the platform each time and keeps
 * nothing: a stored copy would be wrong exactly when it matters.
 */
import type { AssistantConnectionId, WorkspaceId } from '@podium/model'
import type { PodiumPlugin } from '../../plugins'

/**
 * The platform's answer: for each connection that can still act without its person, the ISO time
 * until which it can. A connection whose sign-in is over, or was never finished, is left out.
 */
export type AssistantSignIns = (input: {
  readonly workspaceId: WorkspaceId
  readonly connectionIds: readonly AssistantConnectionId[]
}) => Promise<ReadonlyMap<AssistantConnectionId, string>>

export type SignInState =
  /** Works until then; every use moves the time. */
  | { readonly state: 'active'; readonly until: string }
  /** Its person must connect the assistant again. */
  | { readonly state: 'ended' }
  /** No platform here answers for sign-ins. */
  | { readonly state: 'unknown' }

/** The state of each of these connections' sign-ins at `now`. */
export type SignInStatesOf = (
  ids: readonly AssistantConnectionId[],
  now: number,
) => Promise<ReadonlyMap<AssistantConnectionId, SignInState>>

/** The first plugin that answers for sign-ins, for one workspace; undefined when none does. */
export function assistantSignInsOf(
  plugins: readonly Pick<PodiumPlugin, 'assistantSignIns'>[] | undefined,
  workspaceId: WorkspaceId,
): SignInStatesOf | undefined {
  const plugin = plugins?.find((each) => each.assistantSignIns !== undefined)
  if (!plugin) return undefined
  return async (connectionIds, now) => {
    const until = await plugin.assistantSignIns?.({ workspaceId, connectionIds })
    return new Map(
      connectionIds.map((id): [AssistantConnectionId, SignInState] => {
        const at = until?.get(id)
        return [
          id,
          at !== undefined && Date.parse(at) > now
            ? { state: 'active', until: at }
            : { state: 'ended' },
        ]
      }),
    )
  }
}
