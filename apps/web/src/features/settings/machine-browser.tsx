/**
 * THE BROWSER ROW (POD-7732, POD-8075): on a machine's settings, how many sites the viewer is
 * signed in to in their own desktop browser there, and Clear sign-ins. Each person's
 * Concertmaster desktops on a machine share one kept browser profile.
 *
 * - The count is a machine query (`desktop.sign-in-summary`), asked when the row opens: the
 *   machine's fact, never stored. The server names the viewer's own desktop home.
 * - Clear sign-ins is a machine command (`desktop.clear-sign-ins`): this creates its record
 *   (`effects.create`; a refusal comes back at once) and reads the count after the clear from the
 *   record's result as it reaches this client app's pool. No timer here: a machine that is not
 *   connected within a minute ends the record "Too late", shown as "<machine> is not connected".
 */

import { randomUUID } from '@podium/client-core/id'
import {
  askMachine,
  isMachineQueryError,
  type MachineQueryApi,
  machineQueryReasonText,
} from '@podium/client-core/machine-queries'
import type { EffectModel } from '@podium/client-graph/models'
import { observer } from '@podium/client-graph/react'
import { lazy } from '@podium/mobx-helpers'
import {
  type DesktopBrowserSummary,
  MACHINE_QUERY_KINDS,
  type SyncSubmitTransport,
  submitNow,
} from '@podium/protocol'
import { NOT_CONNECTED, withMachine } from '@podium/protocol/command-status'
import { action, observable, runInAction, when } from 'mobx'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { SettingsMachine } from './machine-view'
import { ConfirmInline, Row } from './sections/shared'
import { useSettingsTrpc } from './stable-access'

/** What this row asks with: the machine query and `sync.submit`. */
export type MachineBrowserClient = MachineQueryApi & SyncSubmitTransport

/** The machine as this row reads it. */
export interface MachineBrowserMachine {
  readonly id: string
  readonly name: string
  readonly online: boolean
  readonly commandStatuses: readonly EffectModel[]
}

/** The record kind of a clear. */
export const CLEAR_SIGN_INS_KIND = 'desktop.clear-sign-ins'

/** The row's answer: asked when the row opens, and read again from a clear's record. */
export class MachineBrowserSignIns {
  @observable accessor summary: DesktopBrowserSummary | null = null
  @observable accessor loading = false
  @observable accessor error: string | null = null
  @observable accessor clearing = false
  /** The record of the clear this row asked for, while it waits. */
  @observable accessor clearId: string | null = null
  /** The server answered "unknown machine": not this viewer's to see. */
  @observable accessor hidden = false
  private asked = 0
  private reading: AbortController | undefined

  constructor(
    readonly machine: MachineBrowserMachine,
    private readonly client: MachineBrowserClient,
    private readonly mintId: () => string = () => `eff_${randomUUID()}`,
  ) {}

  get machineId(): string {
    return this.machine.id
  }

  @action async open(): Promise<void> {
    const ask = ++this.asked
    this.loading = true
    this.error = null
    try {
      const summary = await askMachine(
        this.client,
        MACHINE_QUERY_KINDS.desktopSignInSummary,
        this.machine.id,
        {},
      )
      runInAction(() => {
        if (ask === this.asked) this.summary = summary
      })
    } catch (error) {
      runInAction(() => {
        if (ask !== this.asked) return
        if (isMachineQueryError(error) && error.reason === 'forbidden') this.hidden = true
        else if (isMachineQueryError(error) && error.reason === 'machine-offline') {
          this.summary = { state: 'offline' }
        } else this.error = message(error, this.machine.name)
      })
    } finally {
      runInAction(() => {
        if (ask === this.asked) this.loading = false
      })
    }
  }

  /** Clear sign-ins; throws so the confirm shows the failure. */
  @action async clear(): Promise<void> {
    this.reading?.abort()
    const reading = new AbortController()
    this.reading = reading
    this.clearing = true
    const ask = ++this.asked
    const id = this.mintId()
    try {
      await submitNow(
        this.client,
        'effects.create',
        {
          id,
          kind: CLEAR_SIGN_INS_KIND,
          target: { kind: 'machine', id: this.machine.id },
          input: {},
        },
        { action: 'clear sign-ins' },
      )
      runInAction(() => {
        this.clearId = id
      })
      const record = await ended(this.machine, id, reading.signal)
      const summary = summaryOf(record, this.machine.name)
      runInAction(() => {
        if (ask === this.asked) this.summary = summary
      })
      if (summary.error) throw new Error(summary.error)
    } finally {
      runInAction(() => {
        this.clearing = false
        this.clearId = null
        if (ask === this.asked) this.loading = false
      })
    }
  }

