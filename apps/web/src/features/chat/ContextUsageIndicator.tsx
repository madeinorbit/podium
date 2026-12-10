import { Popover } from '@base-ui/react/popover'
import { relativeTime } from '@podium/client-core/focus'
import { useCommands, useRequestClient } from '@podium/client-core/react'
import { ContextDetailView } from '@podium/client-graph/context-detail'
import type { SessionModel } from '@podium/client-graph/models'
import { awaitEffect, effectShortfall } from '@podium/client-graph/write/await-effect'
import type {
  ContextCapacity,
  ContextComposition,
  ContextCompositionRow,
  ContextLastRequest,
  ContextQuantity,
} from '@podium/model/browser'
import { ChevronDown, Shrink } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import { useEffect, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { usePanelVisible } from '@/app/panel-visible'
import { useWorklistPool } from '@/app/store-worklist-pool'
import type { Trpc } from '@/app/trpc'
import { Button } from '@/components/ui/button'
import { useAgeNow } from '@/lib/clock-hooks'
import { MENU_HOVER_CARD } from '@/lib/menu-surface'
import { cn } from '@/lib/utils'

const ContextLastKnownAge = observer(function ContextLastKnownAge({
  session,
}: {
  session: SessionModel
}) {
  const at = session.contextLastAt
  const now = useAgeNow(at ?? 0, 0, at !== undefined)
  return at === undefined ? null : (
    <p className="text-text-dim">
      Last known ·{' '}
      <time dateTime={new Date(at).toISOString()}>
        {relativeTime(new Date(at).toISOString(), now)}
      </time>
    </p>
  )
})

const numbers = new Intl.NumberFormat('en-US', { maximumFractionDigits: 20 })
const percentages = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const compactNumbers = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 0,
})
const measuredTime = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
})
const capacityBasis: Record<ContextCapacity['basis'], string> = {
  native: 'Native context window',
  configured: 'Configured context window',
  'model-metadata': 'Model context window',
  fallback: 'Fallback context window',
}
const stateLabel = {
  available: 'Current measurement',
  stale: 'Stale measurement',
  pending: 'Waiting for measurement',
  unavailable: 'Measurement unavailable',
  unsupported: 'Context unsupported',
  unknown: 'Context not reported',
}

function quantityText(value: ContextQuantity | undefined, suffix = ''): string {
  return value === undefined
    ? 'Unknown'
    : `${(suffix === '%' ? percentages : numbers).format(value.value)}${suffix} (${value.accuracy})`
}

/** Reads the shared model late. Hidden/warm panels own no detail request. */
export function ContextUsageIndicator({
  session,
  active = true,
}: {
  session: SessionModel | undefined
  active?: boolean
}) {
  const visible = usePanelVisible()
  return session && active && visible ? <ContextCircle key={session.id} session={session} /> : null
}

