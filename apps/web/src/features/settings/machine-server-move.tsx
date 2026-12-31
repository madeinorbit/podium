import { observer } from '@podium/client-graph/react'
import type { MachineId } from '@podium/model'
import { type Operation, TranscriptProof } from '@podium/protocol'
import { useEffect, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  HOSTED_MOVE_CONFIRMATION,
  SERVER_MOVE_CONFIRMATION,
  serverMoveCheckCopy,
  serverMoveErrorCopy,
  serverSwitchCopy,
  settleServerMoveRecovery,
  startServerMove,
} from '@/features/machines/server-move'
import { errorCode, errorMessage } from '@/features/updates/operations-client'
import { updateStatus } from '@/lib/update-status'
import { cn } from '@/lib/utils'
import { useSettingsMachines } from './readers'
import { useSettingsTrpc } from './stable-access'

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`

/** What a move's details say about its copy and its machines, for the progress rows. */
function moveFacts(operation: Operation) {
  const details = (operation.details ?? {}) as Record<string, unknown>
  const number = (value: unknown) => (typeof value === 'number' ? value : undefined)
  const ids = (value: unknown) =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  const hosted =
    details.hosted && typeof details.hosted === 'object'
      ? (details.hosted as Record<string, unknown>)
      : undefined
  return {
    hostedOrigin: typeof hosted?.origin === 'string' ? hosted.origin : undefined,
    transcriptFilesScanned: number(hosted?.transcriptFilesScanned),
    transcripts: TranscriptProof.safeParse(details.transcripts).data,
    partsSent: number(details.partsSent),
    totalParts: number(details.totalParts),
    bytesCopied: number(details.bytesCopied),
    totalBytes: number(details.totalBytes),
    rows: number(details.rows),
    reached: ids(details.reachedMachineIds),
    offline: ids(details.offlineMachineIds),
  }
}

function ServerMoveProgress({
  operation,
  targetName,
  machineName,
}: {
  operation: Operation
  targetName: string
  machineName: (id: string) => string
}) {
  const facts = moveFacts(operation)
  const open = serverSwitchCopy(operation, targetName)
  return (
    <div className="space-y-2" role="status" aria-live="polite">
      <p className="settings-label">
        {operation.state === 'failed'
          ? 'The move stopped. This server is serving the workspace again.'
          : `Moving the server to ${targetName}`}
      </p>
      {facts.transcriptFilesScanned ? (
        <p className="settings-micro">
          Checked {facts.transcriptFilesScanned.toLocaleString()} transcript files
        </p>
      ) : (
        facts.totalBytes !== undefined &&
        facts.totalBytes > 0 && (
          <p className="settings-micro">
            Sent {megabytes(facts.bytesCopied ?? 0)} of {megabytes(facts.totalBytes)}
            {facts.partsSent !== undefined && facts.totalParts !== undefined
              ? ` · ${facts.partsSent} of ${facts.totalParts} parts`
              : ''}
            {facts.rows !== undefined ? ` · ${facts.rows.toLocaleString()} rows` : ''}
          </p>
        )
      )}
      {facts.transcripts && (
        <details className="settings-micro">
          <summary>
            Verified {facts.transcripts.files.toLocaleString()} transcript files ·{' '}
            {megabytes(facts.transcripts.bytes)}
          </summary>
          <p className="break-all">SHA-256 {facts.transcripts.sha256}</p>
        </details>
      )}
      {(facts.reached.length > 0 || facts.offline.length > 0) && (
        <ul className="settings-micro space-y-0.5" aria-label="Machines">
          {facts.reached.map((id) => (
            <li key={id}>{machineName(id)}: reaches the new address</li>
          ))}
          {facts.offline.map((id) => (
            <li key={id}>
              {machineName(id)}: offline.{' '}
              {facts.hostedOrigin
                ? 'It will follow automatically when it reconnects if updated before the move. Keep the old server online until then.'
                : 'Check its connection after the move.'}
            </li>
          ))}
        </ul>
      )}
      <ol className="flex flex-wrap gap-2" aria-label={`Server move progress for ${targetName}`}>
        {(operation.steps ?? []).map((step) => (
          <li
            key={step.id}
            className={cn(
              'settings-micro rounded border px-2 py-1',
              step.state === 'done' && 'border-success/30',
              (step.state === 'running' || step.state === 'stalled') &&
                'border-warning text-warning',
            )}
            aria-current={step.state === 'running' || step.state === 'stalled' ? 'step' : undefined}
            data-operation-step={step.id}
            data-operation-state={step.state}
          >
            {step.title ?? step.id}
          </li>
        ))}
      </ol>
      {open && (
        <div className="space-y-1">
          <p className={cn('settings-prose', open.problem && 'text-warning')}>{open.known}</p>
          {open.reason && <p className="settings-micro break-words">Reason: {open.reason}</p>}
          <p className="settings-prose">{open.next}</p>
        </div>
      )}
      {operation.error && (
        <div role="alert">
          <p className="settings-prose text-destructive">
            {serverMoveErrorCopy(operation.error.code, operation.error.message)}
          </p>
          {/* The server's own reason names what refused: a machine, Podium Cloud, the grant. */}
          {operation.error.message &&
            operation.error.message !==
              serverMoveErrorCopy(operation.error.code, operation.error.message) && (
              <p className="settings-micro mt-1">{operation.error.message}</p>
            )}
        </div>
      )}
    </div>
  )
}

/** Follow the move through a restart, including the last refusal after a reload. */
export const ActiveServerMove = observer(function ActiveServerMove({
  canRecover,
}: {
  canRecover: boolean
}) {
  const status = updateStatus()
  const machines = useSettingsMachines()
  const trpc = useSettingsTrpc()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [checked, setChecked] = useState<{ outcome: string | undefined }>()
  useEffect(() => status.watch(canRecover ? 'move' : undefined), [status, canRecover])
  const operation =
    status.operation?.kind === 'server-move'
      ? status.operation
      : canRecover && status.latestMove?.state === 'failed'
        ? status.latestMove
        : null
  if (status.movedTo) {
    return (
      <div className="mb-4 rounded-lg border border-border p-4" role="status">
        <p className="settings-label">This workspace moved to Podium Cloud</p>
        <p className="settings-prose">
          This server no longer serves the workspace. Sign in to Podium Cloud to keep working.
        </p>
      </div>
    )
  }
  if (!operation) return null
  const target = machines.find((machine) => machine.id === operation.details?.targetMachineId)
  const hostedOrigin = moveFacts(operation).hostedOrigin
  const canCheck =
    canRecover &&
    operation.state !== 'failed' &&
    operation.awaiting?.some((ask) => ask.id === 'server-move-recovery') === true
  const targetName = hostedOrigin ? 'Podium Cloud' : (target?.name ?? 'the new machine')
  return (
    <div className="mb-4 rounded-lg border border-border p-4">
      <ServerMoveProgress
        operation={operation}
        targetName={targetName}
        machineName={(id) => machines.find((machine) => machine.id === id)?.name ?? id}
      />
      {operation.state === 'done' && hostedOrigin && (
        <p className="settings-prose mt-2">
          The workspace is on Podium Cloud now. Continue at{' '}
          <a className="underline" href={hostedOrigin}>
            {hostedOrigin}
          </a>
          .
        </p>
      )}
      {canCheck && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-3"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setError(null)
            setChecked(undefined)
            void settleServerMoveRecovery(trpc, operation.id)
              .then(async (outcome) => {
                await status.refresh()
                setChecked({ outcome })
              })
              .catch((cause: unknown) =>
                setError(cause instanceof Error ? cause.message : String(cause)),
              )
              .finally(() => setBusy(false))
          }}
        >
          {busy ? 'Checking…' : 'Check the new server'}
        </Button>
      )}
      {checked && operation.state !== 'done' && (
        <p className="settings-prose mt-2" role="status">
          {/* A check that went on and has stopped since: the button is back. */}
          {serverMoveCheckCopy(
            checked.outcome === 'checking' && canCheck ? undefined : checked.outcome,
            targetName,
          )}
        </p>
      )}
      {error && (
        <p className="settings-prose mt-2 text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  )
})

type Destination = { kind: 'machine'; machineId: MachineId } | { kind: 'hosted' }

/**
 * START A SERVER MOVE (POD-9041): to one of the workspace's machines, or to Podium Cloud with
 * the import grant from the account page. Only on a self-hosted server, for an administrator.
 * The progress, per machine and in bytes and rows, is the move's operation (`ActiveServerMove`).
 */
export const ServerMoveFlow = observer(function ServerMoveFlow({
  offerCloud,
  startInCloud,
  onStarted,
}: {
  offerCloud: boolean
  startInCloud: boolean
  onStarted: () => void
}) {
  const id = useId()
  const machines = useSettingsMachines()
  const trpc = useSettingsTrpc()
  const candidates = machines.filter((machine) => !machine.hostsServer && !machine.revokedAt)
  const [destination, setDestination] = useState<Destination | null>(
    startInCloud ? { kind: 'hosted' } : null,
  )
  const [publicUrl, setPublicUrl] = useState('')
  const [bindHost, setBindHost] = useState<'127.0.0.1' | '0.0.0.0'>('0.0.0.0')
  const [origin, setOrigin] = useState('')
  const [grant, setGrant] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hosted = destination?.kind === 'hosted'
  const phrase = hosted ? HOSTED_MOVE_CONFIRMATION : SERVER_MOVE_CONFIRMATION
  const ready =
    destination !== null &&
    confirmation === phrase &&
    (hosted ? origin.trim() !== '' && grant.trim() !== '' : publicUrl.trim() !== '')

  const start = async () => {
    if (!destination) return
    setBusy(true)
    setError(null)
    try {
      const result =
        destination.kind === 'hosted'
          ? await startServerMove(trpc, {
              hosted: { origin: origin.trim(), grant: grant.trim() },
              confirmation: HOSTED_MOVE_CONFIRMATION,
            })
          : await startServerMove(trpc, {
              targetMachineId: destination.machineId,
              publicUrl: publicUrl.trim(),
              bindHost,
              confirmation: SERVER_MOVE_CONFIRMATION,
            })
      if (!result.supported) {
        setError('This server cannot move itself.')
        return
      }
      setGrant('')
      onStarted()
    } catch (cause) {
      const message = errorMessage(cause) ?? String(cause)
      const copy = serverMoveErrorCopy(errorCode(cause))
      setError(copy && copy !== message ? `${copy} ${message}` : message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="settings-label">Where to</legend>
        {candidates.map((machine) => (
          <label key={machine.id} className="flex items-center gap-2 settings-prose">
            <input
              type="radio"
              name={`${id}-destination`}
              checked={destination?.kind === 'machine' && destination.machineId === machine.id}
              disabled={busy}
              onChange={() => {
                setDestination({ kind: 'machine', machineId: machine.id })
                setConfirmation('')
              }}
            />
            {machine.name}
            {!machine.online && <span className="settings-micro">(offline)</span>}
          </label>
        ))}
        {!offerCloud && candidates.length === 0 && (
          <p className="settings-prose">
            Add another machine to this workspace before moving the server.
          </p>
        )}
        {offerCloud && (
          <label className="flex items-center gap-2 settings-prose">
            <input
              type="radio"
              name={`${id}-destination`}
              checked={hosted}
              disabled={busy}
              onChange={() => {
                setDestination({ kind: 'hosted' })
                setConfirmation('')
              }}
            />
            Podium Cloud
          </label>
        )}
      </fieldset>

      {destination?.kind === 'machine' && (
        <div className="space-y-2">
          <label className="settings-label block" htmlFor={`${id}-url`}>
            The new server’s web address
          </label>
          <Input
            id={`${id}-url`}
            type="url"
            placeholder="https://podium.example.com"
            value={publicUrl}
            disabled={busy}
            onChange={(event) => setPublicUrl(event.target.value)}
          />
          <label className="flex items-center gap-2 settings-prose">
            <input
              type="checkbox"
              checked={bindHost === '127.0.0.1'}
              disabled={busy}
              onChange={(event) => setBindHost(event.target.checked ? '127.0.0.1' : '0.0.0.0')}
            />
            Listen only on that machine (a tunnel or proxy there serves the address)
          </label>
        </div>
      )}

      {hosted && (
        <div className="space-y-2">
          <label className="settings-label block" htmlFor={`${id}-origin`}>
            Podium Cloud API address
          </label>
          <Input
            id={`${id}-origin`}
            type="url"
            aria-describedby={`${id}-origin-help`}
            placeholder="https://api.example.com"
            value={origin}
            disabled={busy}
            onChange={(event) => setOrigin(event.target.value)}
          />
          <p id={`${id}-origin-help`} className="settings-prose">
            Copy the API address shown beside your import grant. The account page URL won’t work.
          </p>
          <label className="settings-label block" htmlFor={`${id}-grant`}>
            Import grant
          </label>
          <Input
            id={`${id}-grant`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste the grant from your Podium Cloud account page"
            value={grant}
            disabled={busy}
            onChange={(event) => setGrant(event.target.value)}
          />
          <p className="settings-prose">
            Online machines keep their sessions running. Offline machines updated before the move
            follow automatically when they reconnect. Keep the old server online until they do.
            Machines on older versions need to be reconnected by hand.
          </p>
          <p className="settings-prose">
            You become the workspace’s owner there, and the other members get an invitation. Until
            Podium Cloud finishes the import the move can stop and this server serves again.
          </p>
          <p className="settings-prose text-warning" role="note">
            Once Podium Cloud has finished the import there is no way back: this server stops
            serving the workspace, and its address only says where the workspace moved.
          </p>
        </div>
      )}

      {destination && (
        <div className="space-y-2">
          <label className="settings-label block" htmlFor={`${id}-confirm`}>
            Type {phrase} to confirm
          </label>
          <Input
            id={`${id}-confirm`}
            value={confirmation}
            disabled={busy}
            autoComplete="off"
            onChange={(event) => setConfirmation(event.target.value)}
          />
        </div>
      )}

      {error && (
        <p className="settings-prose text-destructive" role="alert">
          {error}
        </p>
      )}
      <Button type="button" disabled={!ready || busy} onClick={() => void start()}>
        {busy ? 'Checking…' : hosted ? 'Move to Podium Cloud' : 'Move the server'}
      </Button>
    </div>
  )
})
