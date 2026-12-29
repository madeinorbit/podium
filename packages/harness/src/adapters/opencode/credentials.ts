/**
 * OpenCode credentials — the Inventory credentials section (POD-4414 §4.4,
 * issue 3.3; POD-9336).
 *
 * KNOWLEDGE, not mechanism: OpenCode keeps one entry per provider in `auth.json` in its data
 * folder: `{type: 'api', key}` or an OAuth login it renews itself. The file is never copied
 * between a person's machines (nothing orders two copies of several providers' tokens); a cloud
 * sandbox gets its API keys only.
 */
import { type HarnessCredentials, unsupported } from '../../manifest.js'
import { keysOnlyCopy } from '../shared/sandbox-keys.js'

export const opencodeSandboxCopy = keysOnlyCopy('opencode', (entry) =>
  entry.type === 'api' && typeof entry.key === 'string' && entry.key
    ? { type: 'api', key: entry.key }
    : undefined,
)

export const opencodeCredentials: HarnessCredentials = {
  kinds: ['opencode'],
  files: [
    {
      kind: 'opencode',
      dirName: '.local/share',
      fileName: 'opencode/auth.json',
      homeEnvVar: 'XDG_DATA_HOME',
      propagatable: false,
      validate: (contents) => opencodeSandboxCopy.project(contents) !== undefined,
      freshness: () => undefined,
      compareFreshness: () => null,
    },
  ],
  // Several providers in one file: it names no one account.
  identity: () => undefined,
  sandboxCopy: opencodeSandboxCopy,
  transfer: unsupported('OpenCode credentials live in a plain file; no platform transfer applies'),
}
