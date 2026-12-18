/**
 * Web binding for the shared client store (arch-v2 P3, issue #192): the
 * provider + optimistic actions moved to @podium/client-core/react, generic
 * over the structural PodiumClientApi seam. This shim binds it to the web's
 * AppRouter-typed tRPC client (from @podium/api-types), sonner toasts, and formatAppError,
 * and re-exports the typed hooks so existing `./store` imports keep working.
 */

import type { FeedSharePort } from '@podium/client-core/live-connection'
import { setSwitchTraceReporter } from '@podium/client-core/perf'
import { type ClientPrincipal, principalKey } from '@podium/client-core/principal'
import { StoreProvider as CoreStoreProvider, type NoticeSink } from '@podium/client-core/react'
import type {
  CreateEngineOutbox,
  CreateReplicaForPrincipal,
} from '@podium/client-core/runtime-root'
import type { FeedSinkPort } from '@podium/client-core/socket-transport'
import type { JSX, ReactNode } from 'react'
import { useEffect, useMemo } from 'react'
import { toast } from 'sonner'
import { expireSignedInRuntime } from '@/lib/account-context'
import { elidePathHead, looksLikePath } from '@/lib/notice-path'
import { registerReloadPreparation } from '@/lib/reload-preparation'
import { formatAppError } from './AppErrorPage'
import { attachWorklistPool } from './store-worklist-pool'
import { makeTrpc, type ServerOrigin, type Trpc } from './trpc'

export type { UserFocus } from '@podium/client-core/react'
export type { IssueViewModel, IssueWithBodies } from '@podium/client-core/replica'
export type { MainView } from '@podium/client-core/router'
export type { FileTab } from '@podium/client-core/values'

const NOTICES: NoticeSink = {
  error: (message, id) => (id === undefined ? toast.error(message) : toast.error(message, { id })),
  dismissError: (id) => {
    toast.dismiss(id)
  },
  info: (message, description) =>
    toast(message, description ? { description: describeNotice(description) } : undefined),
}

/**
 * One notice — a session's worktree move — passes a raw absolute path where
 * every other one passes a sentence. A path gets the mono lane, shortened at a
 * separator with the whole thing on hover; prose is left exactly as it is
 * (POD-1159). `bdi` keeps the string logically LTR inside the lane's RTL
 * ellipsis trick.
 */
function describeNotice(description: string): ReactNode {
  if (!looksLikePath(description)) return description
  return (
    <span className="cn-toast-path" title={description}>
      <bdi>{elidePathHead(description)}</bdi>
    </span>
  )
}

export function StoreProvider({
  principal,
  config,
  api,
  onFatalError,
  createReplicaFn,
  feed,
  feedShare,
  createOutboxFn,
  makeSocket,
  resolveLive,
  children,
}: {
  /** The authenticated principal (from `/auth/status` via the boot gate).
   *  `null` until it settles — the core provider then builds nothing. */
  principal: ClientPrincipal | null
  config: ServerOrigin
  onFatalError: (message: string) => void
  /** Demo-mode seam (POD-5277 `?demo=1`): a stubbed API that answers locally
   *  instead of reaching the server. Production always builds its own client
   *  from the config origin. */
  api?: Trpc
  /** Required private-replica facade. AppShell cannot mount this provider until
   *  its principal-bound kernel assembly has opened successfully. */
  createReplicaFn: CreateReplicaForPrincipal
  /** Kernel feed paired with the private replica facade. */
  feed?: FeedSinkPort
  /** One feed socket per browser profile (POD-7889), paired with `feed`. */
  feedShare?: FeedSharePort
  /** Kernel Outbox factory paired with the kernel replica assembly. */
  createOutboxFn?: CreateEngineOutbox
  makeSocket?: import('@podium/client-core/socket-transport').SocketHubOptions['makeSocket']
  /** The live directory, asked before every `/client` dial (POD-9105). */
  resolveLive?: import('@podium/client-core/socket-transport').SocketHubOptions['resolveLive']
  children: ReactNode
}): JSX.Element {
  // Fenced to the principal (POD-6292): this client's calls are this member's,
  // and a refusal as someone else's ends this member's runtime.
  const account = principal === null ? undefined : principalKey(principal)
  const member = principal?.userId
  const trpc = useMemo(
    () =>
      api ??
      makeTrpc(
        config.httpOrigin,
        member === undefined || account === undefined
          ? {}
          : { member, onMemberRefused: () => expireSignedInRuntime(account) },
      ),
    [api, config.httpOrigin, member, account],
  )
  // Ship finalized client switch traces [POD-701] to the server: fire-and-forget,
  // never throws into the UI (the collector also swallows reporter errors).
  useEffect(() => {
    setSwitchTraceReporter((trace) => {
      void trpc.perf.report.mutate(trace).catch(() => {})
    })
    return () => setSwitchTraceReporter(null)
  }, [trpc])
  return (
    <CoreStoreProvider
      principal={principal}
      config={config}
      api={trpc}
      onFatalError={onFatalError}
      formatError={formatAppError}
      notices={NOTICES}
      createReplicaFn={createReplicaFn}
      feed={feed}
      feedShare={feedShare}
      createOutboxFn={createOutboxFn}
      makeSocket={makeSocket}
      resolveLive={resolveLive}
      attachRuntime={(runtime) => {
        const detachPool = attachWorklistPool(runtime, (error) => onFatalError(error.message))
        const detachReload = registerReloadPreparation(runtime.prepareReload)
        return () => {
          detachReload()
          detachPool()
        }
      }}
    >
      {children}
    </CoreStoreProvider>
  )
}

export { useDeviceState, useLive, useUi, useUiValue } from '@podium/client-core/react'
