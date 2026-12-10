/**
 * An in-memory stand-in for the harness actions as machine commands (POD-8074), for the setup
 * panel's tests, screenshots and harness pages: `sync.submit` takes `effects.create` and
 * `effects.cancel`, and each created command shows on the fixture machine as a record a test
 * ends with {@link HarnessCommandAsk.resolve}, as the server would once the machine answered.
 *
 * Not a test file: the web and phone harness pages import it too.
 */
import type { BuiltinHarnessKind } from '@podium/model'
import type { HarnessCommandChange, HarnessInstallAction, SyncSubmitInput } from '@podium/protocol'
import { HARNESS_COMMAND_KINDS } from '@podium/protocol'
import { commandStatusOf, commandStatusText } from '@podium/protocol/command-status'
import { observable, observableRef, runInAction } from 'mobx'
import type { EffectModel } from './models'

/** How a test ends a command: as the answers used to read. */
export interface HarnessFixtureAnswer {
  readonly ok: boolean
  /** On a failure, its reason name (default `error`); on a success, the outcome. */
  readonly outcome?: string
  /** On a failure, the machine's own words (the result's `detail`). */
  readonly error?: string
  readonly version?: string
  readonly pendingSessions?: number
  readonly changes?: readonly HarnessCommandChange[]
}

// side-state: declaration: each harness command kind's action, fixed at load
const ACTION_OF = new Map(
  (Object.entries(HARNESS_COMMAND_KINDS) as [HarnessInstallAction, string][]).map(
    ([action, kind]) => [kind, action],
  ),
)

/** One command record as the setup panel reads it. */
export class FixtureCommandRecord {
  @observable accessor status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  @observable accessor cancelRequested = false
  @observableRef accessor result: unknown
  @observableRef accessor error: { code: string; message: string } | undefined
  readonly createdAt = new Date().toISOString()

  constructor(
    readonly id: string,
    readonly kind: string,
    readonly input: { harness: BuiltinHarnessKind; confirmedConversations?: string[] },
    private readonly machineOnline: () => boolean,
  ) {
    // A command waits for an offline machine; an online one takes it at once.
    this.status = machineOnline() ? 'running' : 'pending'
  }

  get inFlight(): boolean {
    return this.status === 'pending' || this.status === 'running'
  }
  get waitingFor(): 'machine' | 'queue' | undefined {
    if (this.status !== 'pending') return undefined
    return this.machineOnline() ? 'queue' : 'machine'
  }
  get canCancel(): boolean {
    const rule = commandStatusOf(this.kind)?.cancel
    if (!this.inFlight || this.cancelRequested || rule === undefined || rule === 'never')
      return false
    return rule === 'any-time' || this.status === 'pending'
  }
  get statusText() {
    return commandStatusText(commandStatusOf(this.kind), {
      kind: this.kind,
      status: this.status,
      error: this.error,
      result: this.result,
      cancelRequested: this.cancelRequested,
      machineOnline: this.machineOnline(),
      machineName: 'the machine',
    })
  }
}

/** One command a test can end. */
export interface HarnessCommandAsk {
  readonly id: string
  readonly harness: BuiltinHarnessKind
  readonly action: HarnessInstallAction
  readonly confirmedConversations?: string[]
  readonly record: FixtureCommandRecord
  resolve(answer: HarnessFixtureAnswer): void
}

/** The commands of one fixture machine and the `sync.submit` that makes them. */
export class HarnessCommandsFixture {
  /** Newest first. An observable array: a create adds one in place. */
  @observable accessor records: FixtureCommandRecord[] = []
  /** The records by id, for a cancel. */
  // side-state: identity: the same records the observable array holds, found by id for a cancel
  private readonly byId = new Map<string, FixtureCommandRecord>()
  readonly asks: HarnessCommandAsk[] = []
  readonly cancels: string[] = []

  private readonly machineOnline: () => boolean
  private readonly onAsk: ((ask: HarnessCommandAsk) => void) | undefined

  constructor(
    options: {
      /** Whether the fixture machine is online: a command waits for an offline one. */
      readonly online?: () => boolean
      /** Every command created, as it is created. */
      readonly onAsk?: (ask: HarnessCommandAsk) => void
    } = {},
  ) {
    this.machineOnline = options.online ?? (() => true)
    this.onAsk = options.onAsk
  }

  /** What the fixture machine shows as `commandStatuses`, newest first. */
  get commandStatuses(): readonly EffectModel[] {
    return this.records as unknown as readonly EffectModel[]
  }

  /** A `SyncSubmitTransport` whose submit is always there. */
  readonly transport: {
    readonly sync: { readonly submit: { mutate(input: SyncSubmitInput): Promise<unknown> } }
  } = {
    sync: {
      submit: {
        mutate: async (submitted: SyncSubmitInput) => {
          const input = submitted.input as Record<string, unknown>
          if (submitted.command === 'effects.cancel') this.cancel(String(input.id))
          else if (submitted.command === 'effects.create') this.create(input)
          return {
            outcome: 'applied',
            result: null,
            receipt: { feedId: 'fixture', epoch: 'fixture', seq: 0 },
            replayed: false,
          }
        },
      },
    },
  }

  private create(input: Record<string, unknown>): void {
    const kind = String(input.kind)
    const action = ACTION_OF.get(kind)
    if (!action) throw new Error(`not a harness command: ${kind}`)
    const body = input.input as { harness: BuiltinHarnessKind; confirmedConversations?: string[] }
    const record = new FixtureCommandRecord(String(input.id), kind, body, this.machineOnline)
    this.byId.set(record.id, record)
    runInAction(() => {
      this.records.unshift(record)
    })
    const ask: HarnessCommandAsk = {
      id: record.id,
      harness: body.harness,
      action,
      ...(body.confirmedConversations
        ? { confirmedConversations: body.confirmedConversations }
        : {}),
      record,
      resolve: (answer) => end(record, answer),
    }
    this.asks.push(ask)
    this.onAsk?.(ask)
  }

  private cancel(id: string): void {
    this.cancels.push(id)
    const record = this.byId.get(id)
    if (!record) return
    runInAction(() => {
      record.cancelRequested = true
      record.status = 'cancelled'
    })
  }
}

function end(record: FixtureCommandRecord, answer: HarnessFixtureAnswer): void {
  const result = {
    ...(answer.ok && answer.outcome ? { outcome: answer.outcome } : {}),
    ...(answer.version ? { version: answer.version } : {}),
    ...(answer.pendingSessions ? { pendingSessions: answer.pendingSessions } : {}),
    ...(answer.changes ? { changes: answer.changes } : {}),
    ...(!answer.ok && answer.error ? { detail: answer.error } : {}),
  }
  runInAction(() => {
    if (answer.outcome === 'cancelled') {
      record.status = 'cancelled'
      return
    }
    record.result = result
    if (answer.ok) {
      record.status = 'succeeded'
      return
    }
    record.error = { code: answer.outcome ?? 'error', message: '' }
    record.status = 'failed'
  })
}
