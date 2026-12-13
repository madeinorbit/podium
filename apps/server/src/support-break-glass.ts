/**
 * BREAK-GLASS SUPPORT ACCESS OVER THE DATA HOST (POD-8549; the route is in operator-routes.ts).
 *
 * The operator route belongs to no workspace, so it holds the workspace's data composition for
 * the one grant: the identity opens the grant (at most four hours, with the reason, granted by
 * `operator:<id>`), the workspace's audit trail records it, and the data event
 * `support.break-glass` tells the platform to mail the admins. Only an account the plugins'
 * staff list names may hold a grant; without a staff list nobody may.
 */
import { MembershipRefused } from '@podium/identity'
import type { WorkspaceId } from '@podium/model'
import {
  type BreakGlassAnswer,
  type OperatorSupportGrants,
  supportBreakGlassEnabled,
} from './operator-routes'
import { supportAccessRow } from './store/settings-audit'
import type { SupportStaffOf } from './support-access'
import type { DataComposition } from './workspace-composition'
import type { WorkspaceHold } from './workspace-host'

/**
 * The operator's break-glass grants, or none: without `PODIUM_SUPPORT_BREAK_GLASS=1` the route is
 * not registered, so its path answers 404 like any unknown one.
 */
export function operatorSupportGrants(
  env: Readonly<Record<string, string | undefined>>,
  host: { acquire(id: WorkspaceId, why: 'request'): Promise<WorkspaceHold<DataComposition>> },
  supportStaff: SupportStaffOf | undefined,
): OperatorSupportGrants | undefined {
  return supportBreakGlassEnabled(env) ? breakGlassGrants(host, supportStaff) : undefined
}

export function breakGlassGrants(
  host: { acquire(id: WorkspaceId, why: 'request'): Promise<WorkspaceHold<DataComposition>> },
  supportStaff: SupportStaffOf | undefined,
): OperatorSupportGrants {
  return {
    async open(id, request): Promise<BreakGlassAnswer> {
      const staff = supportStaff ? await supportStaff() : []
      if (!staff.some((account) => account.accountId === request.staffAccountId)) {
        return { refused: 'support_staff_unknown' }
      }
      const held = await host.acquire(id, 'request')
      try {
        const data = held.workspace
        let grant: Awaited<ReturnType<typeof data.identity.workspace.memberships.grantSupport>>
        try {
          grant = await data.identity.workspace.memberships.grantSupport({
            actor: { system: 'operator' },
            operatorId: request.operatorId,
            accountId: request.staffAccountId,
            hours: request.hours,
            kind: 'break-glass',
            reason: request.reason,
          })
        } catch (error) {
          if (error instanceof MembershipRefused && error.code === 'support-active') {
            return { refused: 'support_active' }
          }
          if (error instanceof MembershipRefused && error.code === 'already-a-member') {
            return { refused: 'already_a_member' }
          }
          throw error
        }
        const expiresAt = grant.expiresAt.toISOString()
        await data.store.settingsAudit.append(
          supportAccessRow({
            action: 'opened',
            grantId: grant.memberId,
            by: grant.grantedBy,
            expiresAt,
            reason: request.reason,
            now: new Date().toISOString(),
          }),
        )
        data.events.emit('support.break-glass', {
          grantId: grant.memberId,
          staffAccountId: request.staffAccountId,
          operatorId: request.operatorId,
          reason: request.reason,
          expiresAt,
        })
        return {
          grant: {
            id: grant.memberId,
            staffAccountId: request.staffAccountId,
            expiresAt,
            grantedBy: grant.grantedBy,
          },
        }
      } finally {
        held.release()
      }
    },
  }
}
