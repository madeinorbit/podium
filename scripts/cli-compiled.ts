/** Compiled CLI entry. Native helpers ship beside podium-cli; legacy abduco
 * adoption uses the TypeScript unix-socket client and embeds no executable. */
import { runLiveFileChildIfRequested } from '../apps/server/src/migrations/live-file-child.js'
import { runSnapshotVerifierChildIfRequested } from '../apps/server/src/migrations/snapshot-verifier-child.js'
import { main } from './cli.js'

// The per-turn Claude SDK host child is gone (POD-4499): sessions run one
// long-lived `claude` stream-json engine per session under podium-host,
// spoken directly over the host attachment, and one-shot turns spawn the CLI
// directly. There is no sentinel child to dispatch to any more.
// The recovery-snapshot verifier runs as a child of this same binary (POD-3068).
// Answered before `main` so a verification never boots a server, and gated on an
// environment variable so the CLI grows no public subcommand for it.
// The live database files are read by a child of this binary too (POD-7865): a
// descriptor the server itself closed would release SQLite's locks on them.
if (!(await runSnapshotVerifierChildIfRequested()) && !(await runLiveFileChildIfRequested())) {
  await main()
}
