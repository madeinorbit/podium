/**
 * THE MEMORY SCREEN (POD-7748, person memory design §10, G6): what agents remember
 * about the person, and what the person does with it.
 *
 *  - What a Concertmaster gets: the memory section exactly as a session without a
 *    bot's own memory gets it (the server renders it with the memory prompt
 *    module), its size against the budget, and the budget. In phase 1 (D2) only
 *    Concertmaster sessions get the section, so it is labelled that way.
 *  - Recently learned (14 days), each with Undo and Pin.
 *  - Suggestions: room for the daily job's (§9.3), filled by that task.
 *  - All facts, by tab (Profile, Log, Notes, Faded, History) and scope (the shared
 *    memory or one bot's own), with search; each row with its fading and its
 *    actions: Edit, Pin, Correct, Forget, Show where learned.
 *  - Export JSON and Markdown, and the memory switch.
 *
 * Everything it shows comes from the screen's view model (`MemoryScreen`), over the
 * shared `memoryFact` models. It is a page of Settings > Personal, beside Credentials
 * (as Grok and ChatGPT keep memory under settings), reached from the rail, the
 * command palette ("Go to Memory"), the podium link `/settings/memory`, or a
 * "Remembered: …" receipt (on that fact).
 */

import { useCommands, useRequestClient, useUi } from '@podium/client-core/react'
import {
  ageLabel,
  fadesInLabel,
  MEMORY_SHELVES,
  MemoryScreen,
  type MemoryScreenReads,
  SHARED_SCOPE,
} from '@podium/client-graph/memory-screen'
import type { MemoryFactModel } from '@podium/client-graph/models'
import { myPreferences } from '@podium/client-graph/per-user-records'
import { observer } from '@podium/client-graph/react'
import { now } from '@podium/mobx-helpers'
import { MEMORY_SETTINGS } from '@podium/model/browser'
import type { SyncSubmitTransport } from '@podium/protocol'
import { ChevronRight, Pin } from 'lucide-react'
import { type JSX, useEffect, useState } from 'react'
import { useWorklistPool, useWorklistPoolProjection } from '@/app/store-worklist-pool'
import type { Trpc } from '@/app/trpc'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useFeature } from '@/lib/use-feature'
import { cn } from '@/lib/utils'

const HOUR_MS = 3_600_000

/** The budgets the person may choose (design §7.1): 300 to 1,500 tokens, as Select items. */
const BUDGETS = (() => {
  const { min, max } = MEMORY_SETTINGS.budgetTokens
  const out: { value: string; label: string }[] = []
  for (let tokens = min; tokens <= max; tokens += 100)
    out.push({ value: String(tokens), label: `Budget ${tokens}` })
  return out
})()

const ownerOf = (pool: Parameters<typeof myPreferences>[0]): string | undefined =>
  myPreferences(pool)?.id

/** Settings > Memory: the person's own memory, opened on a fact when a receipt names one. */
export function MemorySection(): JSX.Element {
  const owner = useWorklistPoolProjection(ownerOf, undefined)
  return owner === undefined ? (
    <p className="memory-empty">Loading…</p>
  ) : (
    <MemoryScreenHost owner={owner} />
  )
}

const MemoryScreenHost = observer(function MemoryScreenHost({
  owner,
}: {
  owner: string
}): JSX.Element | null {
  const concertmaster = useFeature('concertmaster')
  const trpc = useRequestClient<Trpc>()
  const pool = useWorklistPool()
  const ui = useUi()
  const setPreferences = useCommands<Trpc>().preferences.setPreferences
  const [screen] = useState(() =>
    pool === null
      ? null
      : new MemoryScreen(
          {
            pool,
            transport: trpc as unknown as SyncSubmitTransport,
            reads: memoryReads(trpc),
            setPreferences,
          },
          owner,
          ui.memoryFactId === null ? undefined : { factId: ui.memoryFactId },
        ),
  )
  useEffect(() => screen?.open(), [screen])
  // A receipt opened while the page is already open names another fact.
  const focus = ui.memoryFactId
  useEffect(() => {
    if (focus !== null) screen?.select(focus)
  }, [screen, focus])
  if (screen === null) return null
  return (
    <MemoryScreenBody
      concertmaster={concertmaster}
      screen={screen}
      onShowWhereLearned={(id) => ui.navigateToSession(id)}
    />
  )
})

/** The server reads, over tRPC (`memory.*`). */
function memoryReads(trpc: Trpc): MemoryScreenReads {
  return {
    preview: () => trpc.memory.preview.query(),
    search: (input) => trpc.memory.search.query(input),
    export: () => trpc.memory.export.query() as ReturnType<MemoryScreenReads['export']>,
  }
}

