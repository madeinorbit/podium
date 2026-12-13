/**
 * PODIUM SUPPORT ON THE PEOPLE SCREEN (POD-8549). An admin lets a Podium staff account read the
 * workspace for 4, 24 or 72 hours, sees every grant that is open (until when, who opened it, and
 * why, for a break-glass grant), and ends one at once. A server with no staff list (self-hosted)
 * answers 404 and the section is not shown.
 */
import { ShieldCheck } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { memberRequest } from '@/features/setup/member-api'
import { workspaceFetch } from '@/lib/workspace-request'
import type { MembersPage } from './members-data'
import { ConfirmInline, EntityRow, Section } from './shared'

/** One open grant, as `GET /auth/members/support` answers it. */
export interface SupportGrantRow {
  id: string
  accountId: string
  name: string
  createdAt: string
  expiresAt: string
  grantedBy: { kind: 'member' | 'operator'; id: string | null; name: string }
  reason: string | null
}

/** `GET /auth/members/support`; null on a server that offers no Podium support. */
export interface SupportAnswer {
  staff: { accountId: string; label: string }[]
  hours: number[]
  grants: SupportGrantRow[]
}

/** The support answer, or null when the server has no such route (self-hosted). */
export async function readSupport(origin: string): Promise<SupportAnswer | null> {
  const response = await workspaceFetch(`${origin}/auth/members/support`, {
    credentials: 'include',
  })
  if (response.status === 404) return null
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error || `The server refused this request (${response.status}).`)
  }
  return (await response.json()) as SupportAnswer
}

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    day: 'numeric',
    month: 'short',
  })

export const SupportAccess = observer(function SupportAccess({
  data,
  origin,
  reload,
}: {
  data: MembersPage
  origin: string
  reload: () => Promise<unknown>
}) {
  const answer = data.support.answer
  const [asking, setAsking] = useState(false)
  const [hours, setHours] = useState(24)
  const [accountId, setAccountId] = useState<string>()
  const [ending, setEnding] = useState<string>()
  if (!answer) return null
  const staff = answer.staff
  const chosen = accountId ?? staff[0]?.accountId

  const letIn = async (current: string) => {
    await memberRequest(origin, 'support/grant', {
      hours,
      ...(staff.length > 1 && chosen ? { accountId: chosen } : {}),
      ...(current ? { current } : {}),
    })
    setAsking(false)
    toast(`Podium support can read this workspace for ${hours} hours`)
    await reload()
  }
  const end = async (grant: SupportGrantRow) => {
    setEnding(grant.id)
    try {
      await memberRequest(origin, 'support/end', { id: grant.id })
      toast(`${grant.name} can no longer see this workspace`)
      await reload()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setEnding(undefined)
    }
  }

  return (
    <Section title="Podium support" list>
      {answer.grants.map((grant) => (
        <EntityRow
          key={grant.id}
          leading={<ShieldCheck size={18} aria-hidden="true" />}
          title={grant.name}
          subtitle={
            <>
              Can read until {when(grant.expiresAt)} · Let in by {grant.grantedBy.name}
              {grant.reason ? ` · ${grant.reason}` : ''}
            </>
          }
          trailing={
            <Button
              size="sm"
              variant="destructive"
              disabled={ending === grant.id}
              onClick={() => void end(grant)}
            >
              End access
            </Button>
          }
        />
      ))}
      {!answer.grants.length && !asking && (
        <div className="settings-list-note">
          <p className="settings-label">Podium support cannot see this workspace</p>
          <p className="settings-prose mt-1">
            Let support in to look into a problem. They can read, but never see credentials, type
            into a session, run commands or change anything. Every request they make is audited.
          </p>
          <Button
            className="mt-3"
            size="sm"
            variant="outline"
            disabled={staff.length === 0}
            onClick={() => setAsking(true)}
          >
            Let Podium support in
          </Button>
        </div>
      )}
      {asking && (
        <div className="settings-list-note">
          <ConfirmInline
            sentence={
              <>
                Let Podium support read this workspace for
                <fieldset aria-label="How long" className="settings-segmented mt-2">
                  {answer.hours.map((option) => (
                    <Button
                      key={option}
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-pressed={hours === option}
                      onClick={() => setHours(option)}
                    >
                      {option} hours
                    </Button>
                  ))}
                </fieldset>
                {staff.length > 1 && (
                  <fieldset aria-label="Who" className="settings-segmented mt-2">
                    {staff.map((entry) => (
                      <Button
                        key={entry.accountId}
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-pressed={chosen === entry.accountId}
                        onClick={() => setAccountId(entry.accountId)}
                      >
                        {entry.label}
                      </Button>
                    ))}
                  </fieldset>
                )}
              </>
            }
            actionLabel="Let support in"
            hasPassword={data.hasOwnCredential}
            onConfirm={letIn}
            onCancel={() => setAsking(false)}
          />
        </div>
      )}
    </Section>
  )
})
