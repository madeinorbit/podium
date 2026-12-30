/**
 * "TELL IT WHEN SOMETHING HAPPENS" (POD-9406): the person's own settings of a connection's alerts.
 *
 * ONLY A PERSON, IN SETTINGS. No MCP tool reads or writes the address or the key: a bot that was
 * tricked could otherwise send its person's work to a stranger. The bot may know only whether
 * alerts are on ({@link AssistantAlertService.state}).
 *
 * THE KEY goes in and never comes out. It belongs to its address: another host gets no key until
 * the person enters one.
 */
import { randomUUID } from 'node:crypto'
import type { AssistantConnectionId, UserId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { SessionStore } from '../../store'
import type { AlertDelivery, AlertSettings } from '../../store/assistant-alerts'
import { forgetAlerts } from './ending'
import { assistantAlertParts } from './notify-parts'
import { scheduleAlertTest } from './notify-refs'
import { alertAddress, alertKey } from './notify-send'
import { AssistantConnectionNotFound } from './service'

/** A connection's alerts as Settings shows them. */
export interface AssistantAlertsView {
  /** This server can send alerts. */
  readonly available: boolean
  readonly on: boolean
  readonly url: string | null
  /** A key is stored; it is never shown. */
  readonly hasKey: boolean
  /** Why Podium switched them off by itself. */
  readonly stopped: string | null
  readonly last: AlertDelivery | null
}

/** stopped: Podium switched them off by itself. */
export const ALERT_STATES = ['on', 'off', 'stopped', 'unavailable'] as const
export type AlertState = (typeof ALERT_STATES)[number]

const badRequest = (message: string): TRPCError => new TRPCError({ code: 'BAD_REQUEST', message })

const NEW: Omit<AlertSettings, 'url'> = { keyed: false, failures: 0, stopped: null, last: null }

export class AssistantAlertService {
  constructor(private readonly store: SessionStore) {}

  /** Whether Podium tells this connection about its tasks now: all a bot may know of it. */
  async state(id: AssistantConnectionId): Promise<AlertState> {
    if (this.parts === undefined) return 'unavailable'
    const { on, settings } = await this.store.assistantAlerts.get(id)
    return on ? 'on' : settings?.stopped ? 'stopped' : 'off'
  }

  async view(member: UserId, id: AssistantConnectionId): Promise<AssistantAlertsView> {
    await this.requireOwn(member, id)
    const { on, settings } = await this.store.assistantAlerts.get(id)
    return {
      available: this.parts !== undefined,
      on,
      url: settings?.url ?? null,
      hasKey: settings?.keyed ?? false,
      stopped: settings?.stopped ?? null,
      last: settings?.last ?? null,
    }
  }

  /** Change them; an absent field is kept. `url: null` forgets the address and the key. */
  async change(
    member: UserId,
    id: AssistantConnectionId,
    change: { readonly url?: string | null; readonly key?: string | null; readonly on?: boolean },
  ): Promise<AssistantAlertsView> {
    const { store } = this
    if (change.url === null) {
      await store.transact(async () => {
        await this.requireOwn(member, id)
        await forgetAlerts(store, id)
      })
      return await this.view(member, id)
    }
    const { parts } = this
    if (!parts) throw badRequest('This server cannot send alerts.')
    let url: string | undefined
    if (change.url !== undefined) {
      const address = alertAddress(change.url, parts.ownHosts)
      if ('refusal' in address) throw badRequest(address.refusal)
      url = address.url
    }
    let key = change.key
    if (typeof key === 'string') {
      key = alertKey(key)
      if (key === null) throw badRequest('That is not a key. Copy it again, without spaces.')
    }
    const write = async (): Promise<void> => {
      await this.requireOwn(member, id)
      const { on, settings } = await store.assistantAlerts.get(id)
      const next = url ?? settings?.url
      if (next === undefined) throw badRequest('Enter the address first.')
      const moved = settings !== null && new URL(next).host !== new URL(settings.url).host
      if (key === undefined && moved && settings.keyed)
        await store.secrets.deleteAssistantAlertKey(id)
      const turnedOn = change.on ?? on
      await store.assistantAlerts.save(id, {
        on: turnedOn,
        settings: {
          ...(settings ?? NEW),
          url: next,
          keyed: key === undefined ? (settings?.keyed ?? false) && !moved : key !== null,
          // Whatever the person changes, they are looking at it: count anew.
          failures: 0,
          stopped: turnedOn ? null : (settings?.stopped ?? null),
          ...(next === settings?.url ? {} : { last: null }),
        },
      })
    }
    if (typeof key === 'string') await store.secrets.setAssistantAlertKey(id, key, write)
    else
      await store.transact(async () => {
        await write()
        if (key === null) await store.secrets.deleteAssistantAlertKey(id)
      })
    return await this.view(member, id)
  }

  /** "Send a test": a job sends it, and its outcome is the view's `last`. */
  async test(member: UserId, id: AssistantConnectionId): Promise<{ readonly queued: true }> {
    await this.store.transact(async () => {
      await this.requireOwn(member, id)
      if (!this.parts) throw badRequest('This server cannot send alerts.')
      const { settings } = await this.store.assistantAlerts.get(id)
      if (!settings) throw badRequest('Enter the address first.')
      await scheduleAlertTest(this.store, id, `evt_${randomUUID().replaceAll('-', '')}`)
    })
    return { queued: true }
  }

  private get parts() {
    return assistantAlertParts(this.store.database)
  }

  /** The member's own live connection; any other answers as unknown. */
  private async requireOwn(member: UserId, id: AssistantConnectionId): Promise<void> {
    const row = await this.store.assistantConnections.get(id)
    if (!row || row.memberId !== member || row.revokedAt !== null)
      throw new AssistantConnectionNotFound(id)
  }
}