  /** The row closed: stop reading a clear's record. */
  close(): void {
    this.reading?.abort()
  }

  /** A clear waits for a machine that is not connected. */
  @lazy get waitingOffline(): boolean {
    return this.clearId !== null && !this.machine.online
  }

  /** The row's sentence. */
  @lazy get description(): string {
    const summary = this.summary
    if (this.waitingOffline) return notConnected(this.machine.name)
    if (this.error) return 'Could not read the sign-ins on this machine.'
    if (summary === null) return 'Sign-ins your Concertmaster desktops keep on this machine.'
    if (summary.error) return summary.error
    switch (summary.state) {
      case 'ready':
        return 'Sign-ins your Concertmaster desktops keep on this machine.'
      case 'not-installed':
        return 'Your desktops here keep their own sign-ins. This machine cannot count or clear them.'
      case 'unsupported':
        return 'Update Podium on this machine to see its sign-ins.'
      case 'offline':
        return notConnected(this.machine.name)
      default:
        return 'Sign-ins your Concertmaster desktops keep on this machine.'
    }
  }

  /** "Signed in to N sites", once known. */
  @lazy get value(): string | null {
    const sites = this.summary?.state === 'ready' ? this.summary.signedInSites : undefined
    if (sites === undefined) return this.loading ? 'Checking…' : null
    if (sites === 0) return 'Not signed in anywhere'
    return `Signed in to ${sites} ${sites === 1 ? 'site' : 'sites'}`
  }

  @lazy get canClear(): boolean {
    return this.summary?.state === 'ready' && (this.summary.signedInSites ?? 0) > 0
  }
}

const notConnected = (machineName: string): string => withMachine(NOT_CONNECTED, machineName)

/** The count after a clear, from its ended record; a failure as the summary's sentence. */
export function summaryOf(record: EffectModel, machineName: string): DesktopBrowserSummary {
  if (record.status === 'succeeded') {
    const result = (record.result ?? {}) as Partial<DesktopBrowserSummary>
    return {
      state: result.state ?? 'ready',
      ...(result.signedInSites !== undefined ? { signedInSites: result.signedInSites } : {}),
    }
  }
  // Not started in time (the machine was not connected), or cancelled before it started.
  if (record.status === 'expired' || record.status === 'cancelled') {
    return { state: 'offline', error: notConnected(machineName) }
  }
  const detail = (record.result as { error?: string } | undefined)?.error
  const words = [record.error?.message, detail].filter(Boolean).join(' ')
  return { state: 'ready', error: words || 'The sign-ins could not be cleared.' }
}

/** The record `id` on the machine once it has ended. Data only: no timer of its own. */
async function ended(
  machine: MachineBrowserMachine,
  id: string,
  signal: AbortSignal,
): Promise<EffectModel> {
  let found: EffectModel | undefined
  await when(
    () => {
      const effect = machine.commandStatuses.find((record) => record.id === id)
      if (effect === undefined || effect.inFlight) return false
      found = effect
      return true
    },
    { signal },
  )
  if (!found) throw new Error('The answer was not read.')
  return found
}

const message = (error: unknown, machineName: string): string =>
  isMachineQueryError(error)
    ? (machineQueryReasonText(error, machineName) ?? error.message)
    : error instanceof Error
      ? error.message
      : String(error)

export const MachineBrowserRow = observer(function MachineBrowserRow({
  view,
}: {
  view: SettingsMachine
}) {
  const client: MachineBrowserClient = useSettingsTrpc()
  const machine = view.machine
  const signIns = useMemo(() => new MachineBrowserSignIns(machine, client), [machine, client])
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    void signIns.open()
    return () => signIns.close()
  }, [signIns])
  if (!view.showsBrowserSignIns || signIns.hidden) return null
  return (
    <>
      <Row label="Browser" description={signIns.description}>
        {signIns.value && <span className="settings-prose">{signIns.value}</span>}
        {signIns.canClear && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-destructive"
            disabled={signIns.clearing}
            onClick={() => setConfirming(true)}
          >
            Clear sign-ins
          </Button>
        )}
      </Row>
      {confirming && signIns.canClear && (
        <ConfirmInline
          sentence={
            <>
              Clear your sign-ins on {machine.name}? Your desktop browser there is closed and its
              cookies, saved passwords and history are deleted. Your agents will need you to sign in
              again. Other people’s sign-ins are not touched.
            </>
          }
          actionLabel="Clear sign-ins"
          destructive
          pending={signIns.clearing}
          onCancel={() => setConfirming(false)}
          onConfirm={async () => {
            await signIns.clear()
            setConfirming(false)
          }}
        />
      )}
    </>
  )
})
