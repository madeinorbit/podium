/** One versioned object per member in workspace file storage. The workspace
 * vault binds it to that member and version. No storage I/O in a transaction. */
import { createHash, randomUUID } from 'node:crypto'
import { asMachineId, asUserId, type MachineId, type UserId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K, type SandboxSetupBundle } from '@podium/protocol'
import { envelopeOf } from '@podium/runtime/vault-envelope'
import type { SessionStore } from '../../store'
import type { SandboxSetupRef } from '../../store/settings'
import { deleteBlobsLater } from '../files/delete-blobs-later'
import { fileJobStorage } from '../files/job-storage'
import { putUpload, storedByteUploads } from '../files/stored-bytes'
import { type JobKinds, type JobOutcome, type JobRunContext, jobKinds } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { SETUP_INSTALL, SETUP_REFRESH, setupEnabled, setupKey } from './sandbox-setup'
import { binding, readSandboxSetup } from './sandbox-setup-storage'
import './login-queries'

type Run = JobRunContext<undefined>
type Queries = NonNullable<Run['machineQueries']>
const WEEK = 7 * 24 * 60 * 60_000

// An opt-in or a connection can take one snapshot before the first sandbox,
// so the computer can go offline. Only poll while this member has a sandbox
// or had one within seven days of the next check. No workspace-wide timer.
async function nextRefresh(store: SessionStore, owner: UserId): Promise<JobOutcome> {
  const at = Date.now() + 5 * 60_000
  return (await store.cloudMachines.hasRecentSandbox(owner, new Date(at - WEEK).toISOString()))
    ? { again: { at } }
    : 'done'
}

async function ownMachine(store: SessionStore, id: MachineId, owner: UserId) {
  const machine = await store.machines.getMachine(id)
  return machine && !machine.revokedAt && (await store.machines.custodian(id)) === owner
}

/** Prefer the last source while connected. An empty second computer cannot
 * erase a laptop's offline bundle. There is only one home snapshot, never a
 * mix of settings from unrelated installations. */
async function collect(
  store: SessionStore,
  queries: Queries,
  owner: UserId,
  prior: SandboxSetupRef,
) {
  const custody = await store.machines.custodyMachineIds(owner)
  const clouds = new Set(
    (await store.cloudMachines.ofMachines(custody)).map((row) => row.machineId),
  )
  const connected = new Set(await store.machineLinks.machineIds())
  const previous = prior.saved
  const sources = custody.filter((id) => !clouds.has(id) && connected.has(id))
  sources.sort((a, b) => Number(b === previous?.source) - Number(a === previous?.source))
  let empty: { source: MachineId; bundle: SandboxSetupBundle } | undefined
  for (const source of sources.slice(0, 4)) {
    if (!(await ownMachine(store, source, owner)) || !(await setupEnabled(store, owner))) continue
    const known = previous && store.vault.canOpen(previous.keyId) ? previous.digest : undefined
    try {
      const { bundle } = await queries.ask(K.sandboxSetupExport, source, known ? { known } : {})
      if (!bundle) {
        if (previous?.hasFiles) return
        continue
      }
      if (bundle.files.length) return { source, bundle }
      if (!previous?.hasFiles || source === previous.source) empty ??= { source, bundle }
    } catch {
      /* Older or disconnected daemon. Try the next machine. */
    }
  }
  return empty
}

