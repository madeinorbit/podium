/** Cookie, metadata, and IndexedDB adapters for the shared accounts layer. */
import {
  browserProfileMetadataStorage,
  cookieCredentials,
  createAccountEraser,
  createAuthClient,
  createSingleServerAccounts,
  eraseAccountData,
} from '@podium/client-core/accounts'
import { retainReplicaEntity } from '@podium/client-core/replica'
import { type IdbFactoryLike, IndexedDbSyncStore } from '@podium/sync/adapters/indexeddb'
import {
  eraseTranscriptDatabase,
  KERNEL_REPLICA_DB,
  KERNEL_SIDE_CACHE_PREFIX,
} from './kernelReplica'
import { currentWorkspaceSlug, webWorkspace } from './workspace-request'

export const webAuth = createAuthClient({
  credentials: cookieCredentials,
  fetch: (input, init) =>
    String(input).includes('/platform/')
      ? fetch(input, init)
      : webWorkspace.observe(fetch(input, init)),
  // The shared client already selects the workspace for /auth/*, and leaves platform options unbound.
  validateProbeEnvelope: false,
  deferMembershipOptions: true,
  timeoutMs: null,
  loginRefusalMessage: (status) =>
    status === 429
      ? 'too many attempts — wait a moment, then try again'
      : 'incorrect email or password — try again',
})

export const webAccountEraser = createAccountEraser(async (principal) => {
  const store = await IndexedDbSyncStore.open({
    factory: globalThis.indexedDB as unknown as IdbFactoryLike,
    databaseName: KERNEL_REPLICA_DB,
    retainEntity: retainReplicaEntity,
    onDegraded: () => {},
  })
  try {
    if (store.durability() !== 'durable') throw new Error('private replica storage is unavailable')
    await eraseAccountData({
      principal,
      storage: globalThis.localStorage,
      basePrefix: KERNEL_SIDE_CACHE_PREFIX,
      enumerateKeys: () => Object.keys(globalThis.localStorage),
      eraseEntities: (key) => store.erasePrincipal(key),
    })
    await eraseTranscriptDatabase(principal)
  } finally {
    store.close()
  }
})

const instances = new Map<string, ReturnType<typeof createSingleServerAccounts>>()
export function webAccounts(httpOrigin: string) {
  httpOrigin ||= globalThis.location.origin
  const selected = new URLSearchParams(globalThis.location?.search).get('workspaceId')
  const scope = JSON.stringify([httpOrigin, selected ?? currentWorkspaceSlug() ?? ''])
  let accounts = instances.get(scope)
  if (!accounts) {
    accounts = createSingleServerAccounts({
      httpOrigin,
      metadataPrefix: `podium.accounts.web.${encodeURIComponent(scope)}`,
      storage: browserProfileMetadataStorage,
      erasePrincipal: webAccountEraser.erase,
    })
    instances.set(scope, accounts)
  }
  return accounts
}
