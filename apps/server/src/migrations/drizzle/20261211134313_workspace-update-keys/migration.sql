-- POD-8192: a workspace's update checkpoint (updates.execution.v1) and the last resolution of
-- its fleet channel (machines.fleet-channel.v1) are its own, not the installation's: a hosted
-- process serving many workspaces must keep each workspace's machines apart. Both rows move
-- from meta to workspace_meta under the one workspace of a self-hosted install, 'local', and
-- leave meta. machines.server-move.v1 is the installation's and stays. On Postgres there is no
-- row to move: the chain is still the baseline (migrations/pg/chain.ts), which this rebuilds.
-- WORKSPACE_META_KEYS in store/workspace-manifest.ts lists both keys;
-- migrations/workspace-update-keys.test.ts ties the two.
INSERT INTO `workspace_meta` (`workspace_id`, `key`, `value`)
SELECT 'local', `key`, `value` FROM `meta`
WHERE `key` IN ('updates.execution.v1', 'machines.fleet-channel.v1');
--> statement-breakpoint
DELETE FROM `meta` WHERE `key` IN ('updates.execution.v1', 'machines.fleet-channel.v1');
