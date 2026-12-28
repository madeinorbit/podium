import type { SessionView } from '@podium/client-core/session-values'
import { type PageIssue, subTaskStateWord } from '@podium/client-graph/issue-page'
import { childProgressOf } from '@podium/client-graph/lookup'
/**
 * The sub-task list — one flat list in slice order, plus an inline add-row.
 * Split out of IssuePage.tsx (POD-646).
 *
 * FLAT, THE WAY LINEAR LISTS SUB-ISSUES (POD-1163). This used to partition into
 * open children, then a bordered `<details>` box labelled "✓ n done", then (on a
 * finished parent only) the done children again unfolded — three code paths and
 * two visual grammars over one list of six rows. A fold is worth its cost when
 * what it hides is long and low-value; a task's children are neither, they are
 * the decomposition of the thing you are reading, and a parent whose sub-tasks
 * are half finished should look half finished at a glance rather than look
 * empty with a disclosure under it. A done child now stays in place and says so
 * the way every other issue row in the app says it: its status glyph, and its
 * title stepped down one rung of ink. One list, one order, no box.
 *
 * WHERE THE CHILDREN COME FROM. The list is `subIssuesOf` from the ISSUES slice,
 * read once by the page model — not a `.filter(i => i.parentId === id)` here.
 * The slice's version is the one that keeps ARCHIVED children visible (POD-133),
 * and re-deriving it locally is how that decision silently gets lost on one
 * surface. The open/done partition below is a rendering split of that one list,
 * not a second derivation of it.
 *
 * PARTIAL WORLD. This counts and lists what the replica HOLDS. A child the
 * principal cannot see is not listed and is not hinted at either — the slice's
 * `branchRollup` note says the same thing about counts, since a count IS an
 * existence fact and §3.1.2 leaves that policy open.
 */
import type { IssueId } from '@podium/model/browser'
import { isFinished } from '@podium/model/browser'
import { issueDisplayRef } from '@podium/protocol'
import { Plus } from 'lucide-react'
import type { JSX } from 'react'
import type { IssueViewModel } from '@/app/store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SandboxChip } from '@/features/machines/SandboxChip'
import { SubtaskSandboxChoice } from '@/features/machines/SubtaskSandbox'
import { cn } from '@/lib/utils'
import { NotAvailable } from '../BodyPending'
import { IssueStatusPicker } from '../IssueStatusPicker'
import { issueIdTitle, issueStateWord } from '../issue-card'
import { confirmedWorkingAgentCountsByIssue } from '../issues-display'
import { useIssueStatusApply } from '../use-issue-status-apply'
import { SectionHeading } from './chrome'
import { issueObserver as observer } from './issue-observer'
import { useIssuePageContext } from './issue-page-data'

const STATE_TONE = {
  attention: 'text-attention',
  alert: 'text-destructive',
  live: 'text-live',
  quiet: 'text-text-dim',
} as const

/**
 * One sub-task, in the BOARD CARD'S GRAMMAR (POD-591).
 *
 * A sub-task is a task, so it ends in the same word the card's state line starts
 * with — `issueStateWord` reads the top of the same ranked list. Before this the
 * row ended in an assignee avatar, which is the one thing about a sub-task that
 * almost never changes, and said nothing about whether the child was blocked,
 * working or waiting on the operator. POD-1163 dropped that avatar fallback
 * outright: a state word or nothing, so every row in the list ends on the same
 * axis and a quiet child reads as quiet rather than as an identity badge.
 */
const SubTaskRow = observer(function SubTaskRow({
  child,
  workingAgents,
  onNavigate,
  onStatusPick,
}: {
  child: IssueViewModel
  workingAgents: number
  onNavigate: (id: IssueId) => void
  onStatusPick: (issue: IssueViewModel, value: string) => void
}): JSX.Element {
  // A pooled child reads what the page's tree brings, and draws without its
  // word while that is on its way (POD-7611); a supplied one is complete.
  const held = 'heldDependents' in child ? subTaskStateWord(child as PageIssue) : undefined
  const state =
    held === undefined
      ? issueStateWord(child, workingAgents)
      : typeof held === 'symbol'
        ? null
        : held
  const finished = isFinished(child)
  return (
    <button
      data-pressable
      type="button"
      className={cn(
        '-mx-2 flex min-h-[28px] items-center gap-2 rounded-[4.8px] px-2 text-left text-[12px] transition-colors hover:bg-accent',
        child.archived && 'opacity-60',
      )}
      title={issueIdTitle(child)}
      onClick={() => onNavigate(child.id)}
    >
      {/* The glyph is the child's status AND the door onto changing it — a
          sub-task is most often moved from the parent you are reading, not from
          its own page (POD-1271). */}
      <IssueStatusPicker issue={child} onPick={(value) => onStatusPick(child, value)} />
      <span className="w-[56px] flex-none font-mono shell-type-micro text-text-faint tabular-nums">
        {issueDisplayRef(child)}
      </span>
      {/* Finished children step down one rung of ink and stay in place — the
          glyph beside them already carries WHICH ending. No strikethrough: the
          list is scanned for what is left, not read as a crossed-out receipt. */}
      <span className={cn('min-w-0 flex-1 truncate', finished && 'text-text-dim')}>
        {'authoredTitle' in child ? (child as PageIssue).authoredTitle : child.title}
      </span>
      <SandboxChip issueId={child.id} compact />
      {child.archived && (
        <span className="flex-none font-mono shell-type-micro text-text-faint uppercase tracking-[0.04em]">
          archived
        </span>
      )}
      {state && (
        <span
          className={cn(
            'flex-none font-mono shell-type-micro tabular-nums',
            STATE_TONE[state.tone],
          )}
        >
          {state.text}
        </span>
      )}
    </button>
  )
})

