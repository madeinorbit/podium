/**
 * PLAN QUOTA — grouping, pace, and the "can I still work?" verdicts.
 *
 * SHARED, NOT WEB-LOCAL (POD-662), for the reason `usage.ts` beside it moved:
 * the phone needs the same answers, and a package may not import an app. These
 * are the rules nobody re-derives by eye — which window is tightest, whether
 * usage is outrunning the clock, and the gating-vs-model-scoped distinction
 * (POD-271) that keeps a spent model from reporting a stop that is not
 * happening. The web's Tailwind class map stayed behind with its only caller.
 *
 * Platform-neutral: no DOM, no storage, no styling vocabulary.
 */

import { markOf } from '@podium/harness/browser'
import type { AgentKind, AgentQuotaWire, MachineQuotaWire, QuotaWindowWire } from '@podium/model'
import type { HarnessDescriptorWire } from '@podium/protocol'
import { harnessDescriptorFor } from './harness-labels'

/** "resets in 40m" / "resets in 2h 14m" / "resets in 1d 4h". */
export function formatReset(resetsAt: string, nowMs: number): string {
  const t = Date.parse(resetsAt)
  if (Number.isNaN(t)) return ''
  const ms = t - nowMs
  if (ms <= 0) return 'resetting…'
  const mins = Math.round(ms / 60_000)
  const d = Math.floor(mins / 1440)
  const h = Math.floor((mins % 1440) / 60)
  const m = mins % 60
  if (d > 0) return `resets in ${d}d ${h}h`
  if (h > 0) return `resets in ${h}h ${m}m`
  return `resets in ${m}m`
}

export type QuotaTone = 'ok' | 'warn' | 'crit'
export function percentTone(p: number): QuotaTone {
  if (p > 90) return 'crit'
  if (p >= 75) return 'warn'
  return 'ok'
}

/** "5-hour" → "5h", "Weekly" → "wk" — the compact mono window label. */
export function windowShortLabel(label: string): string {
  return label.replace(/-hour/i, 'h').replace(/weekly/i, 'wk')
}

/**
 * Picker label for a harness, read off its one home in the harness package
 * (POD-4737): the adapter's descriptor row, resolved served-over-bundled (so
 * a newer daemon's names win over this build's copy). A harness no row names
 * renders as its own kind — never another harness's label. 'shell' is not a
 * harness (no descriptor); it keeps its neutral name, which the
 * vendor-boundary lint does not count.
 *
 * `served` is what the caller holds — raw served frames or an
 * already-resolved list (see `./harness-labels.ts`); absent renders the
 * bundled fallback.
 *
 * Widened past `AgentKind` on purpose (the same shape as `WireHarnessKind` in
 * the web's agent-tone): callers hold open wire ids — a newer peer may name a
 * harness this build has never heard of — and the honest answer for one of
 * those is itself, not another harness's label.
 */
export function agentLabel(
  agent: AgentKind | (string & {}),
  served?: readonly HarnessDescriptorWire[],
): string {
  if (agent === 'shell') return 'Shell'
  return harnessDescriptorFor(agent, served)?.label ?? agent
}

/**
 * Two-character mark for scoped meters in the constrained top bar (POD-4737):
 * the adapter's descriptor mark, resolved served-over-bundled. 'shell' keeps
 * its neutral mark (not a harness); unheard-of kinds get the generic
 * initialism through the one markOf rule. `served` is what the caller holds
 * (see `./harness-labels.ts`).
 */
export function agentShortLabel(
  agent: AgentKind,
  served?: readonly HarnessDescriptorWire[],
): string {
  if (agent === 'shell') return 'SH'
  return markOf(agent, harnessDescriptorFor(agent, served)?.mark)
}

export function statusNote(a: Pick<AgentQuotaWire, 'status' | 'error'>): string {
  switch (a.status) {
    case 'unauthenticated':
      return 'Not signed in'
    case 'expired':
      return a.error ?? 'Token expired'
    case 'error':
      return a.error ?? 'Unavailable'
    default:
      return ''
  }
}

/**
 * One rate-limit bucket: an (agent, account) pair. Quota windows belong to an
 * account, not a machine — two machines signed into the same account share the
 * same limit — so the overlay groups by account and lists the machine(s) each is
 * used on, instead of repeating identical limits per machine.
 */
