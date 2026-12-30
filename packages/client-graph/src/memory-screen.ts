/**
 * THE MEMORY SCREEN'S VIEW MODEL (POD-7748, person memory design §10, G6, §9.2).
 *
 * What agents remember about the person, and what the person does with it: the
 * preview of what agents see, "Recently learned", every fact by tab and scope,
 * the row actions, the export, and the switch and budget.
 *
 * DATA. Each fact is the shared `memoryFact` model (one per record, its fading
 * state `@lazy` on the shared clock). The screen holds the person's collection
 * (`memoryFact.ofOwner`) by READING it ({@link MemoryScreen.held}): open, the
 * device asks for it; closed, nothing reads it, so it is cache. A change on any
 * device (an agent's save, an edit on the phone) arrives as the record and moves
 * every list here. Filters, selection and the open editor are this view model's.
 *
 * REQUEST ANSWERS. The preview ("What agents see") is rendered by the server's
 * memory prompt module, so it is the section byte for byte; it is asked again
 * when the person's facts or memory preference change (the related pool change,
 * never a poll). Search is a request answer too: the ids of the matching facts,
 * shown from the held records. The export is asked for when the person exports.
 *
 * WRITES. Every action is a `memory.*` command of the person's (`sync.submit`);
 * the fact's record that comes back is the result. An edit goes through
 * {@link MemoryScreen.startEdit}'s draft (`draft`, frontend-data "How to").
 */

import { type Draft, draft, lazy, now } from '@podium/mobx-helpers'
import type { MemoryFactWire } from '@podium/model/browser'
import { memoryFactRowId } from '@podium/model/browser'
import { type SyncSubmitTransport, submitNow } from '@podium/protocol'
import {
  action,
  compareShallow,
  compareStructural,
  observable,
  observableRef,
  reaction,
  runInAction,
} from 'mobx'
import { here } from './lookup'
import type { MemoryFactModel, MemoryShelf } from './models'
import { myPreferences } from './per-user-records'
import type { MobxPool } from './pool'
import { RequestAnswer } from './request-answer'
import type { LoaderInstance } from './shared/source'

export type { MemoryShelf } from './models'

/** "Recently learned" covers this many days (design §10). */
export const MEMORY_RECENT_DAYS = 14
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

/** The tabs of "All facts", in order. */
export const MEMORY_SHELVES: readonly { readonly id: MemoryShelf; readonly label: string }[] = [
  { id: 'profile', label: 'Profile' },
  { id: 'log', label: 'Log' },
  { id: 'notes', label: 'Notes' },
  { id: 'faded', label: 'Faded' },
  { id: 'history', label: 'History' },
]

/** The shared memory's scope key; a bot's own is `agent:<bot>` (`MemoryFactModel.scopeKey`). */
export const SHARED_SCOPE = 'user'

/** The collection instance that is one person's facts, history included. */
export function memoryFactsOf(ownerUserId: string): LoaderInstance {
  return { collection: 'memoryFact.ofOwner', args: { ownerUserId }, part: 'main' }
}

/** "What agents see": the server's rendering of the section, with the setting it used. */
export interface MemoryPreview {
  readonly text: string
  readonly tokens: number
  readonly enabled: boolean
  readonly budgetTokens: number
}

/** One evidence row of the export: a write, reinforcement, correction, edit or pin. */
export interface MemoryEvidenceExport {
  readonly id: string
  readonly factId: string
  readonly kind: string
  readonly at: string
  readonly atMs: number
  readonly sessionId: string | null
  readonly messageId: string | null
  readonly saidByPerson: boolean
}

/** One fact of the export: every stored field, and its evidence. */
export interface MemoryFactExport {
  readonly id: string
  readonly ownerUserId: string
  readonly scope: string
  readonly botId: string
  readonly tier: string
  readonly text: string
  readonly normalized: string
  readonly saidByPerson: boolean
  readonly learnedBySessionId: string | null
  readonly learnedByName: string | null
  readonly createdAt: string
  readonly halfLifeMs: number | null
  readonly reinforcedAtMs: number
  readonly fadesAtMs: number | null
  readonly replacedBy: string | null
  readonly validUntil: string | null
  readonly pinned: boolean
  readonly evidence: readonly MemoryEvidenceExport[]
}

export interface MemoryExport {
  readonly owner: string
  readonly exportedAt: string
  readonly facts: readonly MemoryFactExport[]
}

