/**
 * WHICH INSTALL A MACHINE COMMAND MADE (POD-8074).
 *
 * A person's install, and a check that installs, runs as a machine command whose body names no
 * version: the daemon picks the release when it runs. So the command's id is the one thing a
 * check after a daemon restart can compare. The install writes it twice:
 *
 * - into a marker in its staging folder (`<kind>/.staging-*\/.command.json`), from the moment the
 *   folder exists until the receipt, which names it too, replaces the marker;
 * - into the receipt of the release it publishes (`receipt.json`, `commandId`).
 *
 * {@link findCommandInstall} reads both: a release the ledger names (current or previous) whose
 * receipt carries the id is the command's, published and checked (a folder has a `receipt` only
 * when it is valid and names an existing executable); a staging folder whose marker carries it is
 * an install the restart cut off.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BuiltinHarnessKind } from '@podium/model'
import { defaultHarnessesDir, InstallLedger } from './install-ledger.js'
import { RECEIPT_FILE } from './install-receipt.js'

/** The marker in a staging folder that names the machine command installing into it. */
export const STAGING_COMMAND_FILE = '.command.json'

const STAGING_PREFIX = '.staging-'

/** Name the machine command `commandId` in a fresh staging folder. */
export function writeStagingCommandMarker(staging: string, commandId: string): void {
  writeFileSync(join(staging, STAGING_COMMAND_FILE), `${JSON.stringify({ commandId })}\n`, {
    mode: 0o644,
  })
}

function commandIdIn(file: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { commandId?: unknown }
    return typeof parsed.commandId === 'string' ? parsed.commandId : undefined
  } catch {
    return undefined
  }
}

/** The command a staging folder belongs to: its marker, or once the receipt replaced it, the receipt. */
function markerOf(staging: string): string | undefined {
  return (
    commandIdIn(join(staging, STAGING_COMMAND_FILE)) ?? commandIdIn(join(staging, RECEIPT_FILE))
  )
}

/** What a machine command left of an install. */
export interface CommandInstallTrace {
  /** The release it published, when the ledger names it and its receipt carries the id. */
  readonly published?: { readonly number: number; readonly version: string }
  /** Its staging folders: an install cut off before its receipt. */
  readonly staging: readonly string[]
}

/** What the command `commandId` left of an install of `kind`. Reads only; never throws for a missing folder. */
export function findCommandInstall(
  kind: BuiltinHarnessKind,
  commandId: string,
  options: { readonly harnessesDir?: string; readonly ledger?: InstallLedger } = {},
): CommandInstallTrace {
  const harnessesDir = options.ledger?.harnessesDir ?? options.harnessesDir ?? defaultHarnessesDir()
  const kindDir = join(harnessesDir, kind)
  let names: string[] = []
  try {
    names = readdirSync(kindDir)
  } catch {
    names = []
  }
  const staging = names
    .filter((name) => name.startsWith(STAGING_PREFIX))
    .map((name) => join(kindDir, name))
    .filter((dir) => markerOf(dir) === commandId)
  if (names.length === 0) return { staging }
  const ledger = options.ledger ?? InstallLedger.open({ harnessesDir })
  try {
    const row = ledger.get(kind)
    for (const number of [row?.current, row?.previous]) {
      if (number == null || row?.removingAt) continue
      const folder = ledger.releaseFolder(kind, number)
      if (folder?.receipt?.commandId === commandId) {
        return { published: { number, version: folder.receipt.version }, staging }
      }
    }
    return { staging }
  } finally {
    if (!options.ledger) ledger.close()
  }
}

/** Remove the staging folders a cut-off install left. */
export function removeCommandStaging(trace: CommandInstallTrace): void {
  for (const dir of trace.staging) rmSync(dir, { recursive: true, force: true })
}