export interface AccountQuotaGroup {
  key: string
  agent: AgentKind
  account?: { email?: string; plan?: string }
  machineNames: string[]
  status: AgentQuotaWire['status']
  windows: QuotaWindowWire[]
  error?: string
  fetchedAt: string
  reportedAt?: string
  pool?: string
  credits?: AgentQuotaWire['credits']
}

export function quotaGroupLabel(
  group: AccountQuotaGroup,
  served?: readonly HarnessDescriptorWire[],
): string {
  const label = agentLabel(group.agent, served)
  return group.pool ? `${label} · ${group.pool}` : label
}

export function quotaWindowShortLabel(window: QuotaWindowWire): string {
  const prefix = window.pool ? `${window.pool} · ` : ''
  return windowShortLabel(
    prefix && window.label.startsWith(prefix) ? window.label.slice(prefix.length) : window.label,
  )
}

export function quotaCreditLabel(credits: NonNullable<AgentQuotaWire['credits']>): string {
  return `${new Intl.NumberFormat('en', { maximumFractionDigits: 2 }).format(credits.remaining)} AI credits remaining`
}

/**
 * Fold the per-machine quota into per-account buckets:
 *  - drop agents a machine isn't signed into (`unauthenticated`) — no card;
 *  - dedupe (agent, account-email) across machines into one card that lists every
 *    machine using it (falling back to per-machine when no email is available, so
 *    we never merge two machines we can't prove share an account);
 *  - prefer a healthy read: if one machine can read the account and another can't,
 *    the card shows the readable windows.
 */
export function groupQuotaByAccount(machines: readonly MachineQuotaWire[]): AccountQuotaGroup[] {
  const groups = new Map<string, AccountQuotaGroup>()
  for (const machine of machines) {
    for (const agent of machine.agents) {
      if (agent.status === 'unauthenticated') continue
      const email = agent.account?.email
      const key = email
        ? `${agent.agent}::${email}`
        : `${agent.agent}::machine:${machine.machineId}${agent.homeId ? `::home:${agent.homeId}` : ''}`
      const existing = groups.get(key)
      if (!existing) {
        groups.set(key, {
          key,
          agent: agent.agent,
          ...(agent.account ? { account: agent.account } : {}),
          machineNames: [machine.machineName],
          status: agent.status,
          windows: agent.windows,
          ...(agent.error ? { error: agent.error } : {}),
          fetchedAt: agent.fetchedAt,
          reportedAt: machine.reportedAt,
          ...(agent.credits ? { credits: agent.credits } : {}),
        })
        continue
      }
      if (!existing.machineNames.includes(machine.machineName)) {
        existing.machineNames.push(machine.machineName)
      }
      if (
        agent.status === 'ok' &&
        (existing.status !== 'ok' || Date.parse(agent.fetchedAt) > Date.parse(existing.fetchedAt))
      ) {
        existing.status = 'ok'
        existing.windows = agent.windows
        existing.fetchedAt = agent.fetchedAt
        existing.reportedAt = machine.reportedAt
        existing.error = undefined
        existing.credits = agent.credits
        if (agent.account) existing.account = agent.account
      }
    }
  }
  // Merge account identity and freshness before splitting its independent
  // model pools: an unreadable machine must not add a false unavailable row
  // beside the same account's healthy readings from another machine.
  return [...groups.values()].flatMap((group) => {
    const pools = new Map<string, QuotaWindowWire[]>()
    const common: QuotaWindowWire[] = []
    for (const window of group.windows) {
      if (!window.pool) {
        common.push(window)
        continue
      }
      const windows = pools.get(window.pool) ?? []
      windows.push(window)
      pools.set(window.pool, windows)
    }
    if (!pools.size) return [group]
    return [...pools].map(([pool, windows], index) => ({
      ...group,
      key: `${group.key}::pool:${pool}`,
      pool,
      windows: [...common, ...windows],
      // Credits belong to the account, not to each alternative pool.
      credits: index === 0 ? group.credits : undefined,
    }))
  })
}

/**
 * The model a window is scoped to, when the provider scopes it to one.
 *
 * Daemons that predate `scopeModel` still encode the scope in the window key
 * (`weekly-scoped:model:fable`) and put the model's display name in the label,
 * so a mixed-version fleet gets the same partition rather than the old
 * worst-case collapse.
 */
