import type { MobxPool } from '@podium/client-graph'
import type { StartupPool } from '@podium/client-graph/host'
import { UI_STATE_KEYS } from '@podium/client-core/ui-state'
import { here } from '@podium/client-graph/lookup'
import { observer } from '@podium/client-graph/react'
import { asIssueId, machinePathBasename } from '@podium/model/browser'
import { WorkRowShell } from './WorkRowShell'

/** Same record models as the completed list; only dependency-heavy activity is pending. */
export const StartupWorklist = observer(function StartupWorklist({ pool, viewport }: StartupPool) {
  return (
    <div className="flex min-h-0 flex-1 flex-col" aria-busy="true" data-testid="worklist-startup">
      <div className="flex h-12 shrink-0 items-center px-4 shell-type-label text-muted-foreground">
        Tasks
      </div>
      <div
        data-testid="work-scroll"
        className="work-scroll scroll-none min-h-0 flex-1 overflow-y-auto border-t border-hairline-bar pb-2.5"
      >
        {viewport.sections.map((section) => (
          <StartupSection key={section.key} pool={pool} section={section} />
        ))}
      </div>
    </div>
  )
})

const residentIssue = (pool: MobxPool, id: string) =>
  pool.resident('issue', id) === 'resident' ? pool.issueObject(id) : undefined

const StartupSection = observer(function StartupSection({
  pool,
  section,
}: {
  pool: MobxPool
  section: StartupPool['viewport']['sections'][number]
}) {
  const first = section.ids
    .map((id) => residentIssue(pool, id))
    .find((issue) => issue && !issue.excluded)
  if (!first) return null
  const label =
    section.key === 'pinned'
      ? 'Pinned'
      : here(first.repo)?.name || machinePathBasename(first.repoPath ?? '') || 'Tasks'
  return (
    <div
      className="relative flex min-w-0 flex-col border-b border-hairline-bar pt-1 pb-1.5"
      data-testid="project-group"
    >
      <div className="shell-type-micro flex min-h-8 items-center px-4 text-text-faint">{label}</div>
      {section.ids.map((id) => (
        <StartupRow key={id} pool={pool} id={id} />
      ))}
    </div>
  )
})

const StartupRow = observer(function StartupRow({ pool, id }: { pool: MobxPool; id: string }) {
  const issue = residentIssue(pool, id)
  if (!issue || issue.excluded) return null
  return (
    <WorkRowShell
      idLabel={issue.displayRef}
      label={issue.title}
      statusLine={<span className="text-text-faint">Loading activity…</span>}
      statusMark={<span aria-hidden="true" className="h-1.5 w-1.5" />}
      tone="idle"
      phase="queued"
      active={pool.ui?.selectedIssueId === id}
      onSelect={() => {
        pool.ui?.setSelectedIssueId(asIssueId(id))
        pool.ui?.setDevicePref(UI_STATE_KEYS.worklistOpenIntent, id)
      }}
      testId="unified-issue-row"
      domMark={id}
    />
  )
})