/** The server reads the screen asks (tRPC `memory.*`). */
export interface MemoryScreenReads {
  preview(): Promise<MemoryPreview>
  search(input: {
    query: string
    scope?: string
    botId?: string
  }): Promise<{ readonly factIds: readonly string[] }>
  export(): Promise<MemoryExport>
}

export interface MemoryScreenDeps {
  readonly pool: Pick<MobxPool, 'tables' | 'model' | 'collections'>
  readonly transport: SyncSubmitTransport
  readonly reads: MemoryScreenReads
  /** My personal preference leaves (`records.userPreferences.edit`). */
  readonly setPreferences: (values: Readonly<Record<string, unknown>>) => Promise<void>
}

/** A bot whose own memory the scope selector offers. */
export interface MemoryBotScope {
  readonly key: string
  readonly botId: string
  readonly name: string
}

/** The edit draft of a fact's words. */
export type MemoryFactDraft = Draft<MemoryFactModel, 'text', Promise<void>>

/** How long until a fact fades, as the row says it: "fades in 4 d", "fades in 5 mo". */
export function fadesInLabel(ms: number | null): string | null {
  if (ms === null) return null
  if (ms <= 0) return 'faded'
  const hours = Math.round(ms / HOUR_MS)
  if (hours < 24) return `fades in ${Math.max(1, hours)} h`
  const days = Math.round(ms / DAY_MS)
  if (days < 60) return `fades in ${days} d`
  return `fades in ${Math.round(days / 30)} mo`
}

/** How long ago, for "Recently learned": "3 h", "2 d". */
export function ageLabel(createdAt: string, nowMs: number): string {
  const ms = Math.max(0, nowMs - Date.parse(createdAt))
  if (ms < DAY_MS) return `${Math.max(1, Math.round(ms / HOUR_MS))} h`
  return `${Math.round(ms / DAY_MS)} d`
}

const SEARCH_DEBOUNCE_MS = 250
const PREVIEW_DEBOUNCE_MS = 150

export class MemoryScreen {
  @observable accessor shelf: MemoryShelf = 'profile'
  @observable accessor scope: string = SHARED_SCOPE
  @observable accessor query = ''
  /** The selected fact (its `m…` id), from a receipt or a click. */
  @observable accessor selectedId: string | null = null
  @observable accessor previewOpen = false
  /** The fact whose words are being edited, and its draft. */
  @observableRef accessor editing: MemoryFactDraft | null = null
  /** The fact being corrected, and the new words. */
  @observable accessor correctingId: string | null = null
  @observable accessor correctionText = ''
  /** The last refusal or failure, and the fact it is about (`null`: the screen's). */
  @observable accessor problem: {
    readonly factId: string | null
    readonly message: string
  } | null = null
  /** The command in flight, `<command>:<factId>`, so its button waits. */
  @observable accessor pending: string | null = null

  readonly preview = new RequestAnswer<MemoryPreview>()
  readonly search = new RequestAnswer<ReadonlySet<string>>()

  private searchTimer: ReturnType<typeof setTimeout> | undefined
  private previewTimer: ReturnType<typeof setTimeout> | undefined
  private stops: (() => void)[] = []

  constructor(
    private readonly deps: MemoryScreenDeps,
    readonly ownerUserId: string,
    focus?: { readonly factId?: string },
  ) {
    if (focus?.factId !== undefined) this.selectedId = focus.factId
  }

  /**
   * Open: the first preview, and the triggers that ask again (the person's facts
   * or memory preference changed). Answers the close.
   */
  open({ preview = true } = {}): () => void {
    if (preview) void this.preview.load(() => this.deps.reads.preview())
    this.stops.push(
      reaction(
        () => this.changeMark,
        () => {
          if (preview) {
            clearTimeout(this.previewTimer)
            this.previewTimer = setTimeout(
              () => void this.preview.load(() => this.deps.reads.preview()),
              PREVIEW_DEBOUNCE_MS,
            )
          }
          if (this.query.trim() !== '') this.runSearch()
        },
      ),
      reaction(
        () => [this.query, this.scope] as const,
        () => this.scheduleSearch(),
      ),
    )
    // A fact opened from a receipt shows on its own tab and scope.
    this.stops.push(
      reaction(
        () => (this.selectedId === null ? undefined : this.factOf(this.selectedId)),
        (fact) => {
          if (fact === undefined) return
          runInAction(() => {
            this.scope = fact.scopeKey
            this.shelf = fact.shelf
          })
        },
        { fireImmediately: true },
      ),
    )
    return () => this.close()
  }

