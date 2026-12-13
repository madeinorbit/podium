/** Generic record commands need real row keys and a nonempty spec patch, not empty samples. */
import {
  asIssueId,
  asUserId,
  INSTANCE_PREFERENCES_ROW_ID,
  issueUserStateRowId,
  layoutRowId,
  pinRowId,
  subscriptionRowId,
  tabOrderRowId,
  userPreferencesRowId,
  workflowBindingRowId,
} from '@podium/model'
import type { ApiAloneFixtures } from '../api-alone-inputs'

const PROFILE_ID = 'agp_81690000-0000-4000-8000-000000000004'

export function recordSurfaceInput(name: string, fixtures: ApiAloneFixtures): unknown {
  const user = asUserId(fixtures.userId)
  switch (name) {
    case 'records.agentProfile.create':
      return { id: PROFILE_ID, fields: { name: 'api-proof-profile' } }
    case 'records.agentProfile.edit':
      return { id: PROFILE_ID, patch: { description: 'Edited surface generic profile' } }
    case 'records.agentProfile.remove':
      return { id: PROFILE_ID }
    case 'records.issueProjection.create':
      return {
        id: 'iss_81690000-0000-4000-8000-000000000005',
        fields: {
          title: 'Surface generic issue',
          repoPath: '/srv/repo',
          machineId: fixtures.machineId,
        },
      }
    case 'records.issueUserState.edit':
      return {
        id: issueUserStateRowId(user, asIssueId(fixtures.issueId)),
        patch: { readAt: '2026-12-01T00:00:00.000Z' },
      }
    case 'records.pin.create':
      return {
        id: pinRowId(user, 'issue', fixtures.issueId),
        fields: { userId: user, kind: 'issue', entityId: fixtures.issueId },
      }
    case 'records.pin.remove':
      return { id: pinRowId(user, 'issue', fixtures.issueId) }
    case 'records.tabOrder.edit':
      return {
        id: tabOrderRowId(user, '/core-test'),
        patch: { sessionIds: [fixtures.sessionId, fixtures.otherSessionId] },
      }
    case 'records.tabOrder.remove':
      return { id: tabOrderRowId(user, '/core-test') }
    case 'records.userLayout.edit':
      return { id: layoutRowId(user, 'panelMode'), patch: { value: 'native' } }
    case 'records.userLayout.remove':
      return { id: layoutRowId(user, 'panelMode') }
    case 'records.userPreferences.edit':
      return { id: userPreferencesRowId(user), patch: { 'roles.coding.model': 'auto' } }
    case 'records.instancePreferences.edit':
      return {
        id: INSTANCE_PREFERENCES_ROW_ID,
        patch: { experimental: { concertmaster: true } },
      }
    case 'records.machine.edit':
      return { id: fixtures.machineId, patch: { name: 'API proof machine' } }
    case 'records.workflowBinding.edit':
      return fixtures.surface
        ? {
            id: workflowBindingRowId('session', fixtures.mailAgentId),
            patch: { revisionId: fixtures.surface.workflowRevisionId },
          }
        : undefined
    case 'records.subscription.edit':
    case 'records.subscription.remove':
      return fixtures.surface
        ? {
            id: subscriptionRowId('session', fixtures.mailAgentId, fixtures.surface.subscriptionId),
            ...(name.endsWith('.edit') ? { patch: { enabled: false } } : {}),
          }
        : undefined
    case 'records.effect.edit':
      return fixtures.surface
        ? {
            id: fixtures.surface.records.approval.id,
            expectedRevision: fixtures.surface.records.approval.revision,
            patch: { decision: 'deny' },
          }
        : undefined
    case 'records.session.remove':
      return fixtures.surface
        ? {
            id: fixtures.surface.records.removeSessionId,
            expectedRevision: fixtures.surface.records.removeSessionRevision,
          }
        : undefined
    case 'layout.set':
      return { values: { panelMode: 'native' } }
    case 'layout.clear':
      return { keys: ['panelMode'] }
    default:
      return undefined
  }
}
