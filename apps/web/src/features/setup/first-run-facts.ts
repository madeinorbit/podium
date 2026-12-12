import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import {
  ONBOARDING_CHECKLIST_DISMISSED_KEY,
  requireReplicatedLayoutKey,
} from '@podium/client-core/ui-state'
import { MemberDirectory, type MemberDirectoryAnswer } from '@podium/client-graph/member-directory'
import type { MobxPool } from '@podium/client-graph/pool'
import { useOpeningView } from '@podium/client-graph/react'
import { settingsHasFirstTask } from '@podium/client-graph/settings-views'
import { followVisibleRequest } from '@podium/client-graph/visible-request'
import { useContext, useEffect } from 'react'
import { useWorklistPool, useWorklistPoolProjection } from '@/app/store-worklist-pool'
import { serverConfig } from '@/app/trpc'
import { AdminViewerContext } from '@/features/settings/admin-viewer'
import { useSettingsCatalog } from '@/features/settings/readers'
import { usePersistedUiState } from '@/lib/use-persisted-ui-state'
import { type ChecklistState, checklistState } from './first-run-checklist'
import { memberRequest } from './member-api'

const parseDismissed = (raw: string | null): boolean => raw === 'true'
/** `null` deletes the row, so "not dismissed" leaves nothing behind. */
const serializeDismissed = (value: boolean): string | null => (value ? 'true' : null)
const DISMISSED_LAYOUT_KEY = requireReplicatedLayoutKey(ONBOARDING_CHECKLIST_DISMISSED_KEY)
/** A pool without a layout port keeps preferences on this device, already loaded. */
const readDismissalReady = (pool: MobxPool): boolean =>
  !pool.hasLayout || pool.layoutReady(DISMISSED_LAYOUT_KEY)
const readSessionStarted = (pool: MobxPool): boolean =>
  settingsHasFirstTask(pool) === true || pool.queries.setupSessionCount() > 0
const createDirectory = (pool: MobxPool) => new MemberDirectory(pool)

/**
 * Put away for this person, on every device: a per-user layout row, like the
 * other onboarding cards.
 */
export function useChecklistDismissed(): [boolean, (next: boolean) => void] {
  return usePersistedUiState(ONBOARDING_CHECKLIST_DISMISSED_KEY, parseDismissed, serializeDismissed)
}

/**
 * Whether anyone was invited: a pending invitation or a second member. The
 * invitations are the admin list's request answer, read while the deck is on
 * screen and again when the window comes back (an invitation is usually made
 * in Settings, which unmounts this deck).
 */
function useInvited(enabled: boolean): boolean {
  const origin = serverConfig(window.location).httpOrigin
  const directory = useOpeningView(useWorklistPool(), createDirectory)
  useEffect(() => {
    if (!directory || !enabled) return
    return followVisibleRequest(
      () => {
        if (!directory.loading)
          void directory.read(() => memberRequest<MemberDirectoryAnswer>(origin, 'list'))
      },
      {
        visible: () => document.visibilityState !== 'hidden',
        subscribe: (changed) => {
          document.addEventListener('visibilitychange', changed)
          return () => document.removeEventListener('visibilitychange', changed)
        },
      },
    )
  }, [directory, enabled, origin])
  return Boolean(directory && (directory.invites.length > 0 || directory.members.length > 1))
}

export interface FirstRunFacts {
  readonly state: ChecklistState
  /** The person who set this workspace up: the checklist is theirs. */
  readonly creator: boolean
  readonly hosted: boolean
  readonly setupRoutes: boolean
  /** The dismissal row has loaded, so a put-away checklist never flashes. */
  readonly dismissalReady: boolean
  readonly dismissed: boolean
  readonly setDismissed: (next: boolean) => void
}

/** Every live fact the empty deck's checklist reads, in one place. */
export function useFirstRunFacts(): FirstRunFacts {
  const { hosted, setupRoutes } = useServerCapabilities()
  const viewer = useContext(AdminViewerContext)
  const creator = viewer?.status === 'ready' && viewer.capabilities?.setUpServer === true
  const admin = viewer?.status === 'ready' && viewer.sections.includes('people')
  const { machines } = useSettingsCatalog()
  const sessionStarted = useWorklistPoolProjection(readSessionStarted, false)
  const dismissalReady = useWorklistPoolProjection(readDismissalReady, false)
  const [dismissed, setDismissed] = useChecklistDismissed()
  const invited = useInvited(creator && admin && !dismissed)
  return {
    state: checklistState({ machines, sessionStarted, invited }),
    creator,
    hosted,
    setupRoutes,
    dismissalReady,
    dismissed,
    setDismissed,
  }
}
