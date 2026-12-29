/**
 * Every job kind the server defines (POD-7291): importing a kind's module declares it with
 * `jobKinds`. A process that runs jobs loads this first, so its runner knows every kind its
 * build knows. A new kind's module goes here.
 */
import type { PodiumConfig } from '@podium/runtime/config'
import { jobKinds } from './kinds'

export async function loadServerJobKinds(config?: Pick<PodiumConfig, 'usage'>): Promise<void> {
  const { defineUsageMeasureJob } = await import('../usage/measure-job')
  if (!jobKinds.get('usage.measure')) defineUsageMeasureJob(jobKinds, config?.usage)
  await import('../housekeeping/jobs')
  await import('../machine-commands/sweep-job-kinds')
  await import('../members/access-follow-up-job')
  await import('../notify/attention-push-job')
  await import('../notify/mail-job')
  await import('../machines/diagnostic-job')

  // Deadline maintenance (POD-7295).
  await import('../credentials/expiry-job')
  await import('../files/cleanup-jobs')
  await import('../files/blob-deletion-job')
  await import('../files/upload-move-job')
  // A quiet session's conversation items move to pack files (POD-9058).
  await import('../sessions/chat-pack-job')
  await import('../../identity/expiry-job')
  await import('../limits/expiry-job')
  // Machine pairing codes (POD-7998).
  await import('../machines/pairing-code-expiry-job')
  // ChatGPT sign-in attempts (POD-7999).
  await import('../credentials/chatgpt-plan/attempt-expiry-job')
  // Sign-in attempts on a machine: their deadline and their deletion (POD-8117).
  await import('../credentials/sign-in-expire-job')
  // ChatGPT sign-in renewal, one call at a time per sign-in (POD-8106).
  await import('../credentials/chatgpt-plan/renew-job')
  // Copying a ticked login to another of its owner's machines (POD-8027).
  await import('../machines/login-copy-job')
  // A member's login in their cloud sandbox, and its renewal (POD-9336).
  await import('../machines/sandbox-login-job')
  await import('../machines/sandbox-setup-job')
  // A machine leaves the workspace once its uninstall succeeded (POD-8116).
  await import('../fleet/revoke-after-uninstall-job')
  // A separate identity database's changes and deadlines, lane `identity` (POD-7947).
  await import('../../identity/identity-changes')

  await import('../quota-history/prune-job')

  // Queued input retry (POD-7916).
  await import('../sessions/queued-input-job')
  // The copy of finished items still only in the event log into `chat_items` (POD-9054).
  await import('../sessions/chat-copy-job')
  // Older chats whose file is gone from the machine, filled from the server's raw copy (POD-9204).
  await import('../chat-history/from-copy-job')

  // A merged issue's close (POD-8067).
  await import('../issues/finish-landing-job')

  // Message delivery (POD-7917).
  await import('../messages/delivery-job')

  // An assistant's connection ended: the platform deletes its tokens (POD-9275).
  await import('../assistant-connections/ended-job')
  // What an assistant may no longer send is taken back from the machines (POD-9278).
  await import('../assistant-connections/recheck-job')
  // An assistant is told about a task it started (POD-9406).
  await import('../assistant-connections/notify-job')
  // Tasks under an assistant's old home issue go to their own projects, once (POD-9313).
  await import('../assistant-connections/legacy-home-job')

  // A canceled operation's cleanup retry (POD-8127).
  await import('../operations/cleanup-job')

  // Sealing stored secrets still in plain text (POD-8454).
  await import('../credentials/secrets-seal-job')
  await import('../credentials/vault-rewrap-job')

  // A deleted workspace's purge and, a retention window later, its files (POD-8495).
  await import('../workspace-purge/purge-job')
  // A hosted import of a moved workspace (POD-9040): `workspace-import.run`.
  await import('../workspace-import/job')

  // Cloud machines (POD-8516): `cloud-machine-create`, `cloud-machine-wake`,
  // `cloud-machine-sleep`, `cloud-machine-delete` and the recurring `cloud-machine-reconcile`.
  await import('../cloud/jobs')
  // An agent's own branch arrived: the person and the agent that asked are told (POD-9345).
  await import('../cloud/agent-branches-told')
  // Who still uses a sandbox, and the word that a deleted one came back (POD-9333).
  await import('../cloud/end')
  await import('../cloud/return-told')
}
