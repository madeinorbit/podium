/**
 * PERSON MEMORY: THE NUMBERS AND THE FADING MATH (POD-7745, design §6, decision D4).
 *
 * Every number person memory runs on is named here, once, so a review after a
 * month of use changes one file. The server (`apps/server/src/modules/person-memory`)
 * and the client's `memoryFact` model read the same values and the same math.
 *
 *   retention  R(t) = 2^(−(t − reinforced_at) / H)        H: half-life
 *   fades_at        = reinforced_at + 3 × H                (where R drops to 1/8)
 *   on a duplicate write:  H ← min(730 d, H × (1 + 2 × (1 − R))),  reinforced_at ← now
 *
 * Profile facts have no half-life and never fade. Times are epoch milliseconds.
 */

export const MEMORY_TIERS = ['profile', 'log', 'note'] as const
export type MemoryTier = (typeof MEMORY_TIERS)[number]
export const isMemoryTier = (value: string): value is MemoryTier =>
  (MEMORY_TIERS as readonly string[]).includes(value)

/** `agent`: one lasting bot's own memory. `user`: the person's shared memory (design §5.2). */
export const MEMORY_SCOPES = ['agent', 'user'] as const
export type MemoryScope = (typeof MEMORY_SCOPES)[number]
export const isMemoryScope = (value: string): value is MemoryScope =>
  (MEMORY_SCOPES as readonly string[]).includes(value)

export const DAY_MS = 86_400_000

/** The named settings of design D4. */
export const MEMORY_SETTINGS = {
  /** A tier's half-life when a fact is first written, in days; `null` never fades. */
  halfLifeDays: { profile: null, log: 60, note: 7 } as const satisfies Record<
    MemoryTier,
    number | null
  >,
  /** A fact fades after this many half-lives without reinforcement (R = 1/8). */
  fadesAfterHalfLives: 3,
  /** How much a duplicate write grows the half-life, scaled by how far it had faded. */
  growthFactor: 2,
  /** The longest half-life reinforcement reaches, in days. */
  halfLifeCapDays: 730,
  /** The memory section's size in tokens: the default and the range the person may set. */
  budgetTokens: { default: 800, min: 300, max: 1_500 },
  /** About four characters a token, as the budget counts them. */
  charactersPerToken: 4,
  /** A fact is one sentence of at most about this many characters. */
  factMaxCharacters: 300,
  /** About this many writes per session per day. */
  writesPerSessionPerDay: 30,
  /** Recall: Grok's defaults (RecallMemory §4.10). */
  recallLimit: { default: 20, max: 50 },
  /** The most rows one scope's memory-section read returns. */
  sectionRows: 200,
  /** A faded log entry is deleted this many days after it faded (D5; the daily job does it). */
  fadedLogKeptDays: 365,
} as const

/** A tier's starting half-life in milliseconds, `null` for a tier that never fades. */
export function initialHalfLifeMs(tier: MemoryTier): number | null {
  const days = MEMORY_SETTINGS.halfLifeDays[tier]
  return days === null ? null : days * DAY_MS
}

/** When a fact reinforced at `reinforcedAtMs` with half-life `halfLifeMs` fades. */
export function fadesAtMs(reinforcedAtMs: number, halfLifeMs: number | null): number | null {
  return halfLifeMs === null
    ? null
    : reinforcedAtMs + MEMORY_SETTINGS.fadesAfterHalfLives * halfLifeMs
}

/** Retention at `nowMs`: 1 just after a write, 1/2 one half-life later; always 1 without one. */
export function retentionAt(
  nowMs: number,
  reinforcedAtMs: number,
  halfLifeMs: number | null,
): number {
  if (halfLifeMs === null) return 1
  return 2 ** -(Math.max(0, nowMs - reinforcedAtMs) / halfLifeMs)
}

/** Retention from the age in half-lives the section read computes in SQL. */
export const retentionOfAge = (halfLives: number | null): number =>
  halfLives === null ? 1 : 2 ** -Math.max(0, halfLives)

/**
 * The half-life after a duplicate write at retention `retention` (design §6.3), in whole
 * milliseconds: it is stored in an integer column.
 */
export function reinforcedHalfLifeMs(halfLifeMs: number, retention: number): number {
  const grown = halfLifeMs * (1 + MEMORY_SETTINGS.growthFactor * (1 - retention))
  return Math.min(MEMORY_SETTINGS.halfLifeCapDays * DAY_MS, Math.round(grown))
}

/** The person's budget, held to the range the screen allows. */
export function memoryBudgetTokens(chosen?: number | null): number {
  const { default: fallback, min, max } = MEMORY_SETTINGS.budgetTokens
  if (chosen === undefined || chosen === null || !Number.isFinite(chosen)) return fallback
  return Math.min(max, Math.max(min, Math.round(chosen)))
}

/** The tokens a text costs against the budget: about four characters a token. */
export const memoryTokensOf = (text: string): number =>
  Math.ceil(text.length / MEMORY_SETTINGS.charactersPerToken)