const KEY_MODEL_SCOPE = /(?:^|:)model:[^:]+/
export function windowScopeModel(w: QuotaWindowWire): string | undefined {
  if (w.scopeModel) return w.scopeModel
  return KEY_MODEL_SCOPE.test(w.key) ? w.label || undefined : undefined
}

/**
 * Split a pool's windows into the two kinds a provider reports:
 *  - `gating` — unscoped limits that stop all work when spent (Claude's session
 *    and weekly_all). These alone decide whether the harness can run;
 *  - `models` — limits scoped to one model. Spending one drops that model, not
 *    the harness, which falls back onto the gating pool — so it must never
 *    speak for the account (POD-271).
 *
 * A pool that reports only scoped windows has nothing to fall back to, so its
 * windows are treated as gating: every pool always has at least one gating
 * window when it has any window at all.
 */
export interface QuotaWindowSplit {
  gating: QuotaWindowWire[]
  models: QuotaWindowWire[]
}

export function splitQuotaWindows(windows: QuotaWindowWire[]): QuotaWindowSplit {
  const gating: QuotaWindowWire[] = []
  const models: QuotaWindowWire[] = []
  for (const w of windows) (windowScopeModel(w) ? models : gating).push(w)
  if (gating.length === 0) return { gating: models, models: [] }
  return { gating, models }
}

/** The scoped models a pool has already spent, in the order the provider reports them. */
export function spentModels(windows: QuotaWindowWire[]): string[] {
  const spent: string[] = []
  for (const w of splitQuotaWindows(windows).models) {
    const model = windowScopeModel(w)
    if (model && w.usedPercent > 90 && !spent.includes(model)) spent.push(model)
  }
  return spent
}

/**
 * The line under a pool's model buckets, naming what a spent model costs.
 * The distinction is the whole point of separating them: a spent model changes
 * which model you get, never whether the harness runs. Nothing spent, nothing
 * to say — the buckets already read as scoped.
 */
export function modelLimitNote(
  agent: AgentKind,
  windows: QuotaWindowWire[],
  served?: readonly HarnessDescriptorWire[],
): string | null {
  const spent = spentModels(windows)
  if (spent.length === 0) return null
  const harness = agentLabel(agent, served)
  const names =
    spent.length === 1
      ? `${spent[0]} is`
      : `${spent.slice(0, -1).join(', ')} and ${spent[spent.length - 1]} are`
  return `${names} spent — ${harness} falls back to the models the shared pool covers.`
}

/** Share of the rolling window already elapsed (0–100), from reset time + duration. */
export function windowElapsedPercent(
  resetsAt: string,
  windowMinutes: number,
  nowMs: number,
): number | null {
  const resetMs = Date.parse(resetsAt)
  if (Number.isNaN(resetMs) || windowMinutes <= 0) return null
  const windowMs = windowMinutes * 60_000
  const remainingMs = resetMs - nowMs
  if (remainingMs <= 0) return 100
  const elapsedMs = windowMs - remainingMs
  if (elapsedMs <= 0) return 0
  return Math.min(100, Math.max(0, (elapsedMs / windowMs) * 100))
}

/** Whether usage pace matches time elapsed — will quota last until the window ends? */
export type QuotaPace = 'comfortable' | 'on-pace' | 'hot'

const PACE_TOLERANCE = 8

export function quotaPace(usedPercent: number, elapsedPercent: number | null): QuotaPace | null {
  if (elapsedPercent === null || elapsedPercent <= 0) return null
  const delta = usedPercent - elapsedPercent
  // A fresh window makes the used-vs-elapsed comparison meaningless (14% used at
  // 1% elapsed is not a trend) — don't cry "hot" until 10% of the window has
  // passed, unless usage is already substantial.
  if (delta > PACE_TOLERANCE) return elapsedPercent >= 10 || usedPercent >= 50 ? 'hot' : 'on-pace'
  if (delta < -PACE_TOLERANCE) return 'comfortable'
  return 'on-pace'
}

export function windowPace(w: QuotaWindowWire, nowMs: number): QuotaPace | null {
  const elapsed = windowElapsedPercent(w.resetsAt, w.windowMinutes, nowMs)
  return quotaPace(w.usedPercent, elapsed)
}

export function paceLabel(pace: QuotaPace): string {
  switch (pace) {
    case 'comfortable':
      return 'Do more'
    case 'on-pace':
      return 'On pace'
    case 'hot':
      return "Won't last"
  }
}

