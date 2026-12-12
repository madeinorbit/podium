/** Add the declared deadline triggers to the newly generated SQLite migration. VM only. */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { countedLimitExpirySql } from '../apps/server/src/migrations/counted-limit-expiry'

const root = 'apps/server/src/migrations/drizzle'
const folder = readdirSync(root).find((name) => name.endsWith('_counted-limits'))
if (!folder) throw new Error('run migration:new counted-limits first')
const path = join(root, folder, 'migration.sql')
const marker = '\n--> statement-breakpoint\nCREATE TRIGGER counted_limits_expiry_insert'
const schema = readFileSync(path, 'utf8').split(marker)[0]
writeFileSync(
  path,
  `${schema}\n--> statement-breakpoint\n${countedLimitExpirySql('sqlite').join('\n--> statement-breakpoint\n')}\n`,
)
