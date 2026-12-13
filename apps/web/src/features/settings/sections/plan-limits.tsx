import {
  planUpgradeUrl,
  storageGB,
  type WorkspacePlanLimits,
} from '@podium/client-core/plan-limits'
import { useEffect, useState } from 'react'
import { PlanUpgradeLink } from '@/components/PlanUpgradeLink'
import { useSettingsTrpc } from '../stable-access'
import { Row, Section } from './shared'

export function PlanLimitsRow({ plan }: { plan: WorkspacePlanLimits }) {
  return (
    <Section>
      <Row
        label="Plan and limits"
        description="Usage in this workspace, including pending invitations."
      >
        <div className="space-y-2 text-sm" data-testid="plan-and-limits">
          {plan.limits.members !== undefined && (
            <p>
              Members{' '}
              <strong>
                {plan.current.members} of {plan.limits.members}
              </strong>
            </p>
          )}
          {plan.limits.machines !== undefined && (
            <p>
              Machines{' '}
              <strong>
                {plan.current.machines} of {plan.limits.machines}
              </strong>
            </p>
          )}
          {plan.limits.storedBytes !== undefined && (
            <p>
              Storage{' '}
              <strong>
                {storageGB(plan.current.storedBytes)} of {storageGB(plan.limits.storedBytes)} GB
              </strong>
            </p>
          )}
          {plan.canUpgrade && <PlanUpgradeLink url={planUpgradeUrl(plan.limits.upgradeUrl)} />}
        </div>
      </Row>
    </Section>
  )
}

/** Stored on open: this bounded usage report is taken again on the next settings opening. */
export function PlanAndLimits() {
  const trpc = useSettingsTrpc()
  const [plan, setPlan] = useState<WorkspacePlanLimits | null>(null)
  useEffect(() => {
    let current = true
    setPlan(null)
    void (async () => {
      try {
        const answer = await trpc.workspace.limits.query()
        if (current) setPlan(answer)
      } catch {
        /* An unavailable report supplies no limits to display. */
      }
    })()
    return () => {
      current = false
    }
  }, [trpc])
  return plan ? <PlanLimitsRow plan={plan} /> : null
}
