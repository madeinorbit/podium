/**
 * THE BROWSER ROW (POD-7732): on a machine's settings, how many sites the
 * viewer is signed in to in their own desktop browser there, and Clear
 * sign-ins. Each person's Concertmaster desktops on a machine share one kept
 * browser profile; the count and the clear are that machine's facts, asked
 * through its daemon (`desktop.browser`, `desktop.clearBrowser`), never stored.
 */

import { observer } from '@podium/client-graph/react'
import { lazy } from '@podium/mobx-helpers'
import type { DesktopBrowserSummary } from '@podium/protocol'
import { action, observable, runInAction } from 'mobx'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { SettingsMachine } from './machine-view'
import { ConfirmInline, Row } from './sections/shared'
import { useSettingsTrpc } from './stable-access'

/** The two calls this row sends. */
export interface MachineBrowserApi {
  desktop: {
    browser: { mutate(input: { machineId: string }): Promise<DesktopBrowserSummary> }
    clearBrowser: { mutate(input: { machineId: string }): Promise<DesktopBrowserSummary> }
  }
}

/** The row's request answer: asked when the row opens, and again after a clear. */
export class MachineBrowserSignIns {
  @observable accessor summary: DesktopBrowserSummary | null = null
  @observable accessor loading = false
  @observable accessor error: string | null = null
  @observable accessor clearing = false
  /** The server answered "unknown machine": not this viewer's to see. */
  @observable accessor hidden = false
  private asked = 0

  constructor(
    readonly machineId: string,
    private readonly trpc: MachineBrowserApi,
  ) {}

  @action async open(): Promise<void> {
    const ask = ++this.asked
    this.loading = true
    this.error = null
    try {
      const summary = await this.trpc.desktop.browser.mutate({ machineId: this.machineId })
      runInAction(() => {
        if (ask === this.asked) this.summary = summary
      })
    } catch (error) {
      runInAction(() => {
        if (ask !== this.asked) return
        if (notFound(error)) this.hidden = true
        else this.error = message(error)
      })
    } finally {
      runInAction(() => {
        if (ask === this.asked) this.loading = false
      })
    }
  }

  /** Clear sign-ins; throws so the confirm shows the failure. */
  @action async clear(): Promise<void> {
    this.clearing = true
    const ask = ++this.asked
    try {
      const summary = await this.trpc.desktop.clearBrowser.mutate({ machineId: this.machineId })
      runInAction(() => {
        if (ask === this.asked) this.summary = summary
      })
      if (summary.error) throw new Error(summary.error)
    } finally {
      runInAction(() => {
        this.clearing = false
        if (ask === this.asked) this.loading = false
      })
    }
  }

  /** The row's sentence. */
  @lazy get description(): string {
    const summary = this.summary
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
        return 'The machine is offline.'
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

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const notFound = (error: unknown): boolean =>
  (error as { data?: { code?: unknown } } | null)?.data?.code === 'NOT_FOUND'

export const MachineBrowserRow = observer(function MachineBrowserRow({
  view,
}: {
  view: SettingsMachine
}) {
  const trpc: MachineBrowserApi = useSettingsTrpc()
  const machine = view.machine
  const signIns = useMemo(() => new MachineBrowserSignIns(machine.id, trpc), [machine.id, trpc])
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    void signIns.open()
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
