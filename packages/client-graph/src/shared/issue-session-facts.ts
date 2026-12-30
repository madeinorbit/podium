import { SideMap } from '@podium/sync/side-state'
import { observable, runInAction } from 'mobx'

/** Raw ownership summaries include archived sessions, independently
 * of residency and resume collapse. Each answer has its own observable key. */
export interface IssueSessionFacts {
  replicaTurnFinishedAt?: string
  tipActivityAt?: string
}
export type IssueSessionFact = keyof IssueSessionFacts
export type IssueSessionFactReader = <K extends IssueSessionFact>(
  id: string,
  field: K,
) => IssueSessionFacts[K]
type Contribution = IssueSessionFacts & { owner: string }
type Totals = { replicaTurnFinishedAt?: string; tipActivityAt?: string }
const EMPTY: IssueSessionFacts = {}

export class IssueSessionFactsIndex {
  private readonly sessions = new SideMap<string, Contribution>('issueSessionFacts.sessions')
  private readonly owners = new SideMap<string, Map<string, Contribution>>(
    'issueSessionFacts.owners',
  )
  private readonly totals = new SideMap<string, Totals>('issueSessionFacts.totals')
  private readonly values = {
    replicaTurnFinishedAt: observable.map<string, string | undefined>(undefined, { deep: false }),
    tipActivityAt: observable.map<string, string | undefined>(undefined, { deep: false }),
  }
  readonly stats = { contributions: 0, rescanned: 0 }

  read: IssueSessionFactReader = (id, field) =>
    (this.values[field].get(id) ?? EMPTY[field]) as IssueSessionFacts[typeof field]

  /** Addressed startup uses this existing ownership index, archived seats included. */
  sessionIds(issueId: string): readonly string[] {
    return [...(this.owners.get(issueId)?.keys() ?? [])]
  }

  install(id: string, row: Readonly<Record<string, unknown>> | undefined): void {
    runInAction(() => {
      this.stats.contributions++
      const before = this.sessions.get(id)
      // Running members are resident. Their feed can predate the creation clock.
      const running = row?.status === 'live' || row?.status === 'starting'
      const after: Contribution | undefined =
        row && typeof row.issueId === 'string'
          ? {
              owner: row.issueId,
              replicaTurnFinishedAt:
                !running && row.agentKind !== 'shell' && typeof row.turnFinishedAt === 'string'
                  ? row.turnFinishedAt
                  : undefined,
              tipActivityAt:
                !running && row.archived !== true && typeof row.activityAt === 'string'
                  ? row.activityAt
                  : undefined,
            }
          : undefined
      if (
        before?.owner === after?.owner &&
        before?.replicaTurnFinishedAt === after?.replicaTurnFinishedAt &&
        before?.tipActivityAt === after?.tipActivityAt
      )
        return
      if (before && before.owner !== after?.owner) this.owners.get(before.owner)?.delete(id)
      if (after) {
        this.sessions.set(id, after)
        let members = this.owners.get(after.owner)
        if (!members) {
          members = new Map()
          this.owners.set(after.owner, members)
        }
        members.set(id, after)
      } else this.sessions.delete(id)
      if (before && before.owner !== after?.owner) this.update(before.owner, before, undefined)
      if (after) this.update(after.owner, before?.owner === after.owner ? before : undefined, after)
    })
  }

  private update(
    owner: string,
    before: Contribution | undefined,
    after: Contribution | undefined,
  ): void {
    let total = this.totals.get(owner)
    if (!total) {
      total = {}
      this.totals.set(owner, total)
    }
    const replicaReduced =
      before?.replicaTurnFinishedAt !== undefined &&
      before.replicaTurnFinishedAt === total.replicaTurnFinishedAt &&
      (after?.replicaTurnFinishedAt === undefined ||
        after.replicaTurnFinishedAt < before.replicaTurnFinishedAt)
    const tipReduced =
      before?.tipActivityAt !== undefined &&
      before.tipActivityAt === total.tipActivityAt &&
      (after?.tipActivityAt === undefined || after.tipActivityAt < before.tipActivityAt)
    if (replicaReduced) total.replicaTurnFinishedAt = undefined
    if (tipReduced) total.tipActivityAt = undefined
    if (replicaReduced || tipReduced) {
      for (const member of this.owners.get(owner)?.values() ?? []) {
        this.stats.rescanned++
        if (
          replicaReduced &&
          member.replicaTurnFinishedAt &&
          (!total.replicaTurnFinishedAt ||
            member.replicaTurnFinishedAt > total.replicaTurnFinishedAt)
        )
          total.replicaTurnFinishedAt = member.replicaTurnFinishedAt
        if (
          tipReduced &&
          member.tipActivityAt &&
          (!total.tipActivityAt || member.tipActivityAt > total.tipActivityAt)
        )
          total.tipActivityAt = member.tipActivityAt
      }
    }
    if (
      after?.replicaTurnFinishedAt &&
      (!total.replicaTurnFinishedAt || after.replicaTurnFinishedAt > total.replicaTurnFinishedAt)
    )
      total.replicaTurnFinishedAt = after.replicaTurnFinishedAt
    if (after?.tipActivityAt && (!total.tipActivityAt || after.tipActivityAt > total.tipActivityAt))
      total.tipActivityAt = after.tipActivityAt
    this.values.replicaTurnFinishedAt.set(owner, total.replicaTurnFinishedAt)
    this.values.tipActivityAt.set(owner, total.tipActivityAt)
    if (this.owners.get(owner)?.size === 0) {
      this.owners.delete(owner)
      this.totals.delete(owner)
      for (const values of Object.values(this.values)) values.delete(owner)
    }
  }

  clear(): void {
    runInAction(() => {
      this.sessions.clear()
      this.owners.clear()
      this.totals.clear()
      for (const values of Object.values(this.values)) values.clear()
    })
  }
}