export const IssueSubIssues = observer(function IssueSubIssues({
  issue,
  subIssues: suppliedChildren,
  sessions,
  now,
  busy,
  addingChild,
  childTitle,
  onAddingChange,
  onChildTitleChange,
  onCreate,
  onNavigate,
}: {
  issue: IssueViewModel
  /** Named `subIssues` rather than `children`: a `children` PROP on a component
   *  that does not render its React children is the one thing React's own
   *  vocabulary reserves, and biome's noChildrenProp is right to refuse it. */
  subIssues?: IssueViewModel[]
  sessions?: SessionView[]
  now?: number
  busy: boolean
  addingChild: boolean
  childTitle: string
  onAddingChange: (adding: boolean) => void
  onChildTitleChange: (title: string) => void
  onCreate: (title: string) => void
  onNavigate: (id: IssueId) => void
}): JSX.Element {
  const status = useIssueStatusApply()
  const page = useIssuePageContext()
  const row = suppliedChildren ? undefined : page?.views.row(issue.id)
  // Refused (POD-7595): no rows, no count, no empty list; it will not load by itself.
  const unavailable = row?.childrenUnavailable === true
  const rows = suppliedChildren ?? (unavailable ? [] : row?.children) ?? []
  if (typeof rows === 'symbol') throw rows
  const subIssues = rows
  const progress = unavailable ? undefined : childProgressOf(issue)
  const legacyWorkers =
    suppliedChildren && sessions
      ? confirmedWorkingAgentCountsByIssue(suppliedChildren, sessions, now ?? Date.now())
      : undefined
  return (
    <section className="mb-9 flex flex-col gap-1.5" data-testid="sub-issues">
      <SectionHeading
        count={
          progress && progress.childCount > 0
            ? `${progress.childDoneCount}/${progress.childCount}`
            : undefined
        }
      >
        Sub-tasks
      </SectionHeading>
      {/* Slice order, every child, finished or not — see the module note. The
          heading's `n/m` is where the done COUNT is answered; the list itself
          answers what the children are. */}
      {unavailable && <NotAvailable what="sub-tasks" />}
      {subIssues.length > 0 && <SubtaskSandboxChoice issue={issue} disabled={busy} />}
      {subIssues.map((child) => (
        <SubTaskRow
          key={child.id}
          child={child}
          workingAgents={legacyWorkers?.get(child.id) ?? 0}
          onNavigate={onNavigate}
          onStatusPick={status.pick}
        />
      ))}
      {/* The close guard for a CHILD, mounted beside the list rather than in
          the row: the row it belongs to can repaint (or leave the list, once
          closed) while the dialog stands. The page's own close guard is a
          different dialog about a different issue. */}
      {status.dialog}
      {addingChild ? (
        <Input
          autoFocus
          placeholder="Sub-task title…"
          aria-label="Sub-task title"
          value={childTitle}
          onChange={(e) => onChildTitleChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && childTitle.trim()) {
              e.preventDefault()
              // Guard double-submit ourselves — the input stays enabled
              // across creates so rapid Enter-driven entry keeps flowing.
              if (busy) return
              onCreate(childTitle.trim())
            } else if (e.key === 'Escape') {
              e.preventDefault()
              onAddingChange(false)
              onChildTitleChange('')
            }
          }}
        />
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="w-fit justify-start text-muted-foreground"
          onClick={() => onAddingChange(true)}
        >
          <Plus size={13} aria-hidden="true" /> Add sub-task
        </Button>
      )}
    </section>
  )
})
