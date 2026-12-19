/**
 * THE SEALED COLUMNS A WORKSPACE PACKAGE CARRIES (POD-9145; docs/design/workspace-package.md,
 * "Sealed values").
 *
 * A workspace's secrets are sealed under its vault data key with the workspace id in the
 * authenticated data (`@podium/runtime/vault-envelope`, the workspace-bound form). The data key
 * travels beside the package; the id does not: a move to the hosted service imports the
 * self-hosted `local` as a `ws_` id, and a move back the other way. So the importer OPENS every
 * sealed value with the handed key under the SOURCE id (the manifest's) and SEALS it again under
 * the TARGET id, in memory, in the part's own step, before the row is written. The opener never
 * accepts another id: every self-hosted workspace is `local`, so accepting the source's id would
 * give every moved workspace the same binding.
 *
 *   - REPEATABLE: a value that already opens under the target's binding is left as it is (a move
 *     that keeps its id, the server move to a machine, re-seals nothing).
 *   - FAIL CLOSED: a value that opens under neither stops the import, naming the table and the
 *     column, never the value; nothing is skipped or written unopened.
 *   - VERIFIED: sealed bytes cannot be compared between source and target any more, so each
 *     value's KEYED DIGEST (HMAC under a key derived from the data key, over the table, the row's
 *     key and the opened value) is summed per table as the value is opened from the verified
 *     source bytes, and again as every stored value is opened under the target's binding before
 *     the workspace opens: the two sums must be equal. The sums and counts are all that is kept;
 *     no secret reaches a row, a refusal or a log.
 *
 * {@link SEALED_COLUMNS} names every sealed column of the package. A value sealed under the
 * workspace's data key in any other column refuses the import ({@link unclassedSealedColumn}),
 * and `tables.test.ts` holds every column whose name says it is sealed to this list or to
 * {@link NOT_VAULT_SEALED}, so a new secret column cannot be forgotten.
 */

import { createHmac } from 'node:crypto'
import {
  ENVELOPE_PREFIX,
  envelopeOf,
  openWithDataKey,
  parseEnvelope,
  type SealedSecret,
  type SecretBinding,
  sealWithDataKey,
  serverSecretBinding,
  vaultDataKeyId,
} from '@podium/runtime/vault-envelope'
import type { WorkspaceTableName } from '../../store/workspace-manifest'
import { tablePlan } from '../../store/workspace-package'
import { attemptBinding } from '../credentials/chatgpt-plan/attempt-binding'
import { type Carried, TableDigest, WorkspacePackageRefusal } from './format'

/** A sealed value's binding without its workspace: the import adds the source's or the target's. */
type RowBinding = Omit<SecretBinding, 'workspaceId'>

/** What a binding may read besides the row: a credential's type (`credentials.type`). */
export interface SealedLookups {
  credentialType(credentialId: string): string | undefined
}

/** How one table holds its sealed value. */
export type SealedColumnRule =
  /** One text column holding the whole envelope (`vault:v1:<key id>:<nonce>:<ciphertext>`). */
  | {
      readonly form: 'envelope'
      readonly column: string
      readonly binding: (row: RowOf) => RowBinding
    }
  /** Three columns: ciphertext and nonce (base64 text or bytes) and the data key's id. */
  | {
      readonly form: 'parts'
      readonly ciphertext: string
      readonly nonce: string
      readonly keyId: string
      /** `base64`: text columns; `bytes`: binary columns, carried as hex. */
      readonly encoding: 'base64' | 'bytes'
      /** All three null is a row without a sealed value (a finished sign-in attempt). */
      readonly nullable: boolean
      readonly binding: (row: RowOf, lookups: SealedLookups) => RowBinding | undefined
    }

/** A row's carried value by column name. */
export type RowOf = (column: string) => Carried

