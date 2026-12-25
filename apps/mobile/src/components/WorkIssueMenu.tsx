import { useCommands } from '@podium/client-core/react'
import type { IssueViewModel } from '@podium/client-core/replica'
import type { SessionView } from '@podium/client-core/session-values'
import { discoveredPlacement } from '@podium/client-core/values'
import {
  type IssueCloseReason,
  issueStatusMenuEntries,
  issueStatusValueOf,
  parseIssueStatusValue,
} from '@podium/model'
import { issueDisplayRef } from '@podium/protocol'
import { observer } from 'mobx-react-lite'
import { useEffect, useState } from 'react'
import { useMobilePool } from '../client/mobile-pool'
import type { MobileTrpc } from '../client/trpc'
import { useIssueCloseGuard } from '../client/use-issue-close'
import { useIssueModel } from '../client/use-issue-model'
import { DELETE_TASK_TITLE, deleteTaskSubtitle } from '../lib/task-delete'
import {
  type WorkIssueMenuTarget,
  type WorkMenuActionId,
  workMenuActionIds,
} from '../lib/work-menu'
import { color } from '../theme/theme'
import { ActionSheet, type SheetAction } from './ActionSheet'
import { IssueCloseSheet } from './IssueCloseSheet'
import { StageGlyph } from './StageGlyph'
import { PromptSheet } from './task-detail/PromptSheet'

export type { WorkIssueMenuTarget } from '../lib/work-menu'

export type WorkMenuSheet =
  | null
  | { kind: 'menu' }
  | { kind: 'rename' }
  | { kind: 'status' }
  | { kind: 'confirm-delete' }
  | { kind: 'confirm-close'; reason: IssueCloseReason }
type MenuSheet = WorkMenuSheet

/**
 * Work's long-press surface. Once the desktop sidebar vocabulary in full, and
 * trimmed by the 2026-08-27 device review to the acts a long-press is actually
 * for — see {@link workMenuActionIds} for what survived and why (the Move
 * reorder pair went in the 2026-08-28 follow-up review). Nested desktop
 * flyouts become one-at-a-time bottom sheets.
 */
