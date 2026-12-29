/**
 * SETTINGS → CONNECTIONS → ONE ASSISTANT: ITS ALERTS, THE VIEW MODEL (POD-9406).
 *
 * One connection's address and last delivery, read when its pane opens. A test is sent by a
 * background job, so the view asks again until the delivery it waits for is there.
 */
import { RequestAnswer } from '@podium/client-graph/request-answer'
import type { AssistantConnectionId } from '@podium/model/browser'
import { action, observable } from 'mobx'
import type { Trpc } from '@/app/trpc'

type Alerts = Awaited<ReturnType<Trpc['assistantConnections']['alerts']['query']>>
export type ConnectionAlerts = Alerts

export interface AlertsChange {
  /** `null`: forget the address and the key. */
  readonly url?: string | null
  readonly key?: string | null
  readonly on?: boolean
}

/** The calls this section makes; tests and the layout harness pass their own. */
export interface AlertsApi {
  read(id: AssistantConnectionId): Promise<Alerts>
  change(id: AssistantConnectionId, change: AlertsChange): Promise<Alerts>
  test(id: AssistantConnectionId): Promise<unknown>
}

export function alertsApi(trpc: Trpc): AlertsApi {
  return {
    read: (id) => trpc.assistantConnections.alerts.query({ id }),
    change: (id, change) => trpc.assistantConnections.setAlerts.mutate({ id, ...change }),
    test: (id) => trpc.assistantConnections.testAlerts.mutate({ id }),
  }
}

/** A test takes a second or two, and up to ten when nobody answers. */
const TEST_ASKS = 20
const TEST_GAP_MS = 1_000

export class ConnectionAlertsView extends RequestAnswer<Alerts> {
  @observable accessor testing = false
  private closed = false

  constructor(
    private readonly api: AlertsApi,
    private readonly id: AssistantConnectionId,
    private readonly gapMs = TEST_GAP_MS,
  ) {
    super()
  }

  reload(): Promise<void> {
    return this.load(() => this.api.read(this.id))
  }

  async change(change: AlertsChange): Promise<void> {
    this.show(await this.api.change(this.id, change))
  }

  /** Send a test and wait for what came of it. */
  async test(): Promise<void> {
    const before = this.answer?.last?.at
    this.setTesting(true)
    try {
      await this.api.test(this.id)
      for (let ask = 0; ask < TEST_ASKS && !this.closed; ask++) {
        await new Promise((resolve) => setTimeout(resolve, this.gapMs))
        const now = await this.api.read(this.id)
        if (now.last?.at === before) continue
        this.show(now)
        return
      }
      if (!this.closed) throw new Error('The test was not sent yet. Look again in a minute.')
    } finally {
      this.setTesting(false)
    }
  }

  @action private setTesting(on: boolean): void {
    this.testing = on
  }

  /** A read that began before this is older, so it is dropped. */
  @action private show(answer: Alerts): void {
    if (this.closed) return
    this.cancel()
    this.answer = answer
  }

  dispose(): void {
    this.closed = true
    this.close()
  }
}
