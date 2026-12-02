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
  // POD-7682: the session record reads its agent state from the row alone, which the daemon's
  // report writes; it no longer lays the runtime or observation checkpoint's turn state over
  // it. A device's saved session records may still carry that merged state (working, or
  // waiting for its user, on an idle session) until the row next changes: reload them.
  session: 'agent state from the session row only (POD-7682)',
}
