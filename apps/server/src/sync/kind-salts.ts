/**
 * THE KIND SALTS: a kind's published meaning, changed in code.
 *
 * Change a kind's salt when its published meaning changes in a way neither its schema nor the
 * code inputs in `kind-tokens.ts` describe (for example a projection algorithm). The kind's
 * token changes on upgrade, and every device reloads that kind's records once, in every
 * workspace, with no migration. A data migration that rewrites a kind instead increments its
 * generation in the same migration, in every provisioned workspace (POD-6959 design 2.7;
 * `kindGenerationBump` writes it for a list of kinds):
 * INSERT INTO sync_kind (workspace_id, kind, generation)
 * SELECT workspace_id, 'example', 1 FROM sync_feed WHERE true
 * ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1;
 */
import type { MetadataEntityKind } from '@podium/protocol'

export const KIND_SALTS: Partial<Record<MetadataEntityKind, string>> = {
  // POD-9453: the session record says nothing of a running session's state or activity, only
  // what a stop left (its final values). A device's saved session records may still carry the
  // state and the time an older server wrote into them until the row next changes: reload them.
  session: 'final values only (POD-9453)',
}
