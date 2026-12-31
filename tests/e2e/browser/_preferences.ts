import { HttpBootstrapSource } from '@podium/client-core/sync-stream'
import type { makeTrpc } from '../../../apps/web/src/app/trpc'
import { RELAY } from './_harness'

type Trpc = ReturnType<typeof makeTrpc>
type Values = Readonly<Record<string, unknown>>
type Change = { entity: string; id: string; op: string; value?: Record<string, unknown> }
interface SyncApi {
  sync: {
    submit: { mutate(input: unknown): Promise<{ outcome: string }> }
  }
}
const sync = (trpc: Trpc) => (trpc as unknown as SyncApi).sync

/** Read the two preference collections through the client's current transport. */
async function records(): Promise<Change[]> {
  const source = new HttpBootstrapSource({
    origin: RELAY.replace(/^ws/, 'http'),
    clientType: 'browser',
    streamingFetch: { fetch },
  })
  const latest = new Map<string, Change>()
  for await (const chunk of source.collections([
    { collection: 'userPreferences.all', args: {}, part: 'main' },
    { collection: 'instancePreferences.all', args: {}, part: 'main' },
  ])) {
    for (const change of chunk.changes) {
      if (change.op !== 'upsert') continue
      latest.set(`${change.entity}\n${change.entityId}`, {
        entity: change.entity,
        id: change.entityId,
        op: change.op,
        value: change.payload as Record<string, unknown> | undefined,
      })
    }
  }
  return [...latest.values()].filter((change) => change.op === 'upsert')
}

/** My personal settings record: the one `userPreferences` row I can see. */
export async function myPreferences(): Promise<Change> {
  const mine = (await records()).filter((change) => change.entity === 'userPreferences')
  const [only] = mine
  if (mine.length !== 1 || only === undefined) {
    throw new Error(`expected my one settings record, saw ${mine.length}`)
  }
  return only
}

/** The instance settings record, flat by leaf path. */
export async function instancePreferences(): Promise<Record<string, unknown>> {
  const record = (await records()).find((change) => change.entity === 'instancePreferences')
  if (!record?.value) throw new Error('the instance settings record is not on the log')
  return record.value
}

/** A record edit on sync.submit, as the outbox drain sends it: `null` resets a leaf. */
export async function edit(trpc: Trpc, command: string, id: string, values: Values): Promise<void> {
  const patch: Record<string, unknown> = {}
  const unset: string[] = []
  for (const [path, value] of Object.entries(values)) {
    if (value === null && command === 'records.userPreferences.edit') unset.push(path)
    else patch[path] = value
  }
  const reply = await sync(trpc).submit.mutate({
    mutationId: crypto.randomUUID(),
    command,
    version: 1,
    input: { id, patch, ...(unset.length > 0 ? { unset } : {}) },
  })
  if (reply.outcome !== 'applied') throw new Error(`${command} refused: ${JSON.stringify(reply)}`)
}

/** Seed my personal settings (the `userPreferences` record). */
export async function setMyPreferences(trpc: Trpc, values: Values): Promise<void> {
  const response = await fetch(`${RELAY.replace(/^ws/, 'http')}/auth/status`)
  const identity = (await response.json()) as { userId?: string }
  if (!response.ok || !identity.userId) throw new Error('the harness caller is not signed in')
  await edit(trpc, 'records.userPreferences.edit', identity.userId, values)
}
