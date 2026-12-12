/**
 * THE POSTGRES WAKE-UP TRANSPORT [POD-7292, POD-6954 design 4.2].
 *
 * The only file that names `LISTEN` or `NOTIFY` (`workspace-wake-up-guard.test.ts` holds
 * the repository to that). The rest of the server sees {@link WakeUpTransport}.
 *
 * LISTEN ON ONE DEDICATED DIRECT CONNECTION PER PROCESS. A pooler in transaction mode
 * (PgBouncer's port, which the store's pool may be on: `executor/pg-driver.ts`) hands each
 * transaction a different server connection, so a `LISTEN` there listens on a connection
 * the process no longer holds. The listener is a postgres.js client of exactly one
 * connection on the direct URL (`PODIUM_DATABASE_DIRECT_URL`; the store's URL when unset,
 * which is right whenever that URL is not a pooler), outside the store's pool.
 *
 * NOTIFY AFTER THE COMMIT, AS ITS OWN STATEMENT. A commit that contains `NOTIFY` takes a
 * global lock (the notification queue's), which serialises every such commit in the
 * cluster. So the notify is never part of a write: it goes out on a client of its own (one
 * pooled connection, opened at the first publish) that runs nothing else and never opens a
 * transaction, from a post-commit effect, as one autocommitted statement. One statement
 * carries every workspace id the hub batched in a tick, one notification per id, so a
 * burst of commits takes the global lock once. The payload is the workspace id and nothing
 * else.
 *
 * ONE CHANNEL PER SIGNAL. The log's ({@link WAKE_UP_CHANNEL}), the machine nudges'
 * ({@link MACHINE_NUDGE_CHANNEL}, POD-7688) and member access' ({@link MEMBER_ACCESS_CHANNEL},
 * POD-7288), all listened to on the one listener connection. The channel says which signal a
 * notification is; the payload is the signal's key (`WakeUpKey`): the bare workspace id, or
 * for member access the workspace and the member.
 *
 * RECONNECT. When the listener's connection closes it is reopened with a bounded backoff
 * and `LISTEN` is sent again; once that succeeds the hub polls every subscribed workspace
 * once, because a notification sent while nobody listened is gone.
 */

import { createLogger } from '@podium/logger'
import postgres from 'postgres'
import { PG_CONNECTION_PARAMETERS } from './executor/pg-types'
import type { WakeUpSignal, WakeUpTransport } from './workspace-wake-up'

const log = createLogger('server:wake-up')

/** The one channel every process listens on. The payload names the workspace. */
export const WAKE_UP_CHANNEL = 'podium_workspace_wake_up'
/** The channel of the machine-nudge signal (POD-7688). The payload names the workspace. */
export const MACHINE_NUDGE_CHANNEL = 'podium_machine_nudge'
/** The channel of the member-access signal (POD-7288). The payload names workspace and member. */
export const MEMBER_ACCESS_CHANNEL = 'podium_member_access'
/** The channel of the job signal (POD-7291). The payload names the workspace. */
export const JOB_CHANNEL = 'podium_job_due'
/** The channel of the visibility signal (POD-7766). The payload names workspace and member. */
export const VISIBILITY_CHANNEL = 'podium_visibility'
/** The channel of the workspace-state signal (POD-8490). The payload is the workspace id. */
export const WORKSPACE_STATE_CHANNEL = 'podium_workspace_state'

const CHANNEL_OF: Readonly<Record<WakeUpSignal, string>> = {
  log: WAKE_UP_CHANNEL,
  'machine-nudge': MACHINE_NUDGE_CHANNEL,
  'member-access': MEMBER_ACCESS_CHANNEL,
  job: JOB_CHANNEL,
  visibility: VISIBILITY_CHANNEL,
  effect: 'podium_effect_changed',
  credential: 'podium_credential_changed',
  'saved-reading': 'podium_saved_reading',
  'machine-link': 'podium_machine_link',
  'client-log-level': 'podium_client_log_level',
  'workspace-state': WORKSPACE_STATE_CHANNEL,
}
const SIGNAL_OF: ReadonlyMap<string, WakeUpSignal> = new Map(
  Object.entries(CHANNEL_OF).map(([signal, channel]) => [channel, signal as WakeUpSignal]),
)

/** The listener connection's `application_name`, so an operator (or a test) can find it. */
export const WAKE_UP_LISTENER_APPLICATION = 'podium-wake-up-listener'
const WAKE_UP_NOTIFIER_APPLICATION = 'podium-wake-up-notifier'

