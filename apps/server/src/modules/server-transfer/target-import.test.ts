/**
 * THE MACHINE TARGET'S IMPORT, ON REAL DATABASES (POD-9043). A self-hosted server's workspace and
 * its installation section, exported fenced and imported into a candidate on a "machine" with
 * its own key file: the people sign in with their old passwords, a client app's sign-in stays
 * valid, the update signing key and the Connect identity are the installation's own, and the feed
 * is new. And the other side: every import but this one refuses a package with a section.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { asMachineId, asWorkspaceId } from '@podium/model'
import { openDatabase } from '@podium/runtime/sqlite'
import { installSecretsAt, readOrCreateUpdateSigningKey } from '@podium/runtime/update-signing-key'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { MOVE_TARGET_MACHINE, moveToCandidate } from '../../test-support/server-move'
import { cookieOf, openTestIdentity } from '../../test-support/test-identity'
import { DirectoryPackage } from '../workspace-package/directory'
import { WorkspacePackageRefusal } from '../workspace-package/format'
import { importPackage, refuseInstallationSection } from '../workspace-package/importer'
import { importServerMove } from './target-import'

const HOST = asMachineId('machine-move-source')
const PASSWORD = 'correct horse battery staple'
const FACTS = { scheme: 'https' as const, sameMachine: false, clientAddress: null }

let directory: string
let sourceDir: string
let sourceKey: string
let targetKey: string
const open: SessionStore[] = []

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'podium-machine-move-'))
  sourceDir = join(directory, 'source')
  mkdirSync(sourceDir)
  sourceKey = join(directory, 'source-vault.key')
  targetKey = join(directory, 'target-vault.key')
})

afterEach(async () => {
  for (const store of open.splice(0)) await store.close()
  rmSync(directory, { recursive: true, force: true })
})

async function source(): Promise<SessionStore> {
  const store = await openTestStore(join(sourceDir, 'podium.db'), HOST, { vaultKeyFile: sourceKey })
  open.push(store)
  return store
}

function feedOf(path: string): string {
  const db = openDatabase(path, { readOnly: true })
  try {
    return (
      db.prepare("SELECT feed_id FROM sync_feed WHERE workspace_id = 'local'").get() as {
        feed_id: string
      }
    ).feed_id
  } finally {
    db.close()
  }
}

// The installation section is SQLite's alone: a hosted server has no installation to move.
describe.skipIf(testStoreEngine() === 'pg')('a server move to a machine (POD-9043)', () => {
  it('keeps every sign-in, the update signing key and the Connect identity', async () => {
    const src = await source()
    const identity = await openTestIdentity(src)
    const bob = await identity.addMember({
      name: 'Bob',
      email: 'bob@example.test',
      password: PASSWORD,
    })
    const cookie = cookieOf(
      await identity.signIn({ email: 'bob@example.test', password: PASSWORD }),
    )
    // Obviously fake values; a setting that is a secret travels too.
    await src.secrets.set(
      'integrations.linearApiKey',
      'lin_api_fake_value',
      new Date().toISOString(),
    )
    const signing = readOrCreateUpdateSigningKey(sourceDir, {
      allowCreate: true,
      secrets: installSecretsAt(sourceKey),
    })
    const connect = await src.database.installationIdentity()
    const sourceFeed = feedOf(join(sourceDir, 'podium.db'))

    const moved = await moveToCandidate({
      source: src,
      sourceStateDir: sourceDir,
      directory,
      targetKeyFile: targetKey,
    })
    expect(moved.manifest.installation?.tables.map((t) => t.name).sort()).toEqual(
      [
        'identity_account',
        'identity_one_time_code',
        'identity_session',
        'identity_user',
        'meta',
        'server_secrets',
      ].sort(),
    )
    const candidateDb = join(moved.candidateDir, 'podium.db')

    // A new feed: every client app reloads from the start.
    expect(moved.result.feedId).not.toBe(sourceFeed)
    expect(feedOf(candidateDb)).toBe(moved.result.feedId)

    // The update signing key is the installation's, opened with the target's own key file.
    const movedSigning = readOrCreateUpdateSigningKey(moved.candidateDir, {
      allowCreate: false,
      secrets: installSecretsAt(targetKey),
    })
    expect(movedSigning).toEqual(signing)

    const target = await openTestStore(candidateDb, MOVE_TARGET_MACHINE, {
      vaultKeyFile: targetKey,
    })
    open.push(target)
    // The Connect identity, one generation on: Connect tells the new server from the old.
    expect(await target.database.installationIdentity()).toEqual({
      ...connect,
      generation: connect.generation + 1,
    })
    expect(await target.secrets.get('integrations.linearApiKey')).toBe('lin_api_fake_value')

    // Bob's sign-in from before the move is still his, and his old password still works.
    const targetIdentity = await openTestIdentity(target)
    const resolved = await targetIdentity.workspace.resolve(
      new Request('https://target.example', { headers: { cookie } }),
      FACTS,
    )
    expect(resolved).toMatchObject({ kind: 'member', memberId: bob })
    await expect(
      targetIdentity.signIn({ email: 'bob@example.test', password: PASSWORD }),
    ).resolves.toBeDefined()
    await expect(
      targetIdentity.signIn({ email: 'bob@example.test', password: 'not the password' }),
    ).rejects.toThrow()

    // The server is assigned to the target machine in the candidate.
    expect((await target.machines.getMachine(MOVE_TARGET_MACHINE))?.serviceAssignment.server).toBe(
      true,
    )
    expect((await target.machines.getMachine(HOST))?.serviceAssignment.server).toBe(false)
  })

  it('is safe to run again over the same candidate: the second run changes nothing', async () => {
    const src = await source()
    const moved = await moveToCandidate({
      source: src,
      sourceStateDir: sourceDir,
      directory,
      targetKeyFile: targetKey,
    })
    const again = await importServerMove({
      candidateDir: moved.candidateDir,
      packageDir: moved.packageDir,
      sourceMachineId: HOST,
      targetMachineId: MOVE_TARGET_MACHINE,
      transferId: '00000000-0000-4000-8000-00000000a043',
      vaultKeyFile: targetKey,
      vaultDataKey: src.vault.exportDataKey(),
      installVaultDataKey: src.database.installSecrets.installVault.exportDataKey(),
    })
    expect(again).toEqual(moved.result)
  })

  it('refuses a wrong install vault key before writing a person', async () => {
    const src = await source()
    const identity = await openTestIdentity(src)
    await identity.addMember({ name: 'Bob', email: 'bob@example.test', password: PASSWORD })
    await moveToCandidate({
      source: src,
      sourceStateDir: sourceDir,
      directory,
      targetKeyFile: targetKey,
    })
    const candidateDir = join(directory, 'second-candidate')
    const refusal = await importServerMove({
      candidateDir,
      packageDir: join(directory, 'package'),
      sourceMachineId: HOST,
      targetMachineId: MOVE_TARGET_MACHINE,
      transferId: '00000000-0000-4000-8000-00000000a044',
      vaultKeyFile: targetKey,
      vaultDataKey: src.vault.exportDataKey(),
      installVaultDataKey: Buffer.alloc(32, 0x42),
    }).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(WorkspacePackageRefusal)
    expect(refusal).toMatchObject({ code: 'vault-key' })
    const db = openDatabase(join(candidateDir, 'podium.db'), { readOnly: true })
    try {
      expect(db.prepare('SELECT count(*) AS n FROM identity_user').get()).toEqual({ n: 0 })
    } finally {
      db.close()
    }
  })

  it('a package with an installation section is refused by every other import (the hosted one)', async () => {
    const src = await source()
    const moved = await moveToCandidate({
      source: src,
      sourceStateDir: sourceDir,
      directory,
      targetKeyFile: targetKey,
    })
    expect(() => refuseInstallationSection(moved.manifest)).toThrow(WorkspacePackageRefusal)
    const hosted = await openTestStore(':memory:', undefined, undefined, {
      workspace: asWorkspaceId('ws_hosted_other'),
    })
    open.push(hosted)
    const local = asWorkspaceId('local')
    const before = await hosted.database.workspaceLifecycle.stateOf(local)
    const refusal = await importPackage({
      database: hosted.database,
      reader: new DirectoryPackage(moved.packageDir),
      files: new MemoryBlobStorage().forWorkspace(local),
      vaultKey: src.vault.exportDataKey(),
      by: 'test',
    }).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(WorkspacePackageRefusal)
    expect(refusal).toMatchObject({ code: 'installation' })
    expect(String((refusal as Error).message)).toMatch(/installation section/)
    // Nothing was written.
    expect(await hosted.database.workspaceLifecycle.stateOf(local)).toEqual(before)
  })
})
