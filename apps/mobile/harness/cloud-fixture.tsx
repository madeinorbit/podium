/** A local pool, no network or device APIs. The launch fields, action sheet,
 * sandbox and composer are the phone's own React Native Web components. */
import '@podium/client-graph/synced-models'
import { cloudPicker } from '@podium/client-core/cloud-place'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { reportAgents } from '@podium/client-graph/live-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import type { CloudPlace } from '@podium/model/browser'
import { type ReactNode, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { View } from 'react-native'
import { color } from '../src/theme/theme'

export function sandboxFixture(scene: string) {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: Date.now() }))
  const live = reportAgents(pool)
  const observed =
    scene === 'queued' || scene === 'host-full'
      ? 'provisioning'
      : ['asleep', 'waking', 'failed', 'provisioning', 'deleted'].includes(scene)
        ? scene
        : 'awake'
  const online = observed === 'awake' && scene !== 'connecting'
  const createdAt = new Date(Date.now() - 12000).toISOString()
  const session = {
    sessionId: 'agent',
    issueId: 'parent',
    name: 'Add the export action',
    machineId: 'box',
    createdAt,
    agentKind: 'codex',
    status:
      scene === 'deleted'
        ? 'hibernated'
        : ['running', 'asleep', 'waking', 'save-failed', 'unreachable', 'restored'].includes(scene)
          ? 'live'
          : 'starting',
    startWait: ['cloning', 'signing-in', 'sign-in'].includes(scene) ? scene : undefined,
    agentState: scene === 'running' ? { state: 'working', since: createdAt } : undefined,
  }
  const task = { id: 'parent', title: 'Export invoices', stage: 'in_progress', machineId: 'box' }
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'machine',
        id: 'box',
        value: {
          id: 'box',
          name: 'Invoices',
          owned: true,
          use: 'granted',
          sandbox: true,
          cloud: {
            machineId: 'box',
            purpose: 'sandbox',
            size: 'medium',
            powerDesired: scene === 'asleep' || scene === 'deleted' ? scene : 'awake',
            powerObserved: observed,
            ...((scene === 'deleted' || scene === 'restored') && {
              savedWork: scene === 'deleted' ? 'held' : 'restored',
              savedAt: '2026-12-20T08:30:00Z',
            }),
            capacityWait:
              scene === 'queued'
                ? { kind: 'create', reason: 'limit', awake: 2, limit: 2 }
                : scene === 'host-full'
                  ? { kind: 'create', reason: 'provider' }
                  : undefined,
            provider: 'boat',
            failureCode:
              scene === 'failed' ? 'limit' : scene === 'save-failed' ? 'save-failed' : null,
            failureReason:
              scene === 'save-failed'
                ? 'Its work could not be saved in Podium, so the sandbox was not deleted. Try again, or delete it without saving.'
                : null,
            createdAt,
            observedAt: createdAt,
          },
        } as never,
      },
      { kind: 'issue', id: 'parent', value: task as never },
      { kind: 'session', id: 'agent', value: session as never },
    ],
  })
  if (scene === 'running')
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'issue',
          id: 'child',
          value: { ...task, id: 'child', title: 'Test the PDF layout' } as never,
        },
        {
          kind: 'session',
          id: 'review',
          value: {
            ...session,
            issueId: 'child',
            sessionId: 'review',
            name: 'Check page breaks',
            agentState: undefined,
          } as never,
        },
      ],
    })
  if (scene === 'queued') {
    for (const id of ['work', 'idle']) {
      pool.apply({
        type: 'update',
        rows: [
          {
            kind: 'machine',
            id,
            value: {
              id,
              name: id === 'idle' ? 'PDF layout' : 'Login page',
              owned: true,
              use: 'granted',
              sandbox: true,
              cloud: {
                machineId: id,
                purpose: 'sandbox',
                powerDesired: 'awake',
                powerObserved: 'awake',
                createdAt,
              },
            } as never,
          },
          {
            kind: 'session',
            id,
            value: {
              ...session,
              sessionId: id,
              machineId: id,
              issueId: null,
              status: 'live',
              agentState: id === 'work' ? { state: 'working', since: createdAt } : undefined,
            } as never,
          },
        ],
      })
      live.condition(id, {
        online: true,
        since: null,
        lastSeenAt: createdAt,
        availability: { epoch: 'fixture', daemon: true, supervisor: true, server: false },
      })
    }
  }
  live.condition('box', {
    online,
    since: null,
    lastSeenAt: createdAt,
    availability: { epoch: 'fixture', daemon: online, supervisor: true, server: false },
  })

  return pool
}

const pool = sandboxFixture('running')
export const useProjectionFocus = () => true
export const useHarnessDescriptors = () => ({})
export const useModelCatalogState = () => ({ catalog: {}, status: 'ready' })
export const useLaunchInputs = () => ({ machines: [] })
export const useAgentSetupPicker = () => []
export const PhoneAgentSetupSheet = () => null
export const useCloudPicker = (place?: CloudPlace) => ({
  ...cloudPicker(
    {
      enabled: true,
      sizes: ['small', 'medium', 'large'],
      sandboxChoices: ['task', 'own', 'parent', 'named'],
    },
    {},
    place,
  ),
  pool,
  remember: () => {},
})
// Stand-ins for native drag geometry, dictation and send animations.
export function BottomSheet({
  visible,
  head,
  children,
  footer,
  onClose,
  contentStyle,
}: {
  visible: boolean
  head?: ReactNode
  children?: ReactNode
  footer?: ReactNode
  onClose: () => void
  contentStyle?: object
}) {
  useEffect(() => {
    if (!visible) onClose()
  }, [visible, onClose])
  if (!visible) return null
  return createPortal(
    <div
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'flex-end',
        background: '#0006',
      }}
    >
      <View
        style={{
          backgroundColor: color.bgSunken,
          borderTopLeftRadius: 16,
          borderTopRightRadius: 16,
          paddingTop: 12,
          paddingBottom: 24,
        }}
      >
        <View
          style={{
            alignSelf: 'center',
            height: 5,
            width: 36,
            borderRadius: 3,
            backgroundColor: color.borderStrong,
            marginBottom: 12,
          }}
        />
        {head}
        <View style={contentStyle}>{children}</View>
        {footer}
      </View>
    </div>,
    document.body,
  )
}
export const useVoiceInput = () => ({ supported: false, clear: () => {} })
export const UNNAMED_ATTACHMENT = 'File'
export const Easing = { bezier: () => {} }
export const useAnimatedStyle = () => ({})
export const useSharedValue = (value: number) => ({ value })
export const withSequence = () => 0
export const withTiming = () => 0
export default { View }
