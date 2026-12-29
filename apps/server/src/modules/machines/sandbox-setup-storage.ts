import type { UserId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import { parseEnvelope } from '@podium/runtime/vault-envelope'
import type { SessionStore } from '../../store'
import type { SandboxSetupRef } from '../../store/settings'
import { fileJobStorage } from '../files/job-storage'
import { setupEnabled, setupKey } from './sandbox-setup'

export const binding = (owner: UserId, version: number) => ({
  type: 'sandbox-setup',
  credentialId: owner,
  version,
})

export async function readSandboxSetup(store: SessionStore, owner: UserId, ref: SandboxSetupRef) {
  if (!ref.saved) return
  const files = fileJobStorage(store.database).files.forWorkspace(store.workspaceId)
  const stored = await files.get(setupKey(ref.saved.id))
  if (!stored) throw new Error('Personal setup is unavailable')
  const sealed = parseEnvelope(await new Response(stored.body).text())
  if (!sealed || sealed.keyId !== ref.saved.keyId) throw new Error('Invalid personal setup')
  await store.vault.refreshForKey(sealed.keyId)
  await store.vault.assertCurrentKey(sealed.keyId)
  const bytes = store.vault.open(binding(owner, ref.version), sealed)
  try {
    return K.sandboxSetupExport.answer.parse({ bundle: JSON.parse(bytes.toString('utf8')) }).bundle
  } finally {
    bytes.fill(0)
  }
}

/** The member sees names and omission reasons only. No raw file or MCP URL on the client. */
export async function sandboxSetupReport(store: SessionStore, owner: UserId) {
  if (!(await setupEnabled(store, owner))) return null
  const ref = await store.settings.sandboxSetup(owner)
  if (!ref.saved) return null
  const bundle = await readSandboxSetup(store, owner, ref)
  if (!bundle || !(await setupEnabled(store, owner))) return null
  return {
    version: ref.version,
    files: bundle.files.map((file) => file.path),
    servers: bundle.servers,
    omitted: bundle.omitted,
  }
}