/** Pace of the gating window the header meter reports — one chip per harness. */
export function groupGatingPace(g: AccountQuotaGroup, nowMs: number): QuotaPace | null {
  const { gating } = splitQuotaWindows(g.windows)
  if (gating.length === 0) return null
  let worst = gating[0]!
  for (const w of gating) if (w.usedPercent > worst.usedPercent) worst = w
  return windowPace(worst, nowMs)
}

/** A one-shot bar surge fires only on a real jump, not a 60s poll tick. */
export const QUOTA_SURGE_DELTA = 15

export function quotaSurge(prev: number | undefined, next: number): boolean {
  if (prev === undefined) return false
  return Math.abs(next - prev) >= QUOTA_SURGE_DELTA
}

/**
 * The one-line answer to "will quota get me to the reset?" shown in the quota
 * popover header. Derived from the worst *gating* window across every ok
 * account — a spent model bucket cannot stop work, so it never sets the tone:
 *  - any gating window effectively spent (>90%) → crit "5h nearly spent";
 *  - any gating window burning faster than time (`hot`) → warn "5h window won't last";
 *  - gating fine but a scoped model spent → ok "Fable spent · rest lasts",
 *    carrying both dots so the loss is still visible;
 *  - otherwise → ok "lasts until reset".
 */
export interface QuotaVerdict {
  tone: QuotaTone
  label: string
  /** True when the pools (or the models within one) are not all in one health class. */
  mixed: boolean
  tones: QuotaTone[]
}

export function quotaVerdict(groups: AccountQuotaGroup[], nowMs: number): QuotaVerdict {
  let spent: QuotaWindowWire | null = null
  let hot: QuotaWindowWire | null = null
  const models: string[] = []
  for (const g of groups) {
    if (g.status !== 'ok') continue
    const { gating } = splitQuotaWindows(g.windows)
    for (const w of gating) {
      if (w.usedPercent > 90 && (!spent || w.usedPercent > spent.usedPercent)) spent = w
      if (windowPace(w, nowMs) === 'hot' && (!hot || w.usedPercent > hot.usedPercent)) hot = w
    }
    for (const model of spentModels(g.windows)) if (!models.includes(model)) models.push(model)
  }
  const solo = (tone: QuotaTone, label: string): QuotaVerdict => ({
    tone,
    label,
    mixed: false,
    tones: [tone],
  })
  // The gate is the headline whenever it has something to say — the spent model
  // still shows as its own row (and its own rail segment) in the breakdown.
  if (spent) return solo('crit', `${windowShortLabel(spent.label)} nearly spent`)
  if (hot) return solo('warn', `${windowShortLabel(hot.label)} window won't last`)
  if (models.length > 0) {
    const what = models.length === 1 ? `${models[0]} spent` : `${models.length} models spent`
    return { tone: 'ok', label: `${what} · rest lasts`, mixed: true, tones: ['crit', 'ok'] }
  }
  return solo('ok', 'lasts until reset')
}

/**
 * A multi-pool summary must not let one exhausted subscription speak for every
 * other usable one. Single-pool quota keeps the specific window verdict; two or
 * more pools report the count in each health class (for example,
 * "1 constrained · 1 healthy"). A pool that has only lost a scoped model counts
 * as healthy — it can still work — and names the loss in its own breakdown row.
 */
export function quotaPoolVerdict(groups: AccountQuotaGroup[], nowMs: number): QuotaVerdict {
  const usable = groups.filter((g) => g.status === 'ok' && g.windows.length > 0)
  const unavailable = groups.length - usable.length
  if (unavailable === 0 && usable.length <= 1) return quotaVerdict(usable, nowMs)

  const counts: Record<QuotaTone, number> = { ok: 0, warn: 0, crit: 0 }
  for (const group of usable) counts[quotaVerdict([group], nowMs).tone] += 1

  const entries: Array<[string, QuotaTone]> = []
  if (counts.crit > 0) entries.push([`${counts.crit} constrained`, 'crit'])
  if (counts.warn > 0) entries.push([`${counts.warn} watch`, 'warn'])
  if (unavailable > 0) entries.push([`${unavailable} unavailable`, 'warn'])
  if (counts.ok > 0) entries.push([`${counts.ok} healthy`, 'ok'])
  const parts = entries.map(([label]) => label)
  const tones = entries.map(([, tone]) => tone)
  const tone: QuotaTone = counts.crit > 0 ? 'crit' : counts.warn > 0 ? 'warn' : 'ok'
  return {
    tone: unavailable > 0 && tone === 'ok' ? 'warn' : tone,
    label: parts.join(' · '),
    mixed: new Set(tones).size > 1,
    tones,
  }
}

