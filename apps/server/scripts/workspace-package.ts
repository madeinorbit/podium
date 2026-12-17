/**
 * A WORKSPACE PACKAGE BY HAND (POD-9039): development only.
 *
 * Writes one workspace of a database out as a package directory, reads a package into another
 * database, or removes an import that stopped. The format and the rules are
 * docs/design/workspace-package.md; this is the same code the tests run, at a terminal.
 *
 *   PODIUM_DEVELOPMENT=1 bun --conditions=@podium/source apps/server/scripts/workspace-package.ts \
 *     export --db=<sqlite path | postgres url> --workspace=<id> --state=<state dir> \
 *            --vault-key-file=<instance vault key file> --out=<package dir> \
 *            --data-key-out=<file> [--suspend]
 *     import --db=<...> --state=<state dir> --vault-key-file=<file> --package=<package dir> \
 *            --data-key-in=<file>
 *     abort  --db=<...> --workspace=<id> --state=<state dir> --vault-key-file=<file>
 *
 * `import` and `abort` boot the store on `--boot-workspace` (default: the self-hosted workspace),
 * never on the workspace being imported.
 * `--state` is the server state directory the workspace's files live under (local storage).
 * The workspace's vault data key travels in a file of its own, never in argv or the package:
 * `export` writes it (mode 0600) to `--data-key-out`, `import` reads it from `--data-key-in`.
 * A package without a vault check value has no key: no file is written, and none is read.
 * `export` refuses a workspace without the transfer fence or a suspension; `--suspend` places
 * a `billing` suspension first (a development database only).
 *
 * Never on a live instance's database or state directory: run it on copies.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { LocalBlobStorage } from '@podium/blob-store/local'
import { asWorkspaceId } from '@podium/model'
import { DirectoryPackage } from '../src/modules/workspace-package/directory'
import { exportWorkspace } from '../src/modules/workspace-package/exporter'
import { WorkspacePackageRefusal } from '../src/modules/workspace-package/format'
import { abortImport, importPackage, readManifest } from '../src/modules/workspace-package/importer'
import { SELF_HOSTED_WORKSPACE_ID } from '../src/self-hosted-workspace'
import { SessionStore } from '../src/store'
import { LifecycleRefusal } from '../src/workspace-lifecycle'

const [command, ...rest] = process.argv.slice(2)
const args = new Map(
  rest.flatMap((arg) => {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg)
    return match ? [[match[1] ?? '', match[2] ?? ''] as const] : []
  }),
)

const USAGE =
  'usage: workspace-package.ts export|import|abort --db=<path|url> --state=<dir> --vault-key-file=<file> ' +
  '[--workspace=<id>] [--out=<dir> --data-key-out=<file> [--suspend]] [--package=<dir> --data-key-in=<file>]'

function need(name: string): string {
  const value = args.get(name)
  if (!value) {
    console.error(`missing --${name}\n${USAGE}`)
    process.exit(2)
  }
  return value
}

function progress(line: object): void {
  process.stderr.write(`${JSON.stringify(line)}\n`)
}

async function openStore(workspace: string): Promise<SessionStore> {
  return await SessionStore.open(need('db'), undefined, {
    workspace: asWorkspaceId(workspace),
    vaultKeyFile: need('vault-key-file'),
  })
}

async function main(): Promise<void> {
  if (process.env.PODIUM_DEVELOPMENT !== '1') {
    console.error('workspace-package.ts is a development tool: set PODIUM_DEVELOPMENT=1')
    process.exit(2)
  }
  const files = new LocalBlobStorage({ stateDir: need('state') })
  if (command === 'export') {
    const workspaceId = asWorkspaceId(need('workspace'))
    const store = await openStore(workspaceId)
    try {
      const workspace = await store.database.workspace(workspaceId)
      if (args.has('suspend')) {
        await store.database.workspaceLifecycle.suspend(workspaceId, {
          kind: 'billing',
          level: 'suspended',
          reason: 'workspace package export (development)',
          by: 'workspace-package.ts',
        })
      }
      const result = await exportWorkspace({
        database: store.database,
        workspaceId,
        files: files.forWorkspace(workspaceId),
        vault: workspace.vault,
        writer: new DirectoryPackage(need('out')),
        progress,
      })
      // Read after the export, which opens the vault for its check value. A workspace without a
      // vault has no data key: no file, and none to hand on.
      const key = workspace.vault.exportDataKey()
      if (key !== null) await writeFile(need('data-key-out'), key, { mode: 0o600 })
      console.log(
        JSON.stringify({
          workspaceId,
          digest: result.digest,
          parts: result.manifest.parts.length,
          rows: result.manifest.tables.reduce((sum, table) => sum + table.rows, 0),
          dataKey: key !== null,
        }),
      )
    } finally {
      await store.close()
    }
    return
  }
  if (command === 'import') {
    const reader = new DirectoryPackage(need('package'))
    const { manifest } = await readManifest(reader)
    // The store boots a workspace that exists: never the one being imported.
    const store = await openStore(args.get('boot-workspace') || SELF_HOSTED_WORKSPACE_ID)
    try {
      const result = await importPackage({
        database: store.database,
        reader,
        files: files.forWorkspace(asWorkspaceId(manifest.workspaceId)),
        // No vault in the package: no key file is needed (a wrong absence is refused, `vault-key`).
        vaultKey:
          manifest.vaultCheck === null && !args.has('data-key-in')
            ? null
            : await readFile(need('data-key-in')),
        by: 'workspace-package.ts',
        progress,
      })
      console.log(JSON.stringify(result))
    } finally {
      await store.close()
    }
    return
  }
  if (command === 'abort') {
    const workspaceId = asWorkspaceId(need('workspace'))
    const store = await openStore(args.get('boot-workspace') || SELF_HOSTED_WORKSPACE_ID)
    try {
      await abortImport({
        database: store.database,
        workspaceId,
        files: files.forWorkspace(workspaceId),
        by: 'workspace-package.ts',
      })
      console.log(JSON.stringify({ workspaceId, aborted: true }))
    } finally {
      await store.close()
    }
    return
  }
  console.error(USAGE)
  process.exit(2)
}

main().catch((error: unknown) => {
  if (error instanceof WorkspacePackageRefusal || error instanceof LifecycleRefusal) {
    console.error(`refused (${error.code}): ${error.message}`)
    process.exit(1)
  }
  throw error
})
