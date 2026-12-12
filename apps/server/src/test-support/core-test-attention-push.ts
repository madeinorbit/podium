/** Observe real outbound push calls in a Core test without contacting external services. */
import { randomUUID } from 'node:crypto'
import { asUserId } from '@podium/model'
import type { SessionRegistry } from '../live/relay'
import { asSystemWrite } from '../plain-command-scope'
import type { SessionStore } from '../store'

const PUSH_MARK = 'test.attention-push'
export type CoreAttentionPushOp =
  | { action: 'configure' }
  | { action: 'pushes' }
  | { action: 'visible' }
  | { action: 'expire' }
  | { action: 'notice'; key: string; rollback?: boolean }

export interface CoreAttentionPush {
  readonly pid: number
  readonly title: string
  readonly topic: string
}

/**
 * What the helper reads: the workspace's store, and the live registry in a process that holds
 * one (POD-8102: a worker-only process holds none, and only reads and schedules rows).
 */
export interface CoreAttentionPushTarget {
  readonly store: SessionStore
  readonly registry: SessionRegistry | undefined
}

export function coreTestAttentionPush(targetReady: Promise<CoreAttentionPushTarget>) {
  const registryReady = targetReady.then((target) => {
    if (!target.registry) throw new Error('this core holds no live composition')
    return target.registry
  })
  // Observed when the store is read alone: a worker-only core never asks for the registry.
  registryReady.catch(() => undefined)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    if (input === 'https://ntfy.sh') {
      const store = (await targetReady).store
      const body = JSON.parse(String(init?.body)) as { topic: string; title: string }
      await store.database.jobs.schedule({
        workspace: '',
        kind: PUSH_MARK,
        key: randomUUID(),
        lane: 'worker',
        delayMs: 365 * 24 * 3_600_000,
        payloadJson: JSON.stringify({ ...body, pid: process.pid }),
      })
      return new Response('{}', { status: 200 })
    }
    return await originalFetch(input, init)
  }) as typeof fetch

  return async (op: CoreAttentionPushOp): Promise<unknown> => {
    const store = (await targetReady).store
    if (op.action === 'pushes') {
      return (await store.database.jobs.ofKind('', PUSH_MARK)).map((row) =>
        JSON.parse(row.payloadJson!),
      )
    }
    const registry = await registryReady
    const member = await store.users.earliestAdmin()
    if (!member) throw new Error('the attention fixture needs its administrator')
    const owner = asUserId(member.id)
    if (op.action === 'notice') {
      const emit = async () =>
        await asSystemWrite(
          async () =>
            await registry.services.notices.emitNotice({
              recipientUserId: owner,
              kind: 'mention',
              subject: { kind: 'server', id: 'notice-test' },
              title: `notice ${op.key}`,
              body: 'durable notice body',
              dedupeKey: op.key,
            }),
        )
      if (op.rollback) {
        try {
          await store.transact(async () => {
            await emit()
            throw new Error('test notice rollback')
          })
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'test notice rollback') throw error
        }
      } else await emit()
      return (
        (await store.notices.listOpen(owner, { limit: 50 })).find(
          (row) => row.dedupeKey === op.key,
        ) ?? null
      )
    }
    if (op.action === 'configure') {
      const settings = await store.settings.getSettingsFor(owner)
      await store.settings.setSettingsFor(
        owner,
        {
          ...settings,
          notifications: { ...settings.notifications, ntfyTopic: 'attention-test-topic' },
        },
        new Date().toISOString(),
      )
      return owner
    }
    if (op.action === 'expire') {
      for (const conn of registry.clientGateway.registry.values()) {
        if (conn.principal.user === owner) {
          await store.database.memberWindowPresence.update(
            store.workspaceId,
            owner,
            registry.clientGateway.presence.windowKey(conn),
            false,
          )
          await store.database.memberWindowPresence.update(
            store.workspaceId,
            owner,
            registry.clientGateway.presence.windowKey(conn),
            true,
            -1,
          )
        }
      }
    }
    return await store.database.memberWindowPresence.isVisible(store.workspaceId, owner)
  }
}
