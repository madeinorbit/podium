import { fixtureRuntimeHooks } from '@podium/client-core/test-support/command-hooks'
import { withKeyedInputs } from '@podium/client-core/test-support/keyed-inputs'
import { fixtureUiHooks } from '@podium/client-core/test-support/react'
import { vi } from 'vitest'
import { useConversation } from '../../../../../../packages/client-core/src/react/use-conversation'
import { useSessionTransition } from '../../../../../../packages/client-core/src/react/use-session-transition'
import {
  ThoughtHostContext,
  useThoughtDisclosure,
} from '../../../../../../packages/client-core/src/react/use-thought-disclosure'
/**
 * The presence seam, stubbed for suites that render `AgentPanel` for reasons
 * other than presence (POD-1535).
 *
 * `usePresenceRoom` reads the hub off the client-core StoreProvider, which
 * these focused renders do not mount. Stubbing it here rather than degrading
 * the hook keeps a missing provider LOUD in the app: a component that cannot
 * reach a hub has no presence, and silently rendering "unknown" forever is the
 * shape of bug this deliverable exists to remove.
 *
 * Use as:
 *   vi.mock('@podium/client-core/react', async () =>
 *     (await import('./test-support/presence-mock')).presenceSeamStub())
 */

import { fixtureSnapshot as readFixture } from '@/test-support/fixture-snapshot'
import { fakeStoreHandle } from '../../chat/test-support/fake-store-handle'

// The action owner and keyed locals are the same fixture the suite paints.
// Conversation rows retain their independently controlled snapshot handle.
const paneOwner = withKeyedInputs({
  getSnapshot: () =>
    Object.create(
      fakeStoreHandle.getSnapshot(),
      Object.getOwnPropertyDescriptors(readFixture((state) => state)),
    ),
  subscribe: fakeStoreHandle.subscribe,
})

Object.defineProperties(paneOwner, {
  drafts: { get: () => fakeStoreHandle.drafts },
  ownConversations: { value: fakeStoreHandle.ownConversations },
})
let fixtureOwner: typeof paneOwner | undefined
vi.mock('../../../../../../packages/client-core/src/react/provider', async (importOriginal) => {
  const { fixtureRuntimeHooks } = await import('@podium/client-core/test-support/command-hooks')
  return {
    ...(await importOriginal<
      typeof import('../../../../../../packages/client-core/src/react/provider')
    >()),
    ...fixtureRuntimeHooks(() => fixtureOwner ?? paneOwner),
  }
})

export function presenceSeamStub(owner?: typeof paneOwner): Record<string, unknown> {
  fixtureOwner = owner
  return {
    ...fixtureUiHooks(() => fixtureOwner ?? paneOwner),
    useConversation,
    useSessionTransition,
    ThoughtHostContext,
    useThoughtDisclosure,
    usePresenceRoom: () => ({ status: 'unknown' as const }),
    useCurrentPrincipal: () => null,
    ...fixtureRuntimeHooks(() => fixtureOwner ?? paneOwner),
    useModelCatalog: () => ({}),
    useModelCatalogState: () => ({ catalog: {}, status: 'unavailable' as const }),
    // Served harness descriptors (POD-4475): provider-free suites render
    // against the bundled copy.
    useHarnessDescriptors: () => ({ served: undefined, status: 'unavailable' as const }),
  }
}