  @action close(): void {
    for (const stop of this.stops.splice(0)) stop()
    clearTimeout(this.searchTimer)
    clearTimeout(this.previewTimer)
    this.preview.close()
    this.search.close()
    this.editing = null
  }

  // Facts

  /** TRACKED, and the hold: whether the device has the person's facts whole. */
  @lazy get held(): boolean {
    return this.deps.pool.collections.held(memoryFactsOf(this.ownerUserId))
  }

  /**
   * Every fact of the person the device holds, history included. Reading it
   * holds the collection, so whatever list the screen draws keeps it loaded.
   */
  @lazy({ equals: compareShallow }) get facts(): readonly MemoryFactModel[] {
    void this.held
    const out: MemoryFactModel[] = []
    for (const [id, row] of this.deps.pool.tables.memoryFact?.entries() ?? []) {
      if ((row as MemoryFactWire).ownerUserId !== this.ownerUserId) continue
      const fact = here(this.deps.pool.model('memoryFact', id))
      if (fact !== undefined) out.push(fact)
    }
    return out
  }

  /** A fact of the person's by its `m…` id, when the device holds it. */
  factOf(factId: string): MemoryFactModel | undefined {
    return here(this.deps.pool.model('memoryFact', memoryFactRowId(this.ownerUserId, factId)))
  }

  /** What moves the preview: any fact's words, tier, fading or history, and the setting. */
  @lazy get changeMark(): string {
    const prefs = myPreferences(this.deps.pool)?.memory
    const facts = this.facts
      .map(
        (f) =>
          `${f.factId}:${f.text}:${f.tier}:${f.reinforcedAtMs}:${f.replacedBy}:${f.saidByPerson}`,
      )
      .sort()
      .join('|')
    return `${prefs?.enabled}:${prefs?.budgetTokens}#${facts}`
  }

  /** The memory switch (design §8.3): on unless the person turned it off. */
  @lazy get enabled(): boolean {
    return myPreferences(this.deps.pool)?.memory?.enabled !== false
  }

  /** The budget the person chose (300..1500 tokens). */
  @lazy get budgetTokens(): number {
    return myPreferences(this.deps.pool)?.memory?.budgetTokens ?? 800
  }

  /**
   * "Recently learned" (design §10, G5): what agents saved in the last 14 days and
   * is still current, newest first. The person's own edits and corrections are
   * not "learned".
   */
  @lazy({ equals: compareShallow }) get recent(): readonly MemoryFactModel[] {
    const since = now(HOUR_MS) - MEMORY_RECENT_DAYS * DAY_MS
    return this.facts
      .filter(
        (fact) =>
          !fact.isHistory &&
          fact.learnedBySessionId !== undefined &&
          Date.parse(fact.createdAt) >= since,
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.factId.localeCompare(b.factId))
  }

  /** The bots with a memory of their own, for the scope selector. */
  @lazy({ equals: compareStructural }) get bots(): readonly MemoryBotScope[] {
    const names = new Map<string, string>()
    for (const fact of this.facts) {
      if (fact.scope !== 'agent' || fact.botId === undefined) continue
      const known = names.get(fact.botId)
      if (known === undefined || (known === 'Bot' && fact.learnedByName)) {
        names.set(fact.botId, fact.learnedByName ?? 'Bot')
      }
    }
    return [...names]
      .map(([botId, name]) => ({ key: `agent:${botId}`, botId, name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.botId.localeCompare(b.botId))
  }

  /** The facts of the chosen scope, by tab. */
  @lazy({ equals: compareStructural }) get shelfCounts(): Readonly<Record<MemoryShelf, number>> {
    const counts: Record<MemoryShelf, number> = {
      profile: 0,
      log: 0,
      notes: 0,
      faded: 0,
      history: 0,
    }
    for (const fact of this.facts) if (fact.scopeKey === this.scope) counts[fact.shelf] += 1
    return counts
  }

  /** Whether a search is on: the list then shows its answer. */
  @lazy get searching(): boolean {
    return this.query.trim() !== ''
  }

  /**
   * "All facts": the chosen scope and tab; while searching, the matches on that
   * tab, in the search's order. Pinned first, then newest.
   */
  @lazy({ equals: compareShallow }) get listed(): readonly MemoryFactModel[] {
    const inView = (fact: MemoryFactModel) =>
      fact.scopeKey === this.scope && fact.shelf === this.shelf
    if (this.searching) {
      const hits = this.search.answer
      if (hits === undefined) return []
      return this.facts.filter((fact) => inView(fact) && hits.has(fact.factId))
    }
    return this.facts
      .filter(inView)
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) ||
          b.createdAt.localeCompare(a.createdAt) ||
          a.factId.localeCompare(b.factId),
      )
  }