/** Hand a text to the browser as a file. */
function download(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** The screen's body, given its view model: what the harness draws too. */
export const MemoryScreenBody = observer(function MemoryScreenBody({
  concertmaster,
  screen,
  onShowWhereLearned,
}: {
  concertmaster: boolean
  screen: MemoryScreen
  onShowWhereLearned: (sessionId: string) => void
}): JSX.Element {
  return (
    <div className="memory-scroll" data-testid="memory-screen">
      {concertmaster && <PreviewSection screen={screen} />}
      <RecentSection screen={screen} />
      {/* The daily job's suggestions (design §9.3) take this place when they exist. */}
      <section className="memory-section memory-suggestions" data-slot="suggestions" hidden />
      <AllFacts screen={screen} onShowWhereLearned={onShowWhereLearned} />
      <Footer screen={screen} />
    </div>
  )
})

const PreviewSection = observer(function PreviewSection({
  screen,
}: {
  screen: MemoryScreen
}): JSX.Element {
  useEffect(() => screen.openPreview(), [screen])
  const answer = screen.preview.answer
  const over = answer !== undefined && answer.tokens > answer.budgetTokens
  return (
    <section className="memory-section" aria-labelledby="memory-preview-head">
      <h3 className="memory-section-head" id="memory-preview-head">
        What a Concertmaster gets
        <span className="memory-size" data-over={over || undefined}>
          {answer === undefined ? '…' : `${answer.tokens} / ${answer.budgetTokens} tokens`}
        </span>
        <span className="memory-budget">
          <Select
            items={BUDGETS}
            value={String(screen.budgetTokens)}
            disabled={screen.pending === 'setting:budget'}
            onValueChange={(value) => {
              if (value !== null) void screen.setBudget(Number(value))
            }}
          >
            <SelectTrigger size="sm" aria-label="Memory budget in tokens">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              {BUDGETS.map((budget) => (
                <SelectItem key={budget.value} value={budget.value}>
                  {budget.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </span>
      </h3>
      {!screen.enabled ? (
        <p className="memory-hint">
          Memory is off: agents see none of it, and cannot save new facts.
        </p>
      ) : answer?.text === '' ? (
        <p className="memory-hint">Nothing yet: agents save facts about you as they learn them.</p>
      ) : (
        <>
          <button
            type="button"
            data-pressable
            className="memory-disclosure"
            aria-expanded={screen.previewOpen}
            onClick={() => screen.togglePreview()}
          >
            <ChevronRight size={13} aria-hidden="true" />
            Preview the memory section
          </button>
          {screen.previewOpen && (
            <pre className="memory-preview" data-testid="memory-preview">
              {answer?.text ?? 'Loading…'}
            </pre>
          )}
        </>
      )}
      {screen.preview.error !== null && (
        <p className="memory-problem" role="alert">
          {screen.preview.error}
        </p>
      )}
    </section>
  )
})

/** "log · inferred · Release bot", the row's quiet line. */
function factMeta(fact: MemoryFactModel): string {
  const parts = [fact.tier, fact.saidByPerson ? 'said' : 'inferred']
  if (fact.learnedByName !== undefined) parts.push(fact.learnedByName)
  return parts.join(' · ')
}

const RecentSection = observer(function RecentSection({
  screen,
}: {
  screen: MemoryScreen
}): JSX.Element {
  const recent = screen.recent
  const nowMs = now(HOUR_MS)
  return (
    <section className="memory-section" aria-labelledby="memory-recent-head">
      <h3 className="memory-section-head" id="memory-recent-head">
        Recently learned <span className="memory-hint">14 days</span>
      </h3>
      {recent.length === 0 ? (
        <p className="memory-hint">
          {screen.held ? 'Nothing new in the last two weeks.' : 'Loading…'}
        </p>
      ) : (
        <ul className="memory-list">
          {recent.map((fact) => (
            <li key={fact.id} className="memory-row" data-testid="memory-recent-row">
              <div className="memory-row-main">
                <span className="memory-text">{fact.text}</span>
                <span className="memory-meta">
                  {factMeta(fact)} · {ageLabel(fact.createdAt, nowMs)}
                </span>
              </div>
              <div className="memory-actions">
                <button
                  type="button"
                  data-pressable
                  className="memory-action"
                  disabled={screen.isPending('memory.revert', fact.factId)}
                  onClick={() => void screen.undo(fact)}
                >
                  Undo
                </button>
                {fact.tier !== 'profile' && (
                  <button
                    type="button"
                    data-pressable
                    className="memory-action"
                    disabled={screen.isPending('memory.pin', fact.factId)}
                    onClick={() => void screen.pin(fact, true)}
                  >
                    Pin
                  </button>
                )}
              </div>
              <RowProblem screen={screen} factId={fact.factId} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
})

const RowProblem = observer(function RowProblem({
  screen,
  factId,
}: {
  screen: MemoryScreen
  factId: string
}): JSX.Element | null {
  const problem = screen.problem
  if (problem === null || problem.factId !== factId) return null
  return (
    <p className="memory-problem" role="alert">
      {problem.message}
    </p>
  )
})

const AllFacts = observer(function AllFacts({
  screen,
  onShowWhereLearned,
}: {
  screen: MemoryScreen
  onShowWhereLearned: (sessionId: string) => void
}): JSX.Element {
  const counts = screen.shelfCounts
  const listed = screen.listed
  const scopes = [
    { value: SHARED_SCOPE, label: 'Shared' },
    ...screen.bots.map((bot) => ({ value: bot.key, label: `${bot.name}'s own` })),
  ]
  return (
    <section className="memory-section" aria-labelledby="memory-all-head">
      <div className="memory-all-bar">
        <h3 className="memory-section-head" id="memory-all-head">
          All facts
        </h3>
        <input
          type="search"
          className="memory-search"
          placeholder="Search…"
          aria-label="Search facts"
          value={screen.query}
          onChange={(event) => screen.setQuery(event.target.value)}
        />
        <Select
          items={scopes}
          value={screen.scope}
          onValueChange={(value) => {
            if (value !== null) screen.setScope(value)
          }}
        >
          <SelectTrigger size="sm" className="memory-scope" aria-label="Whose memory">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {scopes.map((scope) => (
              <SelectItem key={scope.value} value={scope.value}>
                {scope.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="memory-tabs" role="tablist" aria-label="Facts by kind">
        {MEMORY_SHELVES.map((shelf) => (
          <button
            key={shelf.id}
            type="button"
            role="tab"
            data-pressable
            className="memory-tab"
            aria-selected={screen.shelf === shelf.id}
            onClick={() => screen.setShelf(shelf.id)}
          >
            {shelf.label}
            {counts[shelf.id] > 0 && <span className="memory-count">{counts[shelf.id]}</span>}
          </button>
        ))}
      </div>
      {listed.length === 0 ? (
        <p className="memory-hint">
          {!screen.held
            ? 'Loading…'
            : screen.searching
              ? screen.search.loading
                ? 'Searching…'
                : 'No facts here match.'
              : 'No facts here.'}
        </p>
      ) : (
        <ul className="memory-list" role="tabpanel">
          {listed.map((fact) => (
            <FactRow
              key={fact.id}
              fact={fact}
              screen={screen}
              onShowWhereLearned={onShowWhereLearned}
            />
          ))}
        </ul>
      )}
      {screen.problem !== null && screen.problem.factId === null && (
        <p className="memory-problem" role="alert">
          {screen.problem.message}
        </p>
      )}
    </section>
  )
})

/** The fading bar: how much is left before the fact fades (design §6.1). */
const Fading = observer(function Fading({ fact }: { fact: MemoryFactModel }): JSX.Element | null {
  if (fact.fadesAtMs === undefined || fact.isHistory) return null
  const left = fact.retention
  return (
    <span className="memory-fading" title={`Retention ${Math.round(left * 100)}%`}>
      <span className="memory-fading-bar" aria-hidden="true">
        <span style={{ width: `${Math.round(left * 100)}%` }} />
      </span>
      {fadesInLabel(fact.fadesInMs)}
    </span>
  )
})

const FactRow = observer(function FactRow({
  fact,
  screen,
  onShowWhereLearned,
}: {
  fact: MemoryFactModel
  screen: MemoryScreen
  onShowWhereLearned: (sessionId: string) => void
}): JSX.Element {
  const selected = screen.selectedId === fact.factId
  const editing = screen.editing?.model === fact ? screen.editing : null
  const correcting = screen.correctingId === fact.factId
  const learnedIn = fact.learnedBySessionId
  return (
    <li
      className={cn('memory-row', selected && 'is-selected')}
      data-testid="memory-fact-row"
      data-fact={fact.factId}
    >
      <button
        type="button"
        className="memory-row-main memory-row-select"
        aria-expanded={selected}
        onClick={() => screen.select(selected ? null : fact.factId)}
      >
        <span className="memory-text">
          {fact.pinned && <Pin size={12} className="memory-pin" aria-label="Pinned" />}
          {fact.saidByPerson && <span className="memory-said">(said)</span>}
          {fact.text}
        </span>
        <span className="memory-meta">
          {factMeta(fact)}
          {fact.isHistory &&
            fact.validUntil !== undefined &&
            ` · replaced ${fact.validUntil.slice(0, 10)}`}
          <Fading fact={fact} />
        </span>
      </button>
      {editing !== null && (
        <div className="memory-editor">
          <textarea
            aria-label="Fact"
            value={editing.text}
            maxLength={MEMORY_SETTINGS.factMaxCharacters}
            onChange={(event) => {
              editing.text = event.target.value
            }}
          />
          <div className="memory-actions">
            <button
              type="button"
              data-pressable
              className="memory-action is-primary"
              disabled={!editing.isDirty || screen.isPending('memory.edit', fact.factId)}
              onClick={() => void screen.saveEdit()}
            >
              Save
            </button>
            <button
              type="button"
              data-pressable
              className="memory-action"
              onClick={() => screen.cancelEdit()}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {correcting && (
        <div className="memory-editor">
          <textarea
            aria-label="Correction"
            value={screen.correctionText}
            maxLength={MEMORY_SETTINGS.factMaxCharacters}
            onChange={(event) => screen.setCorrection(event.target.value)}
          />
          <p className="memory-hint">
            The old fact is kept under History; agents see only this one.
          </p>
          <div className="memory-actions">
            <button
              type="button"
              data-pressable
              className="memory-action is-primary"
              disabled={
                screen.correctionText.trim() === fact.text ||
                screen.isPending('memory.correct', fact.factId)
              }
              onClick={() => void screen.saveCorrection()}
            >
              Correct
            </button>
            <button
              type="button"
              data-pressable
              className="memory-action"
              onClick={() => screen.cancelCorrect()}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {selected && editing === null && !correcting && (
        <div className="memory-actions memory-row-actions">
          {!fact.isHistory && (
            <>
              <button
                type="button"
                data-pressable
                className="memory-action"
                onClick={() => screen.startEdit(fact)}
              >
                Edit
              </button>
              <button
                type="button"
                data-pressable
                className="memory-action"
                disabled={screen.isPending('memory.pin', fact.factId)}
                onClick={() => void screen.pin(fact, !fact.pinned)}
              >
                {fact.pinned ? 'Unpin' : 'Pin'}
              </button>
              <button
                type="button"
                data-pressable
                className="memory-action"
                onClick={() => screen.startCorrect(fact)}
              >
                Correct
              </button>
            </>
          )}
          <button
            type="button"
            data-pressable
            className="memory-action is-danger"
            disabled={screen.isPending('memory.remove', fact.factId)}
            onClick={() => void screen.forget(fact)}
          >
            Forget
          </button>
          {learnedIn !== undefined && (
            <button
              type="button"
              data-pressable
              className="memory-action"
              onClick={() => onShowWhereLearned(learnedIn)}
            >
              Show where learned
            </button>
          )}
        </div>
      )}
      <RowProblem screen={screen} factId={fact.factId} />
    </li>
  )
})

const Footer = observer(function Footer({ screen }: { screen: MemoryScreen }): JSX.Element {
  const exportAs = async (kind: 'json' | 'md') => {
    const text = kind === 'json' ? await screen.exportJson() : await screen.exportMarkdown()
    if (text === undefined) return
    const day = new Date().toISOString().slice(0, 10)
    if (kind === 'json') download(`podium-memory-${day}.json`, 'application/json', text)
    else download(`podium-memory-${day}.md`, 'text/markdown', text)
  }
  return (
    <footer className="memory-footer">
      <button
        type="button"
        data-pressable
        className="memory-action"
        disabled={screen.pending === 'export:json'}
        onClick={() => void exportAs('json')}
      >
        Export JSON
      </button>
      <button
        type="button"
        data-pressable
        className="memory-action"
        disabled={screen.pending === 'export:md'}
        onClick={() => void exportAs('md')}
      >
        Export Markdown
      </button>
      <div className="memory-switch">
        <span id="memory-switch-label">Memory</span>
        <Switch
          aria-labelledby="memory-switch-label"
          checked={screen.enabled}
          disabled={screen.pending === 'setting:enabled'}
          onCheckedChange={(next) => void screen.setEnabled(next)}
        />
        <span className="memory-switch-state">{screen.enabled ? 'On' : 'Off'}</span>
      </div>
    </footer>
  )
})
