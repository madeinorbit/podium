/**
 * SEALING THE STORED SECRETS STILL IN PLAIN TEXT, AS A JOB (POD-8454).
 *
 * Every row of `workspace_secrets` and `server_secrets` a server reads back is sealed by the
 * vault. A row written before its key was sealed (an upgraded database, a key minted on the
 * migration connection before any vault is open) is sealed in place by the job
 * `secrets.seal`, on the background worker, never inside a request:
 *
 *  - a workspace's row (key `''`, the workspace's scope): its store's vault seals the
 *    workspace's rows, scheduled when a writer opens the workspace and finds one in plain text;
 *  - the install's row (install scope): the install vault seals `server_secrets`, scheduled when
 *    a writer opens the database and finds one in plain text.
 *
 * NOT RECURRING: a run seals what it finds and ends. Safe to repeat: a sealed row is skipped,
 * and a row is replaced only while it still holds the plain value read.
 * Hosted has no legacy plaintext: its scan leaves invalid rows untouched and warns with their
 * key names. Hosted readers refuse those values, and fresh keys are written sealed.
 *
 * A leaf module: the store schedules the kind without loading its handler.
 */
import { NO_PAYLOAD } from '../jobs/kinds'

export const SECRETS_SEAL = {
  kind: 'secrets.seal',
  lane: 'worker',
  payload: NO_PAYLOAD,
} as const