/** EVERY SEALED COLUMN of a workspace package, by table. */
export const SEALED_COLUMNS: Readonly<Partial<Record<WorkspaceTableName, SealedColumnRule>>> = {
  // The settings secrets, the fingerprint key, the session tool token key (POD-7776) and the
  // machine upload token key (POD-9060): `ServerSecretsRepository`, bound to the key name.
  workspace_secrets: {
    form: 'envelope',
    column: 'value',
    binding: (row) => serverSecretBinding(String(row('key'))),
  },
  // Agent logins and API keys: `modules/credentials/vault.ts`, bound to the credential's id,
  // type and version.
  credential_secrets: {
    form: 'parts',
    ciphertext: 'ciphertext',
    nonce: 'nonce',
    keyId: 'key_id',
    encoding: 'base64',
    nullable: false,
    binding: (row, lookups) => {
      const credentialId = String(row('credential_id'))
      const type = lookups.credentialType(credentialId)
      if (type === undefined) return undefined
      return { credentialId, type, version: Number(row('version')) }
    },
  },
  // A ChatGPT sign-in's `{ nonce, verifier }` (POD-7999), bound to the attempt id.
  chatgpt_sign_in_attempts: {
    form: 'parts',
    ciphertext: 'sealed_ciphertext',
    nonce: 'sealed_nonce',
    keyId: 'sealed_key_id',
    encoding: 'bytes',
    nullable: true,
    binding: (row) => attemptBinding(String(row('id'))),
  },
}

/**
 * Columns whose names say "sealed" that the workspace vault does not seal, with why: they travel
 * as they are. `tables.test.ts` holds every such name to this list or to {@link SEALED_COLUMNS}.
 */
export const NOT_VAULT_SEALED: Readonly<Record<string, string>> = {
  'carried_sign_ins.sealed':
    'sealed with a key derived from the old sign-in token, which no database holds; it does not name the workspace and opens wherever it is (LEGACY carry-over, ten minutes)',
}

/** The columns of a rule. */
export function sealedColumnsOf(rule: SealedColumnRule): readonly string[] {
  return rule.form === 'envelope' ? [rule.column] : [rule.ciphertext, rule.nonce, rule.keyId]
}

/** The column a refusal names: the envelope, or the ciphertext of the three. */
const namedColumn = (rule: SealedColumnRule) =>
  rule.form === 'envelope' ? rule.column : rule.ciphertext

function decode(value: Carried, encoding: 'base64' | 'bytes'): Buffer {
  return Buffer.from(String(value), encoding === 'base64' ? 'base64' : 'hex')
}

function encode(bytes: Buffer, encoding: 'base64' | 'bytes'): Carried {
  return bytes.toString(encoding === 'base64' ? 'base64' : 'hex')
}

/** The key the keyed digests are taken under: derived from the data key, never stored. */
export function sealedDigestKey(dataKey: Buffer): Buffer {
  return createHmac('sha256', dataKey).update('podium.workspace-package.sealed-digest.v1').digest()
}

/** One value's keyed digest: the table, the row's key and the opened value. */
function keyedDigest(
  digestKey: Buffer,
  table: string,
  rowKey: readonly Carried[],
  plaintext: Buffer,
): string {
  return createHmac('sha256', digestKey)
    .update(`${table}\0${JSON.stringify(rowKey)}\0`, 'utf8')
    .update(plaintext)
    .digest('hex')
}

/** What every sealed value of one import is opened and sealed with. */
export interface ResealContext {
  /** The handed data key; null when the source had no vault. SECRET. */
  readonly dataKey: Buffer | null
  /** The key {@link sealedDigestKey} derives from it. */
  readonly digestKey: Buffer | null
  /** The manifest's workspace id: the binding the package's values were sealed under. */
  readonly source: string
  /** The workspace id the import writes. */
  readonly target: string
  readonly lookups: SealedLookups
}