export const WorkIssueMenu = observer(function WorkIssueMenu({
  target,
  onClose,
  initialSheet,
}: {
  target: WorkIssueMenuTarget
  /** Unread: the menu reads its issue's facts from the shared issue. */
  issues?: readonly IssueViewModel[]
  sessions?: readonly SessionView[]
  onClose: () => void
  initialSheet?: WorkMenuSheet
}) {
  // Actions retain their owner; displayed facts follow the shared issue.
  const store = useCommands<MobileTrpc>()
  const hasCloseBlockers = useIssueCloseGuard()
  const [sheet, setSheet] = useState<MenuSheet>(initialSheet ?? { kind: 'menu' })
  const issue = target.issue
  const pool = useMobilePool()
  const unread = pool ? pool.issueObject(issue.id).unread : issue.unread
  const closeIf = (kind: NonNullable<MenuSheet>['kind']) => () =>
    setSheet((current) => (current?.kind === kind ? null : current))

  // `null` means the active sheet finished. A stale onClose from the root menu
  // cannot reach this state after it has handed off to a nested sheet because
  // closeIf checks the current kind first.
  useEffect(() => {
    if (sheet === null) onClose()
  }, [onClose, sheet])

  const placement = discoveredPlacement(issue)
  const origin = useIssueModel(placement?.originId ?? undefined)
  const originRef = origin ? issueDisplayRef(origin) : null
  const sessionCount = target.sessionCount
  const actionIds = workMenuActionIds(issue, target.lane, {
    placement: placement?.originId != null,
    canTuck: target.canTuck,
    canBringBack: target.canBringBack,
  })

  const finish = (result?: Promise<unknown>): void => {
    setSheet(null)
    void result?.catch(() => {})
  }

  // The Deleted filter lists tasks whose one act is coming back.
  const rootActions: SheetAction[] = issue.deletedAt
    ? [{ label: 'Restore', onPress: () => finish(store.issues.restore(issue.id)) }]
    : actionIds.flatMap((id): SheetAction[] => {
        const action = actionFor(id)
        return action ? [action] : []
      })

  return (
    <>
      <ActionSheet
        visible={sheet?.kind === 'menu'}
        title={`${issueDisplayRef(issue)} ${issue.title}`}
        actions={rootActions}
        onClose={closeIf('menu')}
      />

      <PromptSheet
        preserveEdits
        visible={sheet?.kind === 'rename'}
        title="Rename task"
        placeholder="Task title"
        confirmLabel="Rename"
        initialValue={issue.title}
        multiline={false}
        onConfirm={(title) => {
          if (title && title !== issue.title) {
            finish(store.issues.update(issue.id, { title }))
          } else {
            finish()
          }
        }}
        onClose={closeIf('rename')}
      />

      <ActionSheet
        visible={sheet?.kind === 'status'}
        title="Status"
        actions={issueStatusMenuEntries().map((entry) => ({
          label: entry.label,
          ...(entry.hint ? { hint: entry.hint } : {}),
          icon: <StageGlyph stage={entry.status} size={15} ground={color.surface} />,
          selected: entry.value === issueStatusValueOf(issue),
          onPress: () => {
            const intent = parseIssueStatusValue(entry.value)
            if (!intent) return
            if (intent.kind === 'stage') {
              finish(store.issues.update(issue.id, { stage: intent.stage }))
            } else if (hasCloseBlockers(issue.id)) {
              setSheet({ kind: 'confirm-close', reason: intent.reason })
            } else {
              finish(store.issues.close(issue.id, intent.reason))
            }
          },
        }))}
        onClose={closeIf('status')}
      />

      <ActionSheet
        visible={sheet?.kind === 'confirm-delete'}
        title={DELETE_TASK_TITLE}
        subtitle={deleteTaskSubtitle(sessionCount)}
        actions={[
          {
            label: 'Delete',
            destructive: true,
            onPress: () => finish(store.issues.delete(issue.id)),
          },
        ]}
        onClose={closeIf('confirm-delete')}
      />

      <IssueCloseSheet
        issue={issue}
        reason={sheet?.kind === 'confirm-close' ? sheet.reason : null}
        onConfirm={(reason) => finish(store.issues.close(issue.id, reason))}
        onClose={closeIf('confirm-close')}
      />
    </>
  )

  function actionFor(id: WorkMenuActionId): SheetAction | null {
    switch (id) {
      case 'rename':
        return { label: 'Rename', onPress: () => setSheet({ kind: 'rename' }) }
      case 'read':
        return {
          label: unread ? 'Mark as read' : 'Mark as unread',
          onPress: () =>
            finish(unread ? store.issues.markRead(issue.id) : store.issues.markUnread(issue.id)),
        }
      case 'status':
        return { label: 'Set status', onPress: () => setSheet({ kind: 'status' }) }
      case 'placement': {
        if (!placement) return null
        const originId = placement.originId
        if (!originId) return null
        return {
          label:
            placement.placement === 'mission'
              ? `Move to top level (out of ${originRef ?? 'this mission'})`
              : `Move into ${originRef ?? 'the task that found it'}`,
          onPress: () =>
            finish(
              store.issues.setPlacement(
                issue.id,
                placement.placement === 'mission' ? 'own' : 'mission',
                originId,
              ),
            ),
        }
      }
      case 'tuck':
        return { label: 'Tuck', onPress: () => finish(store.issues.setTucked(issue.id, true)) }
      case 'bringBack':
        return {
          label: 'Bring back from Closed',
          ...(target.canBringBack === false
            ? { disabled: true, hint: 'The fold keeps closures older than a day' }
            : {}),
          onPress: () => finish(store.issues.setTucked(issue.id, false)),
        }
      case 'undefer':
        return { label: 'Unsnooze', onPress: () => finish(store.issues.undefer(issue.id)) }
      case 'delete':
        return {
          label: 'Delete…',
          destructive: true,
          onPress: () => setSheet({ kind: 'confirm-delete' }),
        }
    }
  }
})