  /** The fact a correction replaced: what an Undo of that correction brings back. */
  replacedBy(fact: MemoryFactModel): MemoryFactModel | undefined {
    return this.facts.find((other) => other.replacedBy === fact.factId)
  }

  // Filters and selection

  @action setShelf(shelf: MemoryShelf): void {
    this.shelf = shelf
  }

  @action setScope(scope: string): void {
    this.scope = scope
  }

  @action setQuery(query: string): void {
    this.query = query
  }

  @action select(factId: string | null): void {
    this.selectedId = factId
  }

  @action togglePreview(): void {
    this.previewOpen = !this.previewOpen
  }

  private scheduleSearch(): void {
    clearTimeout(this.searchTimer)
    if (this.query.trim() === '') {
      this.search.cancel()
      return
    }
    this.search.prepare()
    this.searchTimer = setTimeout(() => this.runSearch(), SEARCH_DEBOUNCE_MS)
  }

  private runSearch(): void {
    const query = this.query.trim()
    if (query === '') return
    const bot = this.bots.find((scope) => scope.key === this.scope)
    const input =
      bot === undefined ? { query, scope: 'user' } : { query, scope: 'agent', botId: bot.botId }
    void this.search.load(
      () => this.deps.reads.search(input),
      false,
      (answer) => new Set(answer.factIds),
    )
  }

  // Row actions: the person's commands

  private async run<T>(
    key: string,
    factId: string | null,
    work: () => Promise<T>,
  ): Promise<T | undefined> {
    runInAction(() => {
      this.pending = key
      this.problem = null
    })
    try {
      return await work()
    } catch (cause) {
      runInAction(() => {
        this.problem = { factId, message: cause instanceof Error ? cause.message : String(cause) }
      })
      return undefined
    } finally {
      runInAction(() => {
        if (this.pending === key) this.pending = null
      })
    }
  }

  private submit(command: string, input: Record<string, unknown>, factId: string | null) {
    return this.run(`${command}:${factId ?? ''}`, factId, () =>
      submitNow(this.deps.transport, command, input),
    )
  }

  /** Whether `command` on `factId` is in flight. */
  isPending(command: string, factId: string): boolean {
    return this.pending === `${command}:${factId}`
  }

  /** Open the editor on a fact: a draft of its words; untouched, it follows the record. */
  @action startEdit(fact: MemoryFactModel): void {
    this.correctingId = null
    this.editing = draft(fact, {
      fields: ['text'],
      save: async (changes) => {
        if (changes.text === undefined) return
        await this.submit('memory.edit', { factId: fact.factId, text: changes.text }, fact.factId)
      },
    })
  }

  @action cancelEdit(): void {
    this.editing?.reset()
    this.editing = null
  }

  /** Save the edit: the words become the person's own (G4). */
  async saveEdit(): Promise<void> {
    const editing = this.editing
    if (editing === null) return
    await editing.submit()
    runInAction(() => {
      if (this.editing === editing && this.problem === null) this.editing = null
    })
  }

  /** Pin into the profile, or unpin back to the log; past the budget it is refused with the reason. */
  async pin(fact: MemoryFactModel, pinned: boolean): Promise<void> {
    await this.submit('memory.pin', { factId: fact.factId, pinned }, fact.factId)
  }

  @action startCorrect(fact: MemoryFactModel): void {
    this.editing = null
    this.correctingId = fact.factId
    this.correctionText = fact.text
  }

  @action setCorrection(text: string): void {
    this.correctionText = text
  }

  @action cancelCorrect(): void {
    this.correctingId = null
  }

  /** Correct (G3): the new words replace the fact, kept as history. */
  async saveCorrection(): Promise<void> {
    const factId = this.correctingId
    if (factId === null) return
    const done = await this.submit('memory.correct', { factId, text: this.correctionText }, factId)
    runInAction(() => {
      if (done !== undefined && this.correctingId === factId) this.correctingId = null
    })
  }

  /** Forget: the fact, its evidence and its search entry go. */
  async forget(fact: MemoryFactModel): Promise<void> {
    await this.submit('memory.remove', { factId: fact.factId }, fact.factId)
  }

