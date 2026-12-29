import { Plus } from 'lucide-react'
import { useContext, useEffect, useId, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { CloudContext } from '@/features/machines/cloud-place'
import { settingsReceipt } from '../settings-receipt'
import { useSettingsTrpc } from '../stable-access'
import { ConfirmInline, Section } from './shared'

type Scope = 'personal' | 'workspace'
const scopes = ['personal', 'workspace'] as const
const label = { personal: 'Personal', workspace: 'Workspace' }
type Edit = { scope: Scope; name: string; action: 'add' | 'replace' | 'remove' }

export function ProjectEnvironment({ repoId, canManage }: { repoId: string; canManage: boolean }) {
  const { capabilities } = useContext(CloudContext)
  return capabilities?.enabled ? (
    <EnvironmentEditor key={repoId} repoId={repoId} canManage={canManage} />
  ) : null
}

// Names are a private request answer. The password input is never populated by the server.
function EnvironmentEditor({ repoId, canManage }: { repoId: string; canManage: boolean }) {
  const api = useSettingsTrpc()
  const [names, setNames] = useState<Record<Scope, string[]> | null>()
  const [edit, setEdit] = useState<Edit>()
  const nameField = useId()
  const valueField = useId()
  const secret = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revision, reload] = useState(0)
  useEffect(() => {
    let generation = revision
    async function read() {
      const current = ++generation
      try {
        const result = await api.cloud.projectEnvironment.query({ repoId })
        if (generation === current) setNames(result)
      } catch {
        if (generation === current) setNames(null)
      }
    }
    void read()
    window.addEventListener('focus', read)
    return () => {
      generation++
      window.removeEventListener('focus', read)
    }
  }, [api, repoId, revision])
  function open(next?: Edit) {
    setError('')
    setEdit(next)
  }
  async function save() {
    if (!edit || busy) return
    const { scope, name, action } = edit
    const value = action === 'remove' ? null : secret.current?.value
    if (value === undefined || value === '') return
    if (secret.current) secret.current.value = ''
    setBusy(true)
    setError('')
    try {
      await api.credentials.projectEnvironment.mutate({ repoId, scope, name, secret: value })
      open()
      reload((v) => v + 1)
      settingsReceipt(action === 'remove' ? 'Removed' : 'Saved')
    } catch {
      setError('Couldn’t update this value. Check the name, your permissions and the vault.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Section
      list
      title="Sandbox environment"
      hint="Setup scripts, agents and terminals in Cloud can read these values. Personal values override workspace values. Saved values stay hidden."
      action={
        names &&
        !edit && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => open({ scope: 'personal', name: '', action: 'add' })}
          >
            <Plus aria-hidden />
            Add value
          </Button>
        )
      }
    >
      {!names ? (
        <div className="settings-list-note settings-prose" role="status">
          {names === null ? (
            <>
              Couldn’t read variable names.{' '}
              <button type="button" className="underline" onClick={() => reload((v) => v + 1)}>
                Try again
              </button>
            </>
          ) : (
            'Loading variable names…'
          )}
        </div>
      ) : (
        <>
          {!names.workspace.length && !names.personal.length && !edit && (
            <div className="settings-list-note settings-prose">No values yet.</div>
          )}
          {scopes.map((scope) =>
            names[scope].map((name) => (
              <div
                key={scope + name}
                className="settings-list-note flex flex-wrap items-center gap-2"
              >
                <div className="min-w-0 flex-1">
                  <code className="settings-label break-all">{name}</code>
                  <p className="settings-micro">{label[scope]}</p>
                </div>
                {(scope === 'personal' || canManage) && (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!!edit}
                      onClick={() => open({ scope, name, action: 'replace' })}
                    >
                      Replace
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={!!edit}
                      onClick={() => open({ scope, name, action: 'remove' })}
                    >
                      Remove
                    </Button>
                  </>
                )}
              </div>
            )),
          )}
          {edit?.action === 'remove' ? (
            <ConfirmInline
              sentence={`Remove ${edit.name} from ${edit.scope === 'workspace' ? 'all workspace sandboxes for this project' : 'your sandboxes for this project'}?`}
              actionLabel="Remove"
              destructive
              pending={busy}
              error={error || null}
              onCancel={() => open()}
              onConfirm={save}
            />
          ) : (
            edit && (
              <form
                className="settings-list-note space-y-3"
                autoComplete="off"
                onSubmit={(event) => {
                  event.preventDefault()
                  void save()
                }}
              >
                <div className="flex flex-wrap gap-3">
                  <label htmlFor={nameField} className="settings-label min-w-32 flex-1">
                    Name
                    <Input
                      id={nameField}
                      required
                      autoFocus={edit.action === 'add'}
                      className="mt-1 font-mono"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="VARIABLE_NAME"
                      maxLength={128}
                      pattern="[A-Za-z_][A-Za-z0-9_]*"
                      readOnly={edit.action === 'replace'}
                      disabled={busy}
                      value={edit.name}
                      onChange={(event) => setEdit({ ...edit, name: event.target.value })}
                    />
                  </label>
                  <label className="settings-label">
                    Scope
                    <select
                      className="mt-1 block h-9 rounded-md border border-input bg-background px-2 text-sm"
                      disabled={!canManage || edit.action === 'replace' || busy}
                      value={edit.scope}
                      onChange={(event) => setEdit({ ...edit, scope: event.target.value as Scope })}
                    >
                      {scopes.map((scope) => (
                        <option key={scope} value={scope}>
                          {label[scope]}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label htmlFor={valueField} className="settings-label block">
                  Value
                  <Input
                    className="mt-1"
                    id={valueField}
                    ref={secret}
                    autoFocus={edit.action === 'replace'}
                    required
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    disabled={busy}
                    maxLength={16384}
                  />
                </label>
                {edit.scope === 'workspace' && (
                  <p className="settings-prose">
                    Everyone in this workspace can use this value in the project’s sandboxes.
                  </p>
                )}
                {error && (
                  <p className="settings-prose text-destructive" role="alert">
                    {error}
                  </p>
                )}
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => open()}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" pending={busy} pendingLabel="Saving…">
                    {names[edit.scope].includes(edit.name) ? 'Replace value' : 'Save value'}
                  </Button>
                </div>
              </form>
            )
          )}
        </>
      )}
    </Section>
  )
}
