import type { z } from 'zod'
import { asAgentIdentityId, asDelegationRef, asDeviceId } from '../../planes/principal'
import { type DelegationDirectory, resolveDelegationChain } from '../delegation-chain'
import type { DelegationRefCredential } from '../envelope'
import type { AuthInput, AuthOutcome, CapabilityMinter, PeerAuthStrategy } from './types'

type Credential = z.infer<typeof DelegationRefCredential>

export interface AgentRelayDeps {
  readonly delegations: DelegationDirectory
  readonly mint: Pick<CapabilityMinter, 'forDelegation'>
}

export const createAgentRelayStrategy = (deps: AgentRelayDeps): PeerAuthStrategy<Credential> => ({
  role: 'agent-relay',
  credentialKind: 'delegationRef',
  name: 'agent-relay-delegation',
  authenticate({ credential, transport }: AuthInput<Credential>): AuthOutcome {
    const ref = asDelegationRef(credential.ref)
    const resolution = resolveDelegationChain(ref, deps.delegations)
    if (!resolution.ok)
      return {
        ok: false,
        reason: 'auth-failed',
        // Server-side only. The peer learns nothing about WHY: "unknown ref" and
        // "your human was revoked" must look identical from outside.
        diagnostic: `delegation chain unresolvable: ${resolution.reason}`,
      }
    return {
      ok: true,
      principal: {
        kind: 'agent',
        // Both halves of the attribution pair come from the resolved record, not
        // from `hello.claims.agentIdentity` / `claims.onBehalfOf`.
        agentIdentity: asAgentIdentityId(resolution.leaf.agentIdentity),
        onBehalfOf: resolution.onBehalfOf,
        device: asDeviceId(transport.connectionId ?? resolution.leaf.agentIdentity),
        // A REFERENCE, not a copy of the resolved rights.
        capability: deps.mint.forDelegation(ref),
        delegation: ref,
      },
    }
  },
})