  /** Undo a fact an agent saved: forget it, and for a correction bring back what it replaced. */
  async undo(fact: MemoryFactModel): Promise<void> {
    const replaced = this.replacedBy(fact)
    await this.submit(
      'memory.revert',
      { factId: fact.factId, ...(replaced ? { replacedFactId: replaced.factId } : {}) },
      fact.factId,
    )
  }

  // The person's setting

  async setEnabled(on: boolean): Promise<void> {
    await this.run('setting:enabled', null, () =>
      this.deps.setPreferences({ 'memory.enabled': on }),
    )
  }

  async setBudget(tokens: number): Promise<void> {
    await this.run('setting:budget', null, () =>
      this.deps.setPreferences({ 'memory.budgetTokens': tokens }),
    )
  }

  // Export

  /** Every fact with its history and evidence, as JSON. */
  async exportJson(): Promise<string | undefined> {
    const exported = await this.run('export:json', null, () => this.deps.reads.export())
    return exported === undefined ? undefined : `${JSON.stringify(exported, null, 2)}\n`
  }

  /** The same facts, readable. */
  async exportMarkdown(): Promise<string | undefined> {
    const exported = await this.run('export:md', null, () => this.deps.reads.export())
    return exported === undefined ? undefined : memoryExportMarkdown(exported)
  }
}

const SHELF_TITLES: Record<MemoryShelf, string> = {
  profile: 'Profile',
  log: 'Log',
  notes: 'Notes',
  faded: 'Faded',
  history: 'History',
}

function shelfOfExport(fact: MemoryFactExport, nowMs: number): MemoryShelf {
  if (fact.replacedBy !== null) return 'history'
  if (fact.tier === 'profile') return 'profile'
  if (fact.fadesAtMs !== null && fact.fadesAtMs <= nowMs) return 'faded'
  return fact.tier === 'note' ? 'notes' : 'log'
}

/** The export as a readable Markdown file: by scope, then by tab, each fact with how it was learned. */
export function memoryExportMarkdown(exported: MemoryExport): string {
  const nowMs = Date.parse(exported.exportedAt)
  const scopes = new Map<string, MemoryFactExport[]>()
  for (const fact of exported.facts) {
    const key = fact.scope === 'agent' ? `agent:${fact.botId}` : fact.scope
    const list = scopes.get(key)
    if (list === undefined) scopes.set(key, [fact])
    else list.push(fact)
  }
  const day = (iso: string) => iso.slice(0, 10)
  const lines = [
    '# Memory',
    '',
    `Exported ${day(exported.exportedAt)}: ${exported.facts.length} ${exported.facts.length === 1 ? 'fact' : 'facts'}. "(said)" marks your own words.`,
  ]
  const ordered = [...scopes].sort(([a], [b]) =>
    a === SHARED_SCOPE ? -1 : b === SHARED_SCOPE ? 1 : a.localeCompare(b),
  )
  for (const [key, facts] of ordered) {
    const bot = facts.find((fact) => fact.learnedByName !== null)?.learnedByName ?? 'A bot'
    lines.push('', key === SHARED_SCOPE ? '## Shared memory' : `## ${bot}'s own memory`)
    for (const shelf of MEMORY_SHELVES.map((s) => s.id)) {
      const on = facts.filter((fact) => shelfOfExport(fact, nowMs) === shelf)
      if (on.length === 0) continue
      lines.push('', `### ${SHELF_TITLES[shelf]}`, '')
      for (const fact of on) {
        const said = fact.saidByPerson ? '(said) ' : ''
        const text = shelf === 'history' ? `~~${fact.text}~~` : fact.text
        const by = fact.learnedByName === null ? '' : ` by ${fact.learnedByName}`
        const parts = [`${fact.id}`, `learned ${day(fact.createdAt)}${by}`]
        const reinforced = fact.evidence.filter((row) => row.kind === 'reinforce').length
        if (reinforced > 0)
          parts.push(`written again ${reinforced} ${reinforced === 1 ? 'time' : 'times'}`)
        if (fact.pinned) parts.push('pinned')
        if (fact.replacedBy !== null) {
          parts.push(
            `replaced by ${fact.replacedBy}${fact.validUntil ? ` on ${day(fact.validUntil)}` : ''}`,
          )
        } else if (fact.fadesAtMs !== null) {
          parts.push(
            `${nowMs >= fact.fadesAtMs ? 'faded' : 'fades'} ${day(new Date(fact.fadesAtMs).toISOString())}`,
          )
        }
        lines.push(`- ${said}${text} (${parts.join('; ')})`)
      }
    }
  }
  return `${lines.join('\n')}\n`
}