/**
 * One notification per id, in one autocommitted statement. The ids travel as text: a
 * parameter Postgres describes as `json` would be JSON-encoded again by postgres.js's
 * default serializer, and arrive as a JSON string instead of an array.
 */
const NOTIFY_EACH =
  'SELECT pg_notify($1, ids.id) FROM json_array_elements_text(CAST(CAST($2 AS text) AS json)) AS ids(id)'
const LISTENS = Object.values(CHANNEL_OF).map((channel) => `LISTEN ${channel}`)

/**
 * The listener's options. `onnotify` is postgres.js's own hook (its `listen` helper is
 * built on it) but missing from its types. The helper itself is not used: when its
 * re-LISTEN after a dropped connection fails, it gives up silently.
 */
type ListenerOptions = postgres.Options<Record<string, never>> & {
  readonly onnotify: (channel: string, payload: string) => void
}

export interface PgWakeUpTransportOptions {
  /** Where the listener connects: a direct connection, never a transaction pooler. */
  readonly listenUrl: string
  /** Where notifications are sent from; may be the pooler. */
  readonly notifyUrl: string
  /** Seconds a connection may take to open. Default 10. */
  readonly connectTimeoutSeconds?: number
  /** Reconnect delays of the listener: first and largest, in ms. Default 100 and 5,000. */
  readonly reconnectDelayMs?: { readonly initial: number; readonly max: number }
}

export function pgWakeUpTransport(options: PgWakeUpTransportOptions): WakeUpTransport {
  const connectTimeout = options.connectTimeoutSeconds ?? 10
  const initialDelay = options.reconnectDelayMs?.initial ?? 100
  const maxDelay = options.reconnectDelayMs?.max ?? 5_000
  let closed = false
  let listener: postgres.Sql | undefined
  let notifier: postgres.Sql | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let listening: Promise<void> | undefined

  const openNotifier = (): postgres.Sql =>
    (notifier ??= postgres(options.notifyUrl, {
      max: 1,
      prepare: true,
      connect_timeout: connectTimeout,
      connection: { ...PG_CONNECTION_PARAMETERS, application_name: WAKE_UP_NOTIFIER_APPLICATION },
      onnotice: () => undefined,
    }))

  return {
    kind: 'postgres',

    listen(receive, onReady, onDisconnected) {
      if (listener !== undefined || closed) return
      let delay = initialDelay
      const subscribe = async (): Promise<void> => {
        if (closed || listener === undefined) return
        try {
          for (const statement of LISTENS) await listener.unsafe(statement)
          delay = initialDelay
          onReady()
        } catch (err) {
          if (closed) return
          onDisconnected?.()
          log.warn('workspace wake-up listener could not listen; retrying', { delayMs: delay, err })
          scheduleRelisten()
        }
      }
      const scheduleRelisten = (): void => {
        if (closed || reconnectTimer !== undefined) return
        const wait = delay
        delay = Math.min(maxDelay, delay * 2)
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined
          listening = subscribe()
        }, wait)
        reconnectTimer.unref?.()
      }
      const listenerOptions: ListenerOptions = {
        max: 1,
        // The listen state belongs to the connection: never recycle it on our own (no
        // idle timeout is the default; the default lifetime is 30 to 60 minutes).
        max_lifetime: null,
        prepare: false,
        fetch_types: false,
        connect_timeout: connectTimeout,
        connection: {
          ...PG_CONNECTION_PARAMETERS,
          application_name: WAKE_UP_LISTENER_APPLICATION,
        },
        onnotice: () => undefined,
        onnotify: (channel, payload) => {
          const signal = SIGNAL_OF.get(channel)
          if (signal !== undefined && payload.length > 0) receive(payload, signal)
        },
        // The connection dropped (the server restarted, the network, a terminated
        // backend). postgres.js reconnects at the next statement; the LISTEN is ours.
        onclose: () => {
          if (closed) return
          onDisconnected?.()
          log.info('workspace wake-up listener connection closed; listening again')
          scheduleRelisten()
        },
      }
      listener = postgres(
        options.listenUrl,
        listenerOptions as postgres.Options<Record<string, never>>,
      )
      listening = subscribe()
    },

    async send(keys, signal) {
      if (closed || keys.length === 0) return
      await openNotifier().unsafe(NOTIFY_EACH, [CHANNEL_OF[signal], JSON.stringify(keys)], {
        prepare: true,
      })
    },

    async close() {
      if (closed) return
      closed = true
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      await listening?.catch(() => undefined)
      await Promise.all([listener?.end({ timeout: 5 }), notifier?.end({ timeout: 5 })])
    },
  }
}
