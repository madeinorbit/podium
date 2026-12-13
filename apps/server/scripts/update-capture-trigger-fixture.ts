/**
 * Regenerate the current declaration-only capture SQL golden from the repository root:
 *
 * bun --conditions=@podium/source apps/server/scripts/update-capture-trigger-fixture.ts
 *
 * Review every changed trigger's sources, keys, predicates, operations and watched
 * columns. This never rewrites the original one-row oracle.
 */
import { NO_CAPTURE_COLUMNS } from '../src/sync/capture-columns'
import { captureTriggerStatements } from '../src/sync/capture-triggers'
import { RECORD_SOURCES } from '../src/sync/record-sources'

await Bun.write(
  new URL('../src/sync/__fixtures__/capture-triggers.json', import.meta.url),
  `${JSON.stringify(captureTriggerStatements(RECORD_SOURCES, NO_CAPTURE_COLUMNS), null, 2)}\n`,
)