async function refresh(ctx: Run, store: SessionStore, queries: Queries) {
  const owner = asUserId(ctx.key)
  if (!(await setupEnabled(store, owner))) return 'done' as const
  const before = await store.settings.sandboxSetup(owner)
  const copy = await collect(store, queries, owner, before)
  if (!copy) return await nextRefresh(store, owner)
  const { source, bundle } = copy
  const text = JSON.stringify(bundle)
  const digest = createHash('sha256').update(text).digest('hex')
  if (before.saved?.digest === digest && store.vault.canOpen(before.saved.keyId))
    return await nextRefresh(store, owner)
  const version = before.version + 1
  const storage = fileJobStorage(store.database)
  return await storage.fence.runWriter(async () => {
    const files = storage.files.forWorkspace(store.workspaceId)
    const bytes = Buffer.from(text)
    try {
      const sealed = await store.vault.seal(binding(owner, version), bytes)
      const id = randomUUID()
      const key = setupKey(id)
      // A crash between storage and publication must not strand an encrypted
      // blob (or its byte reservation). Cancel this deletion only in the same
      // transaction that makes the new object visible.
      const requestedAt = Date.now()
      const dueAt = requestedAt + 86_400_000
      await ctx.checkpoint(() =>
        deleteBlobsLater(store, store.workspaceId, [key], { delayDays: 1, now: () => requestedAt }),
      )
      ctx.signal.throwIfAborted()
      await putUpload(
        files,
        storedByteUploads(store.workspaceId, store.database.workspaceLifecycle),
        key,
        Buffer.from(envelopeOf(sealed)),
        { ifAbsent: true },
      )
      const next = await nextRefresh(store, owner)
      return await ctx.commit(async () => {
        const current = await store.settings.sandboxSetup(owner)
        if (
          Date.now() >= dueAt ||
          current.version !== before.version ||
          !(await setupEnabled(store, owner)) ||
          !(await ownMachine(store, source, owner)) ||
          (await store.cloudMachines.get(source))
        )
          return
        await store.vault.assertCurrentKey(sealed.keyId)
        await store.blobDeletions.remove([{ key, isPrefix: false, requestedAt, dueAt }])
        await store.settings.saveSandboxSetup(owner, {
          version,
          saved: { source, id, digest, keyId: sealed.keyId, hasFiles: bundle.files.length > 0 },
        })
        if (before.saved)
          await deleteBlobsLater(store, store.workspaceId, [setupKey(before.saved.id)])
        const online = new Set(await store.machineLinks.machineIds())
        const targets = await store.cloudMachines.ofMachines(
          await store.machines.custodyMachineIds(owner),
        )
        for (const target of targets) {
          if (
            target.purpose === 'sandbox' &&
            target.createdByUserId === owner &&
            online.has(target.machineId)
          ) {
            await scheduleJob(store.database, SETUP_INSTALL, {
              workspaceId: store.workspaceId,
              key: target.machineId,
              payload: undefined,
            })
          }
        }
      }, next)
    } finally {
      bytes.fill(0)
    }
  })
}

async function targetOwner(store: SessionStore, machine: MachineId) {
  const cloud = await store.cloudMachines.get(machine)
  if (
    cloud?.purpose !== 'sandbox' ||
    cloud.powerDesired !== 'awake' ||
    !(await store.machineLinks.of(machine))
  )
    return
  const owner = cloud.createdByUserId
  if ((await ownMachine(store, machine, owner)) && (await setupEnabled(store, owner))) return owner
}

async function install(ctx: Run, store: SessionStore, queries: Queries) {
  const target = asMachineId(ctx.key)
  const owner = await targetOwner(store, target)
  if (!owner) return
  const ref = await store.settings.sandboxSetup(owner)
  if (!ref.saved) return
  const version = ref.version
  const current = await queries.ask(K.sandboxSetupInstall, target, { version })
  if (current.version >= version) return
  const bundle = await readSandboxSetup(store, owner, ref)
  if (
    !bundle ||
    (await targetOwner(store, target)) !== owner ||
    (await store.settings.sandboxSetup(owner)).version !== version
  )
    return
  ctx.signal.throwIfAborted()
  await queries.ask(K.sandboxSetupInstall, target, { version, bundle })
}

export function defineSandboxSetupJobs(registry: JobKinds = jobKinds) {
  registry.define({
    ...SETUP_REFRESH,
    maxItems: 4,
    holdMs: 90_000,
    keepHoldAtStop: true,
    run: async (ctx) => {
      if (!ctx.store || !ctx.machineQueries) throw new Error('Missing setup services')
      try {
        return await refresh(ctx, ctx.store, ctx.machineQueries)
      } catch {
        // Neither a parser error nor a remote refusal may put private text in a job row.
        throw new Error('Personal setup could not be saved')
      }
    },
  })
  registry.define({
    ...SETUP_INSTALL,
    maxItems: 1,
    holdMs: 45_000,
    keepHoldAtStop: true,
    run: async (ctx) => {
      if (!ctx.store || !ctx.machineQueries) throw new Error('Missing setup services')
      try {
        await install(ctx, ctx.store, ctx.machineQueries)
      } catch {
        throw new Error('Personal setup could not be installed')
      }
      return 'done'
    },
  })
}
defineSandboxSetupJobs()