export function paceHint(pace: QuotaPace, usedPercent: number, elapsedPercent: number): string {
  const used = Math.round(usedPercent)
  const elapsed = Math.round(elapsedPercent)
  switch (pace) {
    case 'comfortable':
      return `${used}% used with ${elapsed}% of the window elapsed — pace is below time, so quota should last.`
    case 'on-pace':
      return `${used}% used, ${elapsed}% elapsed — usage tracks the window; should last until reset.`
    case 'hot':
      return `${used}% used with only ${elapsed}% elapsed — burning faster than time; may hit the limit early.`
  }
}

/** One gating window of one pool: the unit a person actually runs out of. */
export interface QuotaRowView {
  reportedAt?: string
  key: string
  agent: AgentKind
  /** "Claude Code · Weekly". */
  title: string
  /** Null for a pool we cannot read; the row then shows only its status line. */
  usedPercent: number | null
  /** The window is used up. */
  out: boolean
  /** 0–100 share of the window elapsed, for the pace tick. */
  elapsedPercent: number | null
  /** "On pace", "Used up", or the pool's status note. */
  paceText: string
  /** "Resets in 9h 4m". */
  resetText: string
  /** Set when the pool has already lost a model-scoped bucket. */
  modelNote: string | null
  /** "1,250 AI credits remaining", on the pool's first row only. */
  credits: string | null
}

/** Literal exhaustion, separate from the launch-headroom warning threshold. */
export function quotaExhausted(usedPercent: number): boolean {
  return usedPercent >= 100
}

function capitalise(text: string): string {
  return text ? `${text[0]?.toUpperCase()}${text.slice(1)}` : text
}

/**
 * Every readable pool's gating windows, tightest first, then a status row for
 * each pool we cannot read [POD-2379].
 *
 * Model-scoped windows are not rows: spending one drops that model, not the
 * harness (POD-271), so they become a note under the pool instead.
 */
export function gatingQuotaRows(
  groups: readonly AccountQuotaGroup[],
  nowMs: number,
  served?: readonly HarnessDescriptorWire[],
): QuotaRowView[] {
  const readable: QuotaRowView[] = []
  const unreadable: QuotaRowView[] = []
  for (const group of groups) {
    const name = quotaGroupLabel(group, served)
    const credits = group.credits ? quotaCreditLabel(group.credits) : null
    if (group.status !== 'ok') {
      unreadable.push({
        ...(group.reportedAt ? { reportedAt: group.reportedAt } : {}),
        key: `${group.key}:status`,
        agent: group.agent,
        title: name,
        usedPercent: null,
        out: false,
        elapsedPercent: null,
        paceText: statusNote(group),
        resetText: '',
        modelNote: null,
        credits,
      })
      continue
    }
    const modelNote = modelLimitNote(group.agent, group.windows, served)
    for (const [index, window] of splitQuotaWindows(group.windows).gating.entries()) {
      const used = Math.max(0, Math.min(100, window.usedPercent))
      const out = quotaExhausted(window.usedPercent)
      const pace = windowPace(window, nowMs)
      readable.push({
        ...(group.reportedAt ? { reportedAt: group.reportedAt } : {}),
        key: `${group.key}:${window.key}`,
        agent: group.agent,
        title: `${name} · ${window.pool ? quotaWindowShortLabel(window) : window.label}`,
        usedPercent: used,
        out,
        elapsedPercent: windowElapsedPercent(window.resetsAt, window.windowMinutes, nowMs),
        paceText: out ? 'Used up' : pace ? paceLabel(pace) : '',
        resetText: window.resetsAt ? capitalise(formatReset(window.resetsAt, nowMs)) : '',
        modelNote,
        credits: index === 0 ? credits : null,
      })
    }
  }
  readable.sort((a, b) => (b.usedPercent ?? 0) - (a.usedPercent ?? 0))
  return [...readable, ...unreadable]
}

/** The age of the server's saved reading, independent of when a client app opened. */
export function quotaReportedAge(reportedAt: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(reportedAt)) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`
  return `${Math.floor(minutes / 1440)}d ago`
}
