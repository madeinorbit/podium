import { useCommands } from '@podium/client-core/react'
import type { IssueUpdatePatch } from '@podium/commands'
import type { IssueId } from '@podium/model/browser'
import { observer } from 'mobx-react-lite'
import { useState } from 'react'
import type { Trpc } from '@/app/trpc'
import { useCloudPicker } from './cloud-place'
import { type SubtaskPlace, SubtaskSandboxField } from './SubtaskSandboxField'

export const SubtaskSandboxChoice = observer(function SubtaskSandboxChoice({
  issue,
  disabled,
}: {
  issue: { id: IssueId; subtaskSandbox?: SubtaskPlace }
  disabled: boolean
}) {
  const cloud = useCloudPicker()
  return cloud.offers('parent') ? <SubtaskOptions issue={issue} disabled={disabled} /> : null
})

const SubtaskOptions = observer(function SubtaskOptions({
  issue,
  disabled,
}: {
  issue: { id: IssueId; subtaskSandbox?: SubtaskPlace }
  disabled: boolean
}) {
  const { update } = useCommands<Trpc>().issues
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const save = async (value: SubtaskPlace) => {
    const patch: IssueUpdatePatch = {
      subtaskSandbox: value,
    }
    setSaving(true)
    setError('')
    try {
      await update(issue.id, patch)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }
  return (
    <SubtaskSandboxField
      value={issue.subtaskSandbox}
      disabled={disabled || saving}
      error={error}
      onSelect={save}
    />
  )
})
