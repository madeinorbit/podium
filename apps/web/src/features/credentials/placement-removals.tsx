/**
 * WHAT PODIUM LEFT ON A MACHINE AND COULD NOT REMOVE (credential management §8; POD-8075).
 *
 * Removing a credential asks each machine that holds a copy of its login, or a home Podium
 * made for it, to remove it, by a machine command that waits for an offline machine. When that
 * removal ends without the machine's confirmation, the credential says so: "A login file may
 * remain on <machine>" or "A home folder may remain on <machine>", with "Try again" (a new
 * removal) and "Dismiss" (stop showing it).
 */

import { asMachineId, type CredentialView } from '@podium/model'
import { DEFAULT_HOME_ID } from '@podium/protocol'
import { HardDrive } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { EntityRow } from '@/features/settings/sections/shared'
import { type CredentialDeps, errorText } from './credentials-deps'

type Home = CredentialView['homes'][number]

/** A copied login file sits in the harness's own folder; any other home is one Podium made. */
const placementOf = (home: Home): 'propagated-file' | 'home' =>
  home.homeId === DEFAULT_HOME_ID ? 'propagated-file' : 'home'

/** The sentence of a failed removal on a machine. */
export function mayRemainSentence(home: Home, machineName: string): string {
  return placementOf(home) === 'propagated-file'
    ? `A login file may remain on ${machineName}`
    : `A home folder may remain on ${machineName}`
}

export function PlacementRemovals({ view, deps }: { view: CredentialView; deps: CredentialDeps }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const failed = view.homes.filter((home) => home.state === 'removal-failed')
  if (failed.length === 0) return null

  const act = async (home: Home, action: 'retry' | 'dismiss') => {
    const key = `${home.machineId}\u0000${home.homeId}`
    setBusy(key)
    setError(null)
    try {
      await deps.commands.placementRemoval.mutate({
        credentialId: view.id,
        machineId: asMachineId(home.machineId),
        placement: placementOf(home),
        action,
      })
      deps.reload()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      {failed.map((home) => (
        <EntityRow
          key={`${home.machineId}\u0000${home.homeId}`}
          leading={<HardDrive size={16} aria-hidden="true" />}
          title={mayRemainSentence(home, deps.machineName(home.machineId))}
          subtitle="The machine did not confirm removing it."
          trailing={
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() => void act(home, 'retry')}
              >
                Try again
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => void act(home, 'dismiss')}
              >
                Dismiss
              </Button>
            </>
          }
        />
      ))}
      {error && (
        <p className="settings-list-note settings-prose text-destructive" role="alert">
          {error}
        </p>
      )}
    </>
  )
}