const ContextCircle = observer(function ContextCircle({ session }: { session: SessionModel }) {
  const [open, setOpen] = useState(false)
  const triggerId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const dismissedFocus = useRef(false)
  const pointerFocus = useRef(false)
  const returnFocus = useRef(false)
  const changeOpen = (next: boolean, details?: Popover.Root.ChangeEventDetails) => {
    if (
      !next &&
      details?.reason === 'trigger-hover' &&
      (trigger.current === document.activeElement ||
        popup.current?.contains(document.activeElement))
    ) {
      details.cancel()
      return
    }
    if (!next) {
      const explicit =
        details?.reason === 'escape-key' ||
        details?.reason === 'close-press' ||
        details?.reason === 'trigger-press'
      returnFocus.current = explicit && (popup.current?.contains(document.activeElement) ?? false)
      dismissedFocus.current =
        explicit && (trigger.current === document.activeElement || returnFocus.current)
    }
    setOpen(next)
  }

  useEffect(() => {
    if (!open) return
    // Hover leaves the caret in the textarea. Consume Escape before composer
    // and global bubble handlers can treat it as a cancel-run shortcut.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      returnFocus.current = popup.current?.contains(document.activeElement) ?? false
      dismissedFocus.current = trigger.current === document.activeElement || returnFocus.current
      setOpen(false)
    }
    document.addEventListener('keydown', dismiss, true)
    return () => document.removeEventListener('keydown', dismiss, true)
  }, [open])

  const occupancy = session.contextOccupancy
  const percent = session.contextPercent
  const over = session.contextState === 'available' && percent !== undefined && percent > 100
  const high = session.contextState === 'available' && percent !== undefined && percent >= 80
  // A count or reported percentage alone never invents a denominator. Only
  // the drawing uses the model's bounded ratio. Only displayed percentages
  // are rounded; the normalized measurement and native token counts stay intact.
  const ratio = session.contextCapacity === undefined ? undefined : session.contextRatio
  const label = [
    'Context usage',
    stateLabel[session.contextState],
    occupancy?.usedTokens && `${quantityText(occupancy.usedTokens)} tokens used`,
    session.contextCapacity && `${quantityText(session.contextCapacity)} tokens available`,
    percent !== undefined &&
      `${percentages.format(percent)}%${occupancy?.percent ? ` (${occupancy.percent.accuracy})` : ' (reported)'}`,
    occupancy?.remainingTokens && `${quantityText(occupancy.remainingTokens)} tokens remaining`,
    !session.contextCapacity && 'Capacity unknown',
    over && 'Over capacity',
    session.contextReason?.message,
  ]
    .filter(Boolean)
    .join('. ')

  return (
    <Popover.Root open={open} onOpenChange={changeOpen} triggerId={triggerId} modal={false}>
      <Popover.Trigger
        id={triggerId}
        ref={trigger}
        type="button"
        openOnHover
        delay={180}
        closeDelay={120}
        data-testid="context-usage"
        data-state={session.contextState}
        data-determinate={ratio !== undefined}
        aria-label={label}
        className={cn(
          'relative inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-[6px] px-1.5',
          'text-muted-foreground hover:bg-hairline-soft hover:text-text-strong',
          high && 'text-warning hover:text-warning',
          session.contextState === 'stale' && 'opacity-60',
          'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        )}
        onPointerDown={() => {
          pointerFocus.current = true
        }}
        onFocus={() => {
          if (!pointerFocus.current && !dismissedFocus.current) changeOpen(true)
          pointerFocus.current = false
        }}
        onBlur={() => {
          dismissedFocus.current = false
          pointerFocus.current = false
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
        }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="7.7" stroke="currentColor" strokeWidth="4.1" opacity=".18" />
          {ratio !== undefined && ratio > 0 && (
            <circle
              cx="12"
              cy="12"
              r="7.7"
              pathLength="100"
              stroke="currentColor"
              strokeWidth="4.1"
              strokeLinecap="round"
              strokeDasharray={`${ratio * 100} 100`}
              transform="rotate(-90 12 12)"
            />
          )}
          {ratio === undefined && <path d="M9 12h6" stroke="currentColor" strokeWidth="1.5" />}
        </svg>
        <span aria-hidden="true" className="font-mono text-[11px] leading-none tabular-nums">
          {percent === undefined ? '—' : `${percentages.format(percent)}%`}
        </span>
        {session.contextState === 'stale' && (
          <span
            aria-hidden="true"
            className="absolute right-0.5 top-0.5 size-1 rounded-full bg-current"
          />
        )}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="isolate z-50"
        >
          <Popover.Popup
            ref={popup}
            data-testid="context-usage-panel"
            initialFocus={false}
            onKeyDown={(event) => {
              // Native disclosures and buttons keep their default activation,
              // without forwarding Enter/Space into composer submit handlers.
              if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
            }}
            finalFocus={() => (returnFocus.current ? trigger.current : false)}
            className={cn(
              MENU_HOVER_CARD,
              'w-[338px] max-w-[calc(100vw-24px)] max-h-[min(32rem,var(--available-height))]',
              'flex flex-col overflow-hidden rounded-[12px] bg-popover p-0',
              'text-[11px] leading-relaxed outline-none',
            )}
          >
            <div className="flex shrink-0 items-center justify-between gap-3 px-[18px] pb-3 pt-4">
              <Popover.Title className="text-[12px] font-medium text-text-strong">
                Context usage
              </Popover.Title>
              <div className="flex items-center gap-2">
                <ContextReadingBadge session={session} />
                <Popover.Close
                  type="button"
                  aria-label="Close context usage"
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded text-text-dim hover:bg-hairline-soft focus-visible:outline-2 focus-visible:outline-ring"
                >
                  ×
                </Popover.Close>
              </div>
            </div>
            <div
              data-testid="context-usage-body"
              className="min-h-0 overflow-y-auto overscroll-contain px-[18px] pb-4 [overflow-wrap:anywhere]"
            >
              <ContextSummary session={session} />
              {open && <ContextBreakdown session={session} />}
              <ContextMeasurementDetails session={session} />
              <ContextBasisNote session={session} />
            </div>
            <CompactAction session={session} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
})

/** Why a compaction did not run, in the person's words. */
function compactRefusal(code: string | undefined, fallback: string | undefined): string {
  switch (code) {
    case 'busy':
      return 'the agent is working; try again when its turn ends'
    case 'needs_user':
      return 'the agent is waiting for your answer'
    case 'not_running':
      return 'the session is not running'
    case 'unsupported':
      return 'this session cannot compact on request'
    default:
      return fallback ?? 'it did not run'
  }
}

/**
 * COMPACT THE CONTEXT NOW (POD-7657). Offered only where the session's driver
 * compacts on request (sessions without a terminal; in a terminal a person
 * types the harness's own command). A `session.compact` effect record: the
 * driver answers on the record, and the compaction itself shows in the
 * conversation and in the measurement above.
 */
const CompactAction = observer(function CompactAction({ session }: { session: SessionModel }) {
  const commands = useCommands<Trpc>()
  const pool = useWorklistPool()
  const [asking, setAsking] = useState(false)
  const hintId = useId()
  if (!session.canCompact) return null
  const waits = session.compactWaitsForTurn
  const compact = () => {
    setAsking(true)
    const failed = (why: string) => toast.error(`Compaction failed — ${why}`)
    void commands.sessions.compact(session.sessionId).then(
      async (effectId) => {
        const effect = pool
          ? await awaitEffect(pool, effectId, {
              signal: AbortSignal.timeout(COMPACT_FOLLOW_MS),
            }).catch(() => undefined)
          : undefined
        setAsking(false)
        if (effect === undefined) return
        if (effect.status === 'succeeded') {
          toast.success('Compacting the context')
          return
        }
        if (effectShortfall(effect) !== undefined)
          failed(compactRefusal(effect.error?.code, effectShortfall(effect)))
      },
      (error: unknown) => {
        setAsking(false)
        failed(error instanceof Error ? error.message : String(error))
      },
    )
  }
  return (
    <section
      aria-label="Context actions"
      data-testid="context-compact-footer"
      className="shrink-0 border-t border-hairline-soft bg-foreground/[0.025] px-[18px] py-3"
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-8 w-full gap-2 rounded-[6px] border-hairline-bar bg-transparent text-[11px] font-medium text-text-strong shadow-none hover:bg-hairline-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring dark:border-hairline-bar dark:bg-transparent dark:hover:bg-hairline-soft"
        data-testid="context-compact"
        aria-describedby={hintId}
        disabled={waits}
        pending={asking}
        pendingLabel="Compacting…"
        onClick={compact}
      >
        <span className="inline-flex items-center gap-2">
          <Shrink aria-hidden="true" className="size-3.5 text-text-dim" />
          Compact context
        </span>
      </Button>
      <p
        id={hintId}
        role="status"
        className="mt-1.5 text-center text-[9px] leading-relaxed text-text-dim"
      >
        {asking
          ? 'Waiting for the agent to confirm.'
          : waits
            ? 'Available after this turn finishes.'
            : 'Summarize this conversation to free up space.'}
      </p>
    </section>
  )
})

/** How long the device that asked follows the record: its one-minute start
 *  deadline, then the driver's answer. */
const COMPACT_FOLLOW_MS = 2 * 60 * 1000

function AccuracyBadge({ accuracy }: { accuracy: ContextQuantity['accuracy'] | undefined }) {
  return accuracy ? (
    <span className="rounded-[4px] border border-hairline-bar px-1.5 py-0.5 text-[9px] font-normal capitalize text-text-dim">
      {accuracy}
    </span>
  ) : null
}

function commonAccuracy(
  values: (ContextQuantity | undefined)[],
): ContextQuantity['accuracy'] | undefined {
  const known = values.filter((value) => value !== undefined)
  const first = known[0]?.accuracy
  return first && known.every((value) => value.accuracy === first) ? first : undefined
}

const ContextReadingBadge = observer(function ContextReadingBadge({
  session,
}: {
  session: SessionModel
}) {
  const accuracy =
    session.contextOccupancy?.percent?.accuracy ??
    session.contextOccupancy?.usedTokens?.accuracy ??
    (session.contextProvenance === 'legacy-percent' ? 'reported' : undefined)
  return (
    <>
      <ContextLastKnownAge session={session} />
      {session.contextState !== 'available' && (
        <span className="rounded-[4px] border border-hairline-bar px-1.5 py-0.5 text-[9px] text-text-dim">
          {
            {
              stale: 'Stale',
              pending: 'Pending',
              unavailable: 'Unavailable',
              unsupported: 'Unsupported',
              unknown: 'Unknown',
            }[session.contextState]
          }
        </span>
      )}
      <AccuracyBadge accuracy={accuracy} />
    </>
  )
})

function Quantity({
  value,
  suffix = '',
  showAccuracy = true,
}: {
  value: ContextQuantity | undefined
  suffix?: string
  showAccuracy?: boolean
}) {
  return (
    <span className="min-w-0 text-right">
      <span className="font-mono tabular-nums text-text-strong">
        {value === undefined
          ? 'Unknown'
          : `${(suffix === '%' ? percentages : numbers).format(value.value)}${suffix}`}
      </span>
      {value && (
        <span
          className={showAccuracy ? 'text-[9px] text-text-dim' : 'sr-only'}
        >{` (${value.accuracy})`}</span>
      )}
    </span>
  )
}

function Row({
  label,
  value,
  suffix,
  showAccuracy = true,
}: {
  label: string
  value: ContextQuantity | undefined
  suffix?: string
  showAccuracy?: boolean
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-0.5">
      <dt className="text-text-dim">{label}</dt>
      <dd className="min-w-0">
        <Quantity value={value} suffix={suffix} showAccuracy={showAccuracy} />
      </dd>
    </div>
  )
}

const ContextSummary = observer(function ContextSummary({ session }: { session: SessionModel }) {
  const occupancy = session.contextOccupancy
  const percent = session.contextPercent
  const accuracy =
    occupancy?.percent?.accuracy ??
    occupancy?.usedTokens?.accuracy ??
    (session.contextProvenance === 'legacy-percent' ? 'reported' : undefined)
  const remaining = occupancy?.remainingTokens
  return (
    <>
      {session.contextState !== 'available' && (
        <p className="mb-2 text-text-dim">{stateLabel[session.contextState]}</p>
      )}
      {session.contextReason && (
        <p className="mb-3 text-text-dim">{session.contextReason.message}</p>
      )}
      <div className="flex items-center justify-between gap-3">
        <dl>
          <div>
            <dt className="sr-only">Usage</dt>
            <dd className="text-[36px] leading-none tracking-[-1.5px] tabular-nums text-text-strong">
              {percent === undefined ? (
                <>
                  <span aria-hidden="true">—</span>
                  <span className="sr-only">Unknown</span>
                </>
              ) : (
                <>
                  {percentages.format(percent)}
                  <span className="text-[20px]">%</span>
                  <span className="sr-only">{accuracy && ` (${accuracy})`}</span>
                </>
              )}
            </dd>
          </div>
        </dl>
        <dl className="min-w-0 text-right">
          <div>
            <dt className="sr-only">Used tokens</dt>
            <dd>
              <Quantity
                value={occupancy?.usedTokens}
                showAccuracy={occupancy?.usedTokens?.accuracy !== accuracy}
              />{' '}
              <span className="text-text-dim">used</span>
            </dd>
          </div>
          <div className="mt-1 text-[10px] text-text-dim">
            <dt className="sr-only">Available context</dt>
            <dd>
              of <Quantity value={session.contextCapacity} showAccuracy={false} /> tokens
            </dd>
          </div>
        </dl>
      </div>
      <div
        aria-hidden="true"
        className="mt-4 flex h-[5px] overflow-hidden rounded-full bg-foreground/10"
      >
        {session.contextCapacity !== undefined && session.contextRatio !== undefined && (
          <span
            className={cn(
              'h-full rounded-full bg-muted-foreground',
              percent !== undefined && percent >= 80 && 'bg-warning',
            )}
            style={{ width: `${session.contextRatio * 100}%` }}
          />
        )}
      </div>
      <dl className="mt-2 flex items-baseline justify-between gap-3 text-[10px] text-text-dim">
        <div>
          <dt className="sr-only">Remaining tokens</dt>
          <dd title={remaining ? `${quantityText(remaining)} tokens remaining` : undefined}>
            <span aria-hidden="true">
              {remaining === undefined
                ? 'Remaining unknown'
                : remaining.value >= 1000
                  ? `≈ ${compactNumbers.format(remaining.value).toLowerCase()} remaining`
                  : `${numbers.format(remaining.value)} remaining`}
            </span>
            <span className="sr-only">
              <Quantity value={remaining} /> tokens remaining
            </span>
          </dd>
        </div>
        <div className="min-w-0 text-right">
          <dt className="sr-only">Capacity basis</dt>
          <dd>
            {session.contextCapacityBasis
              ? capacityBasis[session.contextCapacityBasis]
              : 'Window unknown'}
          </dd>
        </div>
      </dl>
      {session.contextState === 'available' && percent !== undefined && percent > 100 && (
        <p className="mt-2 font-medium text-warning">Over capacity</p>
      )}
      {session.contextProvenance === 'legacy-percent' && (
        <p className="mt-2 text-[10px] text-text-dim">
          Percentage-only report. Token counts and capacity are unknown.
        </p>
      )}
    </>
  )
})

const ContextBasisNote = observer(function ContextBasisNote({
  session,
}: {
  session: SessionModel
}) {
  const occupancy = session.contextOccupancy
  if (!occupancy) return null
  return (
    <p className="mt-1.5 text-[9px] text-text-dim">
      {occupancy.basis === 'last-request'
        ? 'Based on last request'
        : occupancy.basis === 'native-estimate'
          ? 'Native estimate'
          : 'Current context'}
      {session.contextCapacity && ` · window ${session.contextCapacity.accuracy}`}
    </p>
  )
})

const ContextMeasurementDetails = observer(function ContextMeasurementDetails({
  session,
}: {
  session: SessionModel
}) {
  const context = session.context
  const known = context?.status === 'unsupported' ? undefined : context
  if (!known || (!known.model && !known.modelCapacity && !known.compaction && !('sample' in known)))
    return null
  return (
    <div className="mt-3 border-t border-hairline-soft pt-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-[9px] text-text-dim">
        {session.contextObservedModel && (
          <p className="min-w-0 break-words">
            <span className="sr-only">Measured model: </span>
            {[session.contextObservedModel.providerId, session.contextObservedModel.modelId]
              .filter(Boolean)
              .join(' / ')}
          </p>
        )}
        {(context?.status === 'available' || context?.status === 'stale') && (
          <p>
            <span className="sr-only">Measured </span>
            <time dateTime={context.sample.at}>
              {measuredTime.format(new Date(context.sample.at))} UTC
            </time>
          </p>
        )}
      </div>
      {known.modelCapacity && (
        <dl className="mt-2">
          <Row label="Model maximum" value={known.modelCapacity} />
        </dl>
      )}
      {known.compaction && (
        <details
          className="group mt-3 border-t border-hairline-soft pt-2.5"
          aria-label="Compaction policy"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded text-[11px] font-medium text-text-strong focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
            <span>Compaction policy</span>
            <ChevronDown className="size-3 -rotate-90 text-text-dim group-open:rotate-0" />
          </summary>
          <p className="mt-2 text-[10px] text-text-dim">
            Separate from occupied context · {known.compaction.source}
          </p>
          <dl className="mt-1">
            <div className="flex justify-between gap-3 py-0.5">
              <dt>Auto-compaction</dt>
              <dd>
                {known.compaction.enabled === undefined
                  ? 'Unknown'
                  : known.compaction.enabled
                    ? 'Enabled'
                    : 'Disabled'}
              </dd>
            </div>
            {known.compaction.thresholdTokens && (
              <Row label="Threshold tokens" value={known.compaction.thresholdTokens} />
            )}
            {known.compaction.thresholdPercent && (
              <Row label="Threshold usage" value={known.compaction.thresholdPercent} suffix="%" />
            )}
            {known.compaction.reserveTokens && (
              <Row label="Compaction reserve" value={known.compaction.reserveTokens} />
            )}
          </dl>
        </details>
      )}
    </div>
  )
})

const ContextBreakdown = observer(function ContextBreakdown({
  session,
}: {
  session: SessionModel
}) {
  const api = useRequestClient<Trpc>()
  const [detail] = useState(() => new ContextDetailView(session, api))
  useEffect(() => {
    detail.open()
    void detail.load()
    return () => detail.close()
  }, [detail])
  const answer = detail.answer
  return (
    <section className="mt-3" aria-label="Context breakdown" aria-busy={detail.loading}>
      {detail.loading && <p role="status">Loading breakdown…</p>}
      {detail.error && (
        <>
          <p role="status">{detail.error.message}</p>
          {session.contextDetailLevel === 'on-demand' && (
            <button
              type="button"
              className="mt-1 rounded px-1 underline focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => void detail.retry()}
            >
              Retry breakdown
            </button>
          )}
        </>
      )}
      {answer?.status === 'available' && (
        <>
          {answer.composition ? (
            <Composition composition={answer.composition} />
          ) : !answer.lastRequest ? (
            <p className="text-[10px] text-text-dim">
              No composition available for this measurement.
            </p>
          ) : null}
          {answer.lastRequest && (
            <RequestAccounting request={answer.lastRequest} session={session} />
          )}
        </>
      )}
      {!detail.loading &&
        !answer &&
        (session.contextDetailLevel === 'on-demand' ? (
          <>
            <p className="text-text-faint">No breakdown loaded for this measurement.</p>
            <button
              type="button"
              className="mt-1 rounded px-1 underline focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => void detail.load()}
            >
              Load current breakdown
            </button>
          </>
        ) : (
          <p className="text-text-faint">No breakdown available for this measurement.</p>
        ))}
    </section>
  )
})

const kindLabel: Record<ContextCompositionRow['kind'], string> = {
  used: 'Occupied content',
  reserve: 'Reserve',
  free: 'Free space',
  excluded: 'Excluded content',
  deferred: 'Deferred content',
}

function Composition({ composition }: { composition: ContextComposition }) {
  const accuracy = commonAccuracy([
    composition.usedTokens,
    ...composition.rows.map((row) => row.tokens),
  ])
  return (
    <section className="border-t border-hairline-soft pt-3" aria-label="Semantic composition">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-medium text-text-strong">Context composition</h3>
        <AccuracyBadge accuracy={accuracy} />
      </div>
      {composition.usedTokens && (
        <dl>
          <Row
            label="Composition occupied total"
            value={composition.usedTokens}
            showAccuracy={accuracy === undefined}
          />
        </dl>
      )}
      <p className="text-text-faint">
        {composition.coverage === 'complete'
          ? 'Complete attribution'
          : composition.coverage === 'partial'
            ? 'Partial attribution; some content is unattributed'
            : 'Attribution coverage unknown'}
        {composition.truncated && ' · List truncated'}
      </p>
      {(['used', 'reserve', 'free', 'excluded', 'deferred'] as const).map(
        (kind) =>
          composition.rows.some((row) => row.kind === kind) && (
            <div className="mt-2" key={kind}>
              <h4 className="text-text-dim">
                {kindLabel[kind]}
                {kind !== 'used' && ' · outside used total'}
              </h4>
              <CompositionRows composition={composition} kind={kind} accuracy={accuracy} />
            </div>
          ),
      )}
    </section>
  )
}

function CompositionRows({
  composition,
  kind,
  parentId,
  accuracy,
}: {
  composition: ContextComposition
  kind: ContextCompositionRow['kind']
  parentId?: string
  accuracy?: ContextQuantity['accuracy']
}) {
  return (
    <ul className={parentId ? 'ml-2 border-l border-hairline-soft pl-2' : undefined}>
      {composition.rows
        .filter((row) => row.kind === kind && row.parentId === parentId)
        .map((row) => (
          <li key={row.id}>
            <div className="flex items-baseline justify-between gap-3 py-0.5">
              <span className="min-w-0">
                {row.label}
                {row.attribution === 'unattributed' && ' · unattributed'}
              </span>
              <Quantity value={row.tokens} showAccuracy={accuracy === undefined} />
            </div>
            {row.childrenCoverage && (
              <>
                <p className="text-[10px] text-text-faint">
                  Within this category · {row.childrenCoverage} attribution
                </p>
                <CompositionRows
                  composition={composition}
                  kind={kind}
                  parentId={row.id}
                  accuracy={accuracy}
                />
              </>
            )}
          </li>
        ))}
    </ul>
  )
}

const RequestAccounting = observer(function RequestAccounting({
  request,
  session,
}: {
  request: ContextLastRequest
  session: SessionModel
}) {
  const accuracy = commonAccuracy([
    request.input,
    request.output,
    request.cacheRead,
    request.cacheWrite,
    request.reasoning,
  ])
  const observed = session.contextObservedModel
  const separateModel =
    request.model &&
    (request.model.modelId !== observed?.modelId ||
      request.model.providerId !== observed?.providerId)
  return (
    <details
      open
      className="group mt-3 border-t border-hairline-soft pt-3"
      aria-label="Last-request accounting"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded font-medium text-text-strong focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <span>Last request</span>
        <span className="flex items-center gap-2">
          <AccuracyBadge accuracy={accuracy} />
          <ChevronDown className="size-3 -rotate-90 text-text-dim group-open:rotate-0" />
        </span>
      </summary>
      <div className="mt-3 grid grid-cols-[1.35fr_1fr] gap-4">
        <dl className="min-w-0">
          <div>
            <dt className="text-[10px] text-text-dim">
              Input<span className="sr-only"> (inclusive)</span>
            </dt>
            <dd className="mt-1 text-[14px]">
              <Quantity value={request.input} showAccuracy={accuracy === undefined} />
            </dd>
          </div>
          {request.cacheRead && (
            <div className="mt-2 flex items-baseline justify-between gap-2 text-[9px]">
              <dt className="text-text-dim">
                Cache read<span className="sr-only"> (input subset)</span>
              </dt>
              <dd>
                <Quantity value={request.cacheRead} showAccuracy={accuracy === undefined} />
              </dd>
            </div>
          )}
          {request.cacheWrite && (
            <div className="mt-2 flex items-baseline justify-between gap-2 text-[9px]">
              <dt className="text-text-dim">
                Cache write<span className="sr-only"> (input subset)</span>
              </dt>
              <dd>
                <Quantity value={request.cacheWrite} showAccuracy={accuracy === undefined} />
              </dd>
            </div>
          )}
        </dl>
        <dl className="min-w-0 border-l border-hairline-soft pl-4">
          <div>
            <dt className="text-[10px] text-text-dim">
              Output<span className="sr-only"> (inclusive)</span>
            </dt>
            <dd className="mt-1 text-[14px]">
              <Quantity value={request.output} showAccuracy={accuracy === undefined} />
            </dd>
          </div>
          {request.reasoning && (
            <div className="mt-2 flex items-baseline justify-between gap-2 text-[9px]">
              <dt className="text-text-dim">
                Reasoning<span className="sr-only"> (output subset)</span>
              </dt>
              <dd>
                <Quantity value={request.reasoning} showAccuracy={accuracy === undefined} />
              </dd>
            </div>
          )}
        </dl>
      </div>
      <p className="mt-3 text-[9px] text-text-dim">
        Cache is included in input; reasoning in output.
      </p>
      {separateModel && request.model && (
        <p className="mt-1 text-[9px] text-text-dim">
          Request model:{' '}
          {[request.model.providerId, request.model.modelId].filter(Boolean).join(' / ')}
        </p>
      )}
    </details>
  )
})
