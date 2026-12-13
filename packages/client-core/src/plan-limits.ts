/** The same refusal travels in an HTTP body and in tRPC's data.planLimit. */
export interface PlanLimitReached {
  readonly code: 'plan_limit_reached'
  readonly limit: 'members' | 'machines' | 'storedBytes'
  readonly allowed: number
  readonly current: number
  readonly upgradeUrl?: string
}

export interface WorkspacePlanLimits {
  readonly limits: {
    readonly members?: number
    readonly machines?: number
    readonly storedBytes?: number
    readonly upgradeUrl?: string
  }
  readonly current: {
    readonly members: number
    readonly machines: number
    readonly storedBytes: number
  }
  readonly canUpgrade: boolean
}

export interface PlanLimitCopy {
  readonly message: string
  readonly upgradeUrl?: string
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined

/** Read structured refusals only. Other 403s, including suspension, keep their own copy. */
export function readPlanLimit(value: unknown): PlanLimitReached | undefined {
  const row = object(value)
  if (!row) return undefined
  const data = object(row.data)
  const body = object(row.planLimit) ?? object(data?.planLimit) ?? row
  if (
    body.code !== 'plan_limit_reached' ||
    !['members', 'machines', 'storedBytes'].includes(String(body.limit)) ||
    typeof body.allowed !== 'number' ||
    !Number.isFinite(body.allowed) ||
    body.allowed < 0 ||
    typeof body.current !== 'number' ||
    !Number.isFinite(body.current) ||
    body.current < 0
  )
    return undefined
  return {
    code: 'plan_limit_reached',
    limit: body.limit as PlanLimitReached['limit'],
    allowed: body.allowed,
    current: body.current,
    ...(typeof body.upgradeUrl === 'string' ? { upgradeUrl: body.upgradeUrl } : {}),
  }
}

/** Plan catalogs and usage readings count bytes; the client apps show decimal GB. */
export function storageGB(bytes: number): string {
  return new Intl.NumberFormat('en', { maximumFractionDigits: 9 }).format(bytes / 1_000_000_000)
}

export function planUpgradeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch {
    return undefined
  }
}

/** One formatter for web, desktop, phone and the command line. The link is rendered separately. */
export function formatPlanLimit(value: unknown, admin: boolean): PlanLimitCopy | undefined {
  const refusal = readPlanLimit(value)
  if (!refusal) return undefined
  const storage = refusal.limit === 'storedBytes'
  const allowed = storage ? storageGB(refusal.allowed) : String(refusal.allowed)
  const current = storage ? storageGB(refusal.current) : String(refusal.current)
  const noun = storage ? 'GB of storage' : refusal.limit
  const message = `This workspace's plan allows ${allowed} ${noun}. It has ${current}.`
  const upgradeUrl = admin ? planUpgradeUrl(refusal.upgradeUrl) : undefined
  return {
    message: admin ? message : `${message} Ask a workspace admin to upgrade.`,
    ...(upgradeUrl ? { upgradeUrl } : {}),
  }
}

/** Preserve an HTTP refusal until a client app knows the viewer's role. */
export class PlanLimitError extends Error {
  constructor(readonly planLimit: PlanLimitReached) {
    super(formatPlanLimit(planLimit, false)?.message ?? 'This workspace has reached a plan limit.')
    this.name = 'PlanLimitError'
  }
}
