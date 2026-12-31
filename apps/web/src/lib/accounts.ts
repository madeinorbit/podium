/** Cookie, metadata, and IndexedDB adapters for the shared accounts layer. */
import {
  browserProfileMetadataStorage,
  cookieCredentials,
  createAccountEraser,
  createAuthClient,
  createSingleServerAccounts,
  eraseAccountData,
  isHostedReplica,
  rememberSignedInReplica,
  savedProfilesStillHold,
  signedInReplicas,
} from '@podium/client-core/accounts'
import {
  inspectPrincipalNamespaces,
  parseReplicaNamespaceKey,
  retainReplicaEntity,
} from '@podium/client-core/replica'
import { browserPageTransactions } from '@podium/sync/adapters/browser'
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
    pageTransactions: browserPageTransactions(),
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

const instances = new Map<string, ReturnType<typeof openAccounts>>()
export function webAccounts(httpOrigin: string) {
  httpOrigin ||= globalThis.location.origin
  const selected = new URLSearchParams(globalThis.location?.search).get('workspaceId')
  const scope = JSON.stringify([httpOrigin, selected ?? currentWorkspaceSlug() ?? ''])
  let accounts = instances.get(scope)
  if (!accounts) {
    accounts = openAccounts(httpOrigin, `podium.accounts.web.${encodeURIComponent(scope)}`)
    instances.set(scope, accounts)
  }
  return accounts
}

function openAccounts(httpOrigin: string, metadataPrefix: string) {
  const accounts = createSingleServerAccounts({
    httpOrigin,
    metadataPrefix,
    storage: browserProfileMetadataStorage,
    erasePrincipal: webAccountEraser.erase,
  })
  return {
    ...accounts,
    recordPrincipal: async (...args: Parameters<typeof accounts.recordPrincipal>) => {
      const recorded = await accounts.recordPrincipal(...args)
      if (recorded) rememberSignedInReplica(args[0])
      return recorded
    },
  }
}

/**
 * THE REPLICAS THIS PAGE MAY OPEN WITHOUT A NETWORK (POD-9215).
 *
 * A self-hosted server has one workspace and no name for it in the address:
 * every replica held for it counts. On Podium Cloud one browser holds a replica
 * per workspace, so two more things must hold. The address names the workspace:
 * the account this page's address last opened (the metadata of `webAccounts`)
 * is the replica's. And its person is still signed in on this browser
 * (client-core `hosted-sign-in-record.ts`).
 *
 * Throws where storage is unreadable; the callers decide what that means.
 */
export function heldReplicas(httpOrigin: string): readonly string[] {
  const storage = globalThis.localStorage
  const opened = storage.getItem(webAccounts(httpOrigin).profilesKey)
  const signedIn = signedInReplicas()
  return inspectPrincipalNamespaces({
    storage,
    enumerateKeys: () => Object.keys(storage),
    basePrefix: KERNEL_SIDE_CACHE_PREFIX,
  }).filter((principal) => {
    if (!isHostedReplica(principal)) return true
    const identity = parseReplicaNamespaceKey(principal)
    return (
      identity !== undefined &&
      signedIn.includes(principal) &&
      savedProfilesStillHold(opened, identity)
    )
  })
}
