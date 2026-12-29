/**
 * ADD OR RENEW BY PASTING (credential management §6 way 1). The secret lives
 * only in this form's input while the person types; it is cleared the moment
 * the server accepts it and never rendered anywhere else. Afterwards the list
 * shows the masked identity the server stored.
 */

import type { CredentialTypeId, CredentialView } from '@podium/model'
import { type FormEvent, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { settingsReceipt } from '@/features/settings/settings-receipt'
import { pasteHint, typeTitle } from './credential-facts'
import { type CredentialDeps, errorText } from './credentials-deps'

export type PasteMode =
  | { kind: 'add'; type: CredentialTypeId }
  | { kind: 'renew'; credentialId: CredentialView['id']; type: CredentialTypeId; label: string }

export function PasteForm({
  mode,
  deps,
  onDone,
}: {
  mode: PasteMode
  deps: Pick<CredentialDeps, 'commands' | 'reload'>
  onDone: () => void
}) {
  const id = useId()
  const title = typeTitle(mode.type)
  const [label, setLabel] = useState(mode.kind === 'add' ? title : mode.label)
  const [secret, setSecret] = useState('')
  const forGit = mode.kind === 'add' && mode.type === 'git.token'
  const [host, setHost] = useState('github.com')
  const [username, setUsername] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ready =
    secret.trim().length > 0 &&
    label.trim().length > 0 &&
    (!forGit || host.trim().length > 0) &&
    !pending

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!ready) return
    setPending(true)
    setError(null)
    try {
      if (mode.kind === 'add') {
        await deps.commands.add.mutate({
          type: mode.type,
          label: label.trim(),
          secret: secret.trim(),
          ...(forGit
            ? {
                git: {
                  host: host.trim(),
                  ...(username.trim() ? { username: username.trim() } : {}),
                },
              }
            : {}),
        })
      } else {
        await deps.commands.renew.mutate({ credentialId: mode.credentialId, secret: secret.trim() })
      }
      setSecret('')
      deps.reload()
      settingsReceipt('Saved')
      onDone()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setPending(false)
    }
  }

  return (
    <form className="settings-measure flex flex-col gap-4" onSubmit={(e) => void submit(e)}>
      <p className="settings-prose">{pasteHint(mode.type)}</p>
      {mode.kind === 'add' && (
        <label className="settings-label flex flex-col gap-1" htmlFor={`${id}-label`}>
          Name
          <Input
            id={`${id}-label`}
            value={label}
            maxLength={80}
            disabled={pending}
            onChange={(event) => setLabel(event.target.value)}
          />
        </label>
      )}
      {forGit && (
        <>
          <label className="settings-label flex flex-col gap-1" htmlFor={`${id}-host`}>
            Git host
            <Input
              id={`${id}-host`}
              value={host}
              maxLength={255}
              autoComplete="off"
              spellCheck={false}
              disabled={pending}
              onChange={(event) => setHost(event.target.value)}
            />
          </label>
          <label className="settings-label flex flex-col gap-1" htmlFor={`${id}-username`}>
            User name, if your host needs one
            <Input
              id={`${id}-username`}
              value={username}
              maxLength={256}
              autoComplete="off"
              spellCheck={false}
              disabled={pending}
              onChange={(event) => setUsername(event.target.value)}
            />
          </label>
        </>
      )}
      <label className="settings-label flex flex-col gap-1" htmlFor={`${id}-secret`}>
        {mode.kind === 'add' ? title : `New ${title}`}
        <Input
          id={`${id}-secret`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          autoFocus
          value={secret}
          disabled={pending}
          onChange={(event) => setSecret(event.target.value)}
        />
      </label>
      <p className="settings-micro text-muted-foreground">
        Stored encrypted in the workspace vault. After this, Podium shows only a masked form of it.
      </p>
      {error && (
        <p className="settings-prose text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" disabled={pending} onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!ready} pending={pending} pendingLabel="Saving…">
          {mode.kind === 'add' ? 'Add' : 'Renew'}
        </Button>
      </div>
    </form>
  )
}