/** The sealed value a row holds, or undefined for a row without one. */
function sealedOf(table: string, rule: SealedColumnRule, row: RowOf): SealedSecret | undefined {
  if (rule.form === 'envelope') {
    const value = row(rule.column)
    const sealed = typeof value === 'string' ? parseEnvelope(value) : undefined
    if (sealed === undefined) {
      throw new WorkspacePackageRefusal(
        'sealed',
        `a row of ${table}.${rule.column} holds a value that is not sealed; every value there must be a vault envelope`,
      )
    }
    return sealed
  }
  const parts = [row(rule.ciphertext), row(rule.nonce), row(rule.keyId)]
  if (rule.nullable && parts.every((part) => part === null)) return undefined
  if (parts.some((part) => part === null || part === '')) {
    throw new WorkspacePackageRefusal(
      'sealed',
      `a row of ${table}.${rule.ciphertext} holds part of a sealed value`,
    )
  }
  return {
    ciphertext: decode(parts[0] as Carried, rule.encoding),
    nonce: decode(parts[1] as Carried, rule.encoding),
    keyId: String(parts[2]),
  }
}

/** Write `sealed` into the row's columns, in place. */
function writeSealed(
  rule: SealedColumnRule,
  columns: readonly string[],
  values: Carried[],
  sealed: SealedSecret,
): void {
  const at = (name: string) => columns.indexOf(name)
  if (rule.form === 'envelope') {
    values[at(rule.column)] = envelopeOf(sealed)
    return
  }
  values[at(rule.ciphertext)] = encode(sealed.ciphertext, rule.encoding)
  values[at(rule.nonce)] = encode(sealed.nonce, rule.encoding)
  values[at(rule.keyId)] = sealed.keyId
}

/** Open, or undefined when the binding does not open it. The plaintext is the caller's to wipe. */
function tryOpen(
  dataKey: Buffer,
  binding: SecretBinding,
  sealed: SealedSecret,
): Buffer | undefined {
  try {
    return openWithDataKey(dataKey, binding, sealed)
  } catch {
    return undefined
  }
}

/** The row reader over `values` in `table`'s column order. */
export function rowReader(table: string, values: readonly Carried[]): RowOf {
  const columns = tablePlan(table).columns
  return (name) => {
    const i = columns.findIndex((column) => column.name === name)
    if (i < 0) throw new Error(`workspace package: ${table} has no column ${name}`)
    return values[i] ?? null
  }
}

function checkedKey(
  table: string,
  rule: SealedColumnRule,
  dataKey: Buffer | null,
  sealed: SealedSecret,
): Buffer {
  if (dataKey === null) {
    throw new WorkspacePackageRefusal(
      'sealed',
      `${table}.${namedColumn(rule)} holds a sealed value and no vault data key was handed with the package`,
    )
  }
  if (sealed.keyId !== vaultDataKeyId(dataKey)) {
    throw new WorkspacePackageRefusal(
      'sealed',
      `a value of ${table}.${namedColumn(rule)} is sealed under another data key than the workspace's`,
    )
  }
  return dataKey
}

function bindingOf(
  table: string,
  rule: SealedColumnRule,
  row: RowOf,
  lookups: SealedLookups,
): RowBinding {
  const binding = rule.form === 'envelope' ? rule.binding(row) : rule.binding(row, lookups)
  if (binding === undefined) {
    throw new WorkspacePackageRefusal(
      'sealed',
      `a value of ${table}.${namedColumn(rule)} names a row its binding cannot be read from`,
    )
  }
  return binding
}

/**
 * RE-SEAL ONE ROW for the target, in place: its sealed value opened under the source's binding
 * and sealed under the target's, or left as it is when it already opens under the target's.
 * Returns the value's keyed digest, or undefined for a table without a sealed column or a row
 * without a sealed value. Refuses a value that opens under neither.
 */
