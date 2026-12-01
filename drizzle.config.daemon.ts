import { defineConfig } from 'drizzle-kit'

// The daemon's own database [POD-7685]: one SQLite file per instance under the daemon's runtime
// directory, written only by the daemon process. drizzle-kit AUTHORS its migrations from the
// schema file; the runtime applier is apps/daemon/src/db/open.ts (drizzle's own bun:sqlite
// migrator over the bundled manifest). This chain is independent of the server's: the two
// databases have different owners, live on different machines and never share a migration.
// Generate: `bunx drizzle-kit generate --config=drizzle.config.daemon.ts --name <name>`, then
// `bun run migration:manifest`.
export default defineConfig({
  dialect: 'sqlite',
  schema: './apps/daemon/src/db/schema.ts',
  out: './apps/daemon/src/db/drizzle',
  tablesFilter: ['!sqlite_*', '!__drizzle_migrations'],
})
