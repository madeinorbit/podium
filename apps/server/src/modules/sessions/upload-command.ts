/**
 * A SHELL IMAGE IS THE MACHINE COMMAND `upload.place` (POD-8063).
 *
 * The request stages `bytes` before its transaction. Creation reads the session and machine
 * rows, never a Session or a terminal, and never checks whether a named machine is online.
 * The command waits up to 30 s to be handed over; the daemon has its own 60 s limit. Its file
 * rows go in every ending transaction, its object after commit. Only metadata is published.
 * Every role loads this kind through ledger-composition.ts, including the worker's expiry.
 */
import { randomUUID } from 'node:crypto'
import { sessionCommandPlaneInputs } from '@podium/commands'
import { asMachineId, asSessionId, type EffectTarget, type MachineId } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { commandReasonText, uploadPlaceStatus } from '@podium/protocol/command-status'
import {
  UPLOAD_PLACE_BYTES_FILE,
  UPLOAD_PLACE_MAX_BYTES,
  UploadPlaceCommandBody,
} from '@podium/protocol/daemon'
import type { z } from 'zod'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { checkMachineUse, ownershipSnapshotFromMachines } from '../../machine-access'
import { isPrivateOwner } from '../../private-resources'
import type { SessionStore } from '../../store'
import { defineCommandKind, type RequestedCommand } from '../machine-commands'
import { NO_TARGET } from '../sync-write/registry'

export const UPLOAD_PLACE_KIND = 'upload.place' as const
export const UPLOAD_PLACE_START_BY_MS = 30_000
export type ShellImageUploadInput = z.infer<typeof sessionCommandPlaneInputs.uploadImage>

const conflict = (message: string): SyncSubmitRefusal => ({ kind: 'conflict', message })

/**
 * The existing fleet default (POD-8028): the first unrevoked, assigned machine with a held
 * link. Both facts come from rows. This selection is only for a request with no session or
 * explicit machine; uploads to a named/session machine have no online check.
 */
export async function defaultUploadMachine(store: SessionStore): Promise<MachineId | undefined> {
  const [machines, links] = await Promise.all([
    store.machines.listMachines(),
    store.machineLinks.machineIds(),
  ])
  const linked = new Set(links)
  return machines.find(
    (machine) =>
      !machine.revokedAt && machine.serviceAssignment.agentExecution && linked.has(machine.id),
  )?.id
}

/** What the adapter asks for; the build checks it again in the creation's transaction. */
export async function uploadPlaceTarget(
  store: SessionStore,
  input: ShellImageUploadInput,
): Promise<EffectTarget | SyncSubmitRefusal> {
  const row = await store.sessions.getSession(input.sessionId)
  if (row !== undefined) return { kind: 'session', id: row.id }
  const machineId = input.machineId ?? (await defaultUploadMachine(store))
  return machineId === undefined
    ? conflict('No assigned and available machine; the image was not uploaded.')
    : { kind: 'machine', id: machineId }
}

async function mayUse(
  store: SessionStore,
  principal: CommandPrincipal,
  machineId: MachineId,
): Promise<boolean> {
  const ownership = await ownershipSnapshotFromMachines({
    ownershipRows: async () => await store.machines.listMachines(),
    grantsForMachines: async (ids) => await store.grants.listForResources('machine', ids),
  })
  return checkMachineUse(principal, machineId, ownership) === undefined
}

/** The bytes only exist in the staged file, never in the command's body or record. */
export function stageShellImage(
  input: ShellImageUploadInput,
): Readonly<Record<string, Uint8Array>> | SyncSubmitRefusal {
  const bytes = Buffer.from(input.dataBase64, 'base64')
  if (bytes.byteLength > UPLOAD_PLACE_MAX_BYTES) {
    return {
      kind: 'invalid',
      details: ['input.dataBase64'],
      message: commandReasonText(uploadPlaceStatus, 'too-large'),
    }
  }
  return { [UPLOAD_PLACE_BYTES_FILE]: bytes }
}

async function buildUpload(
  store: SessionStore,
  input: ShellImageUploadInput,
  target: EffectTarget,
  principal: CommandPrincipal,
  size: number,
): Promise<RequestedCommand<UploadPlaceCommandBody> | SyncSubmitRefusal> {
  if (onBehalfOfUser(principal) === null) return conflict('no-accountable-member')
  const row = await store.sessions.getSession(input.sessionId)
  let machineId: MachineId
  if (row !== undefined) {
    if (
      target.kind !== 'session' ||
      target.id !== row.id ||
      !isPrivateOwner(onBehalfOfUser(principal), row.ownerUserId)
    )
      return { kind: 'target-not-found' }
    if (row.handoffTargetMachineId)
      return conflict(commandReasonText(uploadPlaceStatus, 'handoff-open')!)
    if (row.agentKind !== 'shell')
      return conflict('Only shell attachments use this upload command.')
    machineId = row.machineId
    if (!(await mayUse(store, principal, machineId))) return { kind: 'unauthorized' }
  } else {
    const selected = input.machineId ?? (await defaultUploadMachine(store))
    if (target.kind !== 'machine' || selected === undefined || selected !== target.id)
      return { kind: 'target-not-found' }
    machineId = selected
    // Keep the shipped no-session/default creation rule: it has no machine-use check.
    // An explicitly selected machine still needs use. The framework's unconditional
    // onBehalfOf at hand-over is the remaining default-exception gap recorded for POD-7368.
    if (input.machineId !== undefined && !(await mayUse(store, principal, machineId)))
      return { kind: 'unauthorized' }
  }
  return {
    machineId,
    // Only uploads of the same session must run in order; no other operation is excluded.
    partition: `upload:${row?.id ?? machineId}`,
    body: {
      ...(row === undefined ? {} : { sessionId: row.id }),
      filename: input.filename,
      mimeType: input.mimeType,
      size,
      fileId: randomUUID(),
    },
    startBy: Date.now() + UPLOAD_PLACE_START_BY_MS,
  }
}

defineCommandKind<UploadPlaceCommandBody>({
  kind: UPLOAD_PLACE_KIND,
  schema: UploadPlaceCommandBody,
  recheck: 'use',
  files: {
    in: {
      [UPLOAD_PLACE_BYTES_FILE]: { maxBytes: UPLOAD_PLACE_MAX_BYTES, removeAt: 'command-end' },
    },
  },
  status: {
    view: uploadPlaceStatus,
    about: (body, machineId): EffectTarget =>
      body.sessionId === undefined
        ? { kind: 'machine', id: machineId }
        : { kind: 'session', id: body.sessionId },
    request: {
      input: sessionCommandPlaneInputs.uploadImage,
      allowed: async (target, principal, { store }) => {
        if (onBehalfOfUser(principal) === null) return undefined
        if (target.kind === 'session') {
          const row = await store.sessions.getSession(asSessionId(target.id))
          return isPrivateOwner(onBehalfOfUser(principal), row?.ownerUserId) ? NO_TARGET : undefined
        }
        if (target.kind !== 'machine') return undefined
        const machineId = asMachineId(target.id)
        // build enforces use for explicit targets; a default request retains its old exception.
        return (await mayUse(store, principal, machineId)) ||
          (await defaultUploadMachine(store)) === machineId
          ? NO_TARGET
          : undefined
      },
      stage: stageShellImage,
      build: async (input: ShellImageUploadInput, target, principal, { store, staged }) => {
        const bytes = staged[UPLOAD_PLACE_BYTES_FILE]
        if (bytes === undefined) throw new Error('upload.place: bytes were not staged')
        return await buildUpload(store, input, target, principal, bytes.size)
      },
    },
  },
})