export function resealRow(
  table: string,
  values: Carried[],
  context: ResealContext,
): string | undefined {
  const rule = (SEALED_COLUMNS as Readonly<Record<string, SealedColumnRule | undefined>>)[table]
  if (rule === undefined) return undefined
  const plan = tablePlan(table)
  const row = rowReader(table, values)
  const sealed = sealedOf(table, rule, row)
  if (sealed === undefined) return undefined
  const dataKey = checkedKey(table, rule, context.dataKey, sealed)
  const binding = bindingOf(table, rule, row, context.lookups)
  const target = { ...binding, workspaceId: context.target }
  let plaintext = tryOpen(dataKey, target, sealed)
  try {
    if (plaintext === undefined) {
      plaintext = tryOpen(dataKey, { ...binding, workspaceId: context.source }, sealed)
      if (plaintext === undefined) {
        throw new WorkspacePackageRefusal(
          'sealed',
          `a value of ${table}.${namedColumn(rule)} does not open under the source workspace's binding with the handed data key`,
        )
      }
      writeSealed(
        rule,
        plan.columns.map((column) => column.name),
        values,
        sealWithDataKey(dataKey, target, plaintext),
      )
    }
    const rowKey = plan.key.map((name) => row(name))
    return keyedDigest(context.digestKey ?? sealedDigestKey(dataKey), table, rowKey, plaintext)
  } finally {
    plaintext?.fill(0)
  }
}

/**
 * A STORED ROW's keyed digest, its sealed value opened under the target's binding only; refuses a
 * value that does not open there. Undefined for a row without a sealed value.
 */
export function storedSealedDigest(
  table: string,
  values: readonly Carried[],
  context: ResealContext,
): string | undefined {
  const rule = (SEALED_COLUMNS as Readonly<Record<string, SealedColumnRule | undefined>>)[table]
  if (rule === undefined) return undefined
  const row = rowReader(table, values)
  const sealed = sealedOf(table, rule, row)
  if (sealed === undefined) return undefined
  const dataKey = checkedKey(table, rule, context.dataKey, sealed)
  const binding = bindingOf(table, rule, row, context.lookups)
  const plaintext = tryOpen(dataKey, { ...binding, workspaceId: context.target }, sealed)
  if (plaintext === undefined) {
    throw new WorkspacePackageRefusal(
      'verify',
      `a value of ${table}.${namedColumn(rule)} stored here does not open under this workspace's binding`,
    )
  }
  try {
    const rowKey = tablePlan(table).key.map((name) => row(name))
    return keyedDigest(context.digestKey ?? sealedDigestKey(dataKey), table, rowKey, plaintext)
  } finally {
    plaintext.fill(0)
  }
}

/**
 * THE MANIFEST CHECK AT RUN TIME: the first column of `table` outside {@link SEALED_COLUMNS} that
 * holds a value sealed under the workspace's data key (`dataKeyId`) in the workspace-bound form,
 * or undefined. Such a value would arrive bound to the source's id and never open here.
 */
export function unclassedSealedColumn(
  table: string,
  values: readonly Carried[],
  dataKeyId: string,
): string | undefined {
  const rule = (SEALED_COLUMNS as Readonly<Record<string, SealedColumnRule | undefined>>)[table]
  const classed = new Set(rule === undefined ? [] : sealedColumnsOf(rule))
  const columns = tablePlan(table).columns
  for (let i = 0; i < columns.length; i++) {
    const value = values[i]
    if (typeof value !== 'string' || !value.startsWith(ENVELOPE_PREFIX)) continue
    const name = columns[i]?.name ?? ''
    if (classed.has(name)) continue
    const sealed = parseEnvelope(value)
    if (sealed?.keyId === dataKeyId && sealed.nonce.length === 13 && sealed.nonce[0] === 2) {
      return name
    }
  }
  return undefined
}

/** A per-table sum of keyed digests, as the import state keeps it. */
export interface SealedSum {
  readonly d: string
  readonly n: number
}

/** Add `mac` to `table`'s sum in `sums`. */
export function addSealed(sums: Map<string, TableDigest>, table: string, mac: string): void {
  let digest = sums.get(table)
  if (digest === undefined) {
    digest = new TableDigest()
    sums.set(table, digest)
  }
  digest.add([mac])
}
