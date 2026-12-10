import { fixtureWriteScope } from '@podium/sync/testing'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { memberFacts } from '../../store/fixtures/test-support'
/**
 * THE FLEET AUTHORIZATION GATE (POD-1079) — what POD-384 declared and nothing
 * read until now.
 *
 * ---------------------------------------------------------------------------
 * TWO INSTRUMENTS, BECAUSE NEITHER SEES THE OTHER'S FAILURE
 * ---------------------------------------------------------------------------
 *
 * The DECISION suite drives `fleetAuthzFailure` directly, because that is the
 * only way to present a SECOND HUMAN: the transport still resolves every
 * connection to one account (`CLIENT_PRINCIPAL_GRADE === 'device'`), so a
 * colleague cannot be produced through the router at all. Testing only through
 * the router would mean testing only the principal that is allowed everything —
 * POD-351's failure exactly.
 *
 * The WIRING suite drives the REAL derived router, because a decision function
 * nothing calls refuses nothing. Its refusal is produced by an environmental
 * fact the test environment CAN create without a second login: an UNOWNED
 * machine row, which `machineUseAllowed` refuses to everybody including the sole
 * account. Both arms assert the positive first, so neither can pass against a
 * gate that refuses everything.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FLEET_CONTRACTS, type FleetContractName } from '@podium/commands'
import { addSink, createRingBufferSink } from '@podium/logger'
import {
  asMachineId,
  asMutationId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type UserId,
} from '@podium/model'
import { type MachineVerb, SyncSubmitReply } from '@podium/protocol'
import { mintSigningKeyPair, publicKeyWire } from '@podium/runtime/signing'
import { describe, expect, it, vi } from 'vitest'
import { type CommandPrincipal, systemPrincipal } from '../../command-principal'
import { PairingManager } from '../../hub/pairing'

import type { MachineOwnershipIndex, MachineOwnershipRow } from '../../machine-access'
import { SessionRegistry } from '../../relay'
import { RepoRegistry } from '../../repo-registry'
import { appRouter } from '../../router'
import { OPERATOR, permissiveFixturePrincipal } from '../../test-support/capabilities'
import { renameMachine } from '../../test-support/machine-records'
import { openTestStore } from '../../test-support/open-test-store'
import { FLEET_TARGETS, type FleetAuthzDeps, fleetAuthzFailure, roleSatisfiesFloor } from './authz'
import { MACHINE_SCAN_KIND } from './discovery-effects'

const OWNER = firstAdminMemberId()
const COLLEAGUE: UserId = asUserId('colleague')

const user = (id: UserId): CommandPrincipal => ({
  kind: 'user',
  workspaceId: SELF_HOSTED_WORKSPACE_ID,
  user: id,
  capability: { workspaceId: SELF_HOSTED_WORKSPACE_ID, role: 'worker', scope: { kind: 'all' } },
})

/** One machine, `laptop`, owned by OWNER — plus whatever grants a test sets. */
function deps(
  principal: CommandPrincipal,
  opts: {
    role?: 'admin' | 'member'
    grants?: { subject: UserId; verb: MachineVerb }[]
    owner?: UserId | null
    machines?: string[]
    /**
     * What the LEDGER says the owner is, when a test needs it to differ from the
     * row. Defaults to the row's owner, so every pre-existing test is unchanged
     * and the two agree unless a test deliberately separates them — which is the
     * only way to tell a gate that reads the ledger from one that reads the
     * projection and currently happens to agree with it.
     */
    effectiveOwner?: UserId | null
  } = {},
): FleetAuthzDeps {
  const ids = (opts.machines ?? ['laptop']).map(asMachineId)
  const ownership: MachineOwnershipIndex = {
    rowFor: (machineId): MachineOwnershipRow | undefined =>
      ids.includes(machineId)
        ? {
            machine: machineId as MachineOwnershipRow['machine'],
            owner: opts.owner === undefined ? OWNER : opts.owner,
            grants: [
              ...(opts.owner !== null
                ? [
                    { subject: opts.owner ?? OWNER, verb: 'use' as const },
                    { subject: opts.owner ?? OWNER, verb: 'manage' as const, custody: true },
                  ]
                : []),
              ...(opts.grants ?? []),
            ],
            daemonAssigned: true,
            daemonAvailable: true,
            name: machineId,
          }
        : undefined,
  }
  return {
    principal:
      opts.role === 'admin' && principal.kind !== 'system'
        ? { ...principal, capability: { ...principal.capability, role: 'admin' } }
        : principal,
    ownership,
    role: opts.role ?? 'admin',
    defaultMachine: async () => ids[0] ?? asMachineId('laptop'),
    allMachineIds: async () => ids,
    machineName: async (id) => id,
    effectiveOwner: async (machineId) =>
      ids.includes(machineId)
        ? opts.effectiveOwner !== undefined
          ? opts.effectiveOwner
          : opts.owner === undefined
            ? OWNER
            : opts.owner
        : undefined,
  }
}

/** Any input that satisfies every extractor in the table. */
const anyInput = {
  id: 'laptop',
  replacementId: 'laptop',
  machineId: 'laptop',
  path: '/repo',
  paths: ['/repo'],
  prefix: 'X',
}

const NAMES = Object.keys(FLEET_CONTRACTS) as FleetContractName[]
const MACHINE_COMMANDS = NAMES.filter(
  (n) => (FLEET_CONTRACTS[n].policy as { machineVerb?: MachineVerb }).machineVerb !== undefined,
)

describe('the target table covers the contract table, in both directions', () => {
  it('every contract has an extractor and every extractor has a contract', () => {
    expect(Object.keys(FLEET_TARGETS).sort()).toEqual([...NAMES].sort())
    // Non-vacuity: if the family were empty this would pass trivially.
    // Renames and update-channel pins are `machine` record edits (POD-6644).
    expect(NAMES).toHaveLength(23)
    expect(MACHINE_COMMANDS).toHaveLength(22)
  })
})

describe('the role floor is read from the contract', () => {
  it('any member may mint a NEW enrollment for their own custody; an agent may not', async () => {
    // POD-6883: a member brings their own machine. The code carries the minter,
    // so it can only ever enroll into the minter's custody.
    expect(
      await fleetAuthzFailure(
        'machines.pairingCode',
        {},
        deps(user(COLLEAGUE), { role: 'member' }),
      ),
    ).toBeUndefined()
    expect(
      await fleetAuthzFailure('machines.pairingCode', {}, deps(user(OWNER), { role: 'admin' })),
    ).toBeUndefined()
    // No account: the member floor refuses (a disabled or unknown member).
    const noAccount = { ...deps(user(COLLEAGUE), { role: 'member' }), role: undefined }
    expect(await fleetAuthzFailure('machines.pairingCode', {}, noAccount)).toMatchObject({
      code: 'FORBIDDEN',
    })
    // An agent never mints a new machine, even for an admin.
    const agent: CommandPrincipal = {
      kind: 'agent',
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      agentSessionId: asSessionId('leaf'),
      chain: [],
      onBehalfOf: OWNER,
      capability: {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'admin',
        scope: { kind: 'all' },
        actorSessionId: asSessionId('leaf'),
      },
    }
    const asAgent = { ...deps(user(OWNER), { role: 'admin' }), principal: agent }
    expect(await fleetAuthzFailure('machines.pairingCode', {}, asAgent)).toMatchObject({
      code: 'FORBIDDEN',
      message: 'new enrollment requires a signed-in member',
    })
    // Client recovery stays an administrator's.
    const client = { clientRegistration: { machineId: 'laptop' } }
    expect(
      await fleetAuthzFailure(
        'machines.pairingCode',
        client,
        deps(user(OWNER), { role: 'member' }),
      ),
    ).toMatchObject({ code: 'FORBIDDEN' })
  })

  it('a member DOES clear the `member` floor — the floor admits, and the row gate refuses', async () => {
    // POD-384's whole reasoning: the nine are `member` so that D6 M1's owner
    // column stays reachable. If the floor refused members, this would be a
    // FORBIDDEN about the floor rather than the machine.
    expect(
      await fleetAuthzFailure('machines.revoke', anyInput, deps(user(OWNER), { role: 'member' })),
    ).toBeUndefined()
  })

  it('a principal with NO readable account satisfies no floor', async () => {
    // A disabled or unknown account reads back as `undefined` from the store.
    expect(roleSatisfiesFloor(undefined, 'member')).toBe(false)
    expect(roleSatisfiesFloor(undefined, 'admin')).toBe(false)
    // …and the same function says yes for a real one, so it is not always-false.
    expect(roleSatisfiesFloor('member', 'member')).toBe(true)
    expect(roleSatisfiesFloor('admin', 'admin')).toBe(true)
    expect(roleSatisfiesFloor('member', 'admin')).toBe(false)

    const refusal = await fleetAuthzFailure('machines.revoke', anyInput, {
      ...deps(user(OWNER)),
      role: undefined,
    })
    expect(refusal?.code).toBe('FORBIDDEN')
  })

  it('a system principal cannot mint a human enrollment credential', async () => {
    expect(
      await fleetAuthzFailure(
        'machines.pairingCode',
        {},
        { ...deps(systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'boot-reconcile')), role: undefined },
      ),
    ).toMatchObject({ code: 'FORBIDDEN' })
  })
})

describe('the machine verb is read from the contract, per command', () => {
  it.each(MACHINE_COMMANDS)('%s refuses a colleague who cannot see the machine', async (name) => {
    const refusal = await fleetAuthzFailure(name, anyInput, deps(user(COLLEAGUE)))
    expect(refusal?.code).toBe('NOT_FOUND')
    // The SAME words a never-paired id gets: the refusal must not disclose that
    // this machine exists (D20 / readiness §3.1.2).
    expect(refusal?.message).toContain('unknown machine')
  })

  // `machines.adopt` is excluded, and the exclusion is asserted rather than
  // assumed — see the test directly below. It is the one machine command whose
  // precondition is the ABSENCE of an owner, so "admits the owner" is exactly
  // what it must not do.
  const OWNER_ADMITTING = MACHINE_COMMANDS.filter((n) => n !== 'machines.adopt')

  it.each(OWNER_ADMITTING)('%s admits the machine OWNER', async (name) => {
    expect(await fleetAuthzFailure(name, anyInput, deps(user(OWNER)))).toBeUndefined()
  })

  it('`machines.adopt` is the one machine command that REFUSES the owner', async () => {
    // The filter above is a claim about exactly one command, so it is checked in
    // both directions: adoption is refused on an owned machine, and it is the
    // only member of the family that is.
    expect(MACHINE_COMMANDS).toContain('machines.adopt')
    expect(OWNER_ADMITTING).toHaveLength(MACHINE_COMMANDS.length - 1)
    expect((await fleetAuthzFailure('machines.adopt', anyInput, deps(user(OWNER))))?.code).toBe(
      'FORBIDDEN',
    )
  })

  it('a `see` grant is not enough for a `manage` command, and IS enough to be told forbidden', async () => {
    const seeOnly = deps(user(COLLEAGUE), { grants: [{ subject: COLLEAGUE, verb: 'see' }] })
    const refusal = await fleetAuthzFailure('machines.revoke', anyInput, seeOnly)

    // Inside the `see` set the answer changes from "does not exist" to "you may
    // not" — which is the M5 distinction, and the reason `see` is a real verb.
    expect(refusal?.code).toBe('FORBIDDEN')
  })

  it('a `manage` grant admits the manage family and NOT the use family', async () => {
    const manage = deps(user(COLLEAGUE), { grants: [{ subject: COLLEAGUE, verb: 'manage' }] })

    expect(await fleetAuthzFailure('machines.revoke', anyInput, manage)).toBeUndefined()
    expect(await fleetAuthzFailure('repos.add', anyInput, manage)).toBeUndefined()
    // `discovery.scanMachine` walks the target's filesystem through its daemon —
    // POD-384 classified it `use` for exactly this reason, and a manage grant
    // must not carry it.
    expect((await fleetAuthzFailure('discovery.scanMachine', anyInput, manage))?.code).toBe(
      'FORBIDDEN',
    )
  })

  it('a manage grantee cannot re-delegate machine access', async () => {
    const manage = deps(user(COLLEAGUE), { grants: [{ subject: COLLEAGUE, verb: 'manage' }] })
    const input = { id: 'laptop', grantee: 'another-user', verb: 'use' }

    expect((await fleetAuthzFailure('machines.share', input, manage))?.code).toBe('FORBIDDEN')
    expect((await fleetAuthzFailure('machines.unshare', input, manage))?.code).toBe('FORBIDDEN')
    expect(await fleetAuthzFailure('machines.share', input, deps(user(OWNER)))).toBeUndefined()
  })

  it('admin custody obeys agent scope without conferring use, and preserves absent/forbidden', async () => {
    const admin = deps(user(COLLEAGUE), { role: 'admin' })
    const commands = ['machines.share', 'machines.unshare', 'machines.transferOwnership'] as const
    for (const name of commands) {
      expect(await fleetAuthzFailure(name, { id: 'laptop' }, admin)).toBeUndefined()
      expect((await fleetAuthzFailure(name, { id: 'missing' }, admin))?.code).toBe('NOT_FOUND')
    }
    expect(
      (await fleetAuthzFailure('discovery.scanMachine', { machineId: 'laptop' }, admin))?.code,
    ).toBe('FORBIDDEN')
    const agent: CommandPrincipal = {
      kind: 'agent',
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      agentSessionId: asSessionId('leaf'),
      chain: [asSessionId('parent')],
      onBehalfOf: COLLEAGUE,
      capability: {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'admin',
        scope: { kind: 'all' },
        actorSessionId: asSessionId('leaf'),
      },
    }
    const narrowed = {
      ...admin,
      principal: agent,
      ownership: { ...admin.ownership, delegatedMachines: () => new Set<string>() },
    }
    for (const name of commands) {
      expect((await fleetAuthzFailure(name, { id: 'laptop' }, narrowed))?.code).toBe('FORBIDDEN')
    }
    const unowned = deps(user(COLLEAGUE), { role: 'admin', owner: null })
    expect(await fleetAuthzFailure('machines.adopt', { id: 'laptop' }, unowned)).toBeUndefined()
    expect((await fleetAuthzFailure('machines.adopt', { id: 'missing' }, unowned))?.code).toBe(
      'NOT_FOUND',
    )
  })

  // -------------------------------------------------------------------------
  // TRANSFER OF OWNERSHIP (POD-1480)
  // -------------------------------------------------------------------------
  //
  // TWO PRINCIPALS IN EVERY CASE. A one-actor test cannot tell "the gate
  // enforces owner-only" from "there was only ever one person", and the positive
  // arm is asserted alongside each refusal so none of these can pass against a
  // gate that refuses everybody.

  it('owners and admins may transfer ownership, but delegated manage cannot', async () => {
    const input = { id: 'laptop', newOwnerUserId: COLLEAGUE }

    // The owner: admitted. Assert this FIRST — without it the three refusals
    // below are satisfied by a gate that refuses everyone.
    expect(
      await fleetAuthzFailure('machines.transferOwnership', input, deps(user(OWNER))),
    ).toBeUndefined()

    // A manage grantee holds every other manage-family command on this machine…
    const manage = deps(user(COLLEAGUE), { grants: [{ subject: COLLEAGUE, verb: 'manage' }] })
    expect(await fleetAuthzFailure('machines.revoke', anyInput, manage)).toBeUndefined()
    // …and still may not give the machine away. Delegated manage is not
    // authority over the root of the delegation.
    expect((await fleetAuthzFailure('machines.transferOwnership', input, manage))?.code).toBe(
      'FORBIDDEN',
    )
    expect((await fleetAuthzFailure('machines.transferOwnership', input, manage))?.message).toBe(
      'only the machine owner or an admin may change sharing',
    )

    // An INSTANCE ADMIN who does not own the machine cannot take it either
    // (D19.4b: not the first admin's Mac to hand out). `role: 'admin'` clears
    // the floor, so this refusal is the owner rule and not the floor.
    const admin = deps(user(COLLEAGUE), { role: 'admin' })

    expect(await fleetAuthzFailure('machines.transferOwnership', input, admin)).toBeUndefined()
  })

  it('requires an admin-grade caller with manage authority on the named target', async () => {
    const input = {
      targetMachineId: 'laptop',
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0',
      confirmation: 'TRANSFER SERVER' as const,
    }
    expect(await fleetAuthzFailure('machines.moveServer', input, deps(user(OWNER)))).toBeUndefined()

    const memberManage = deps(user(COLLEAGUE), {
      role: 'member',
      grants: [{ subject: COLLEAGUE, verb: 'manage' }],
    })
    expect((await fleetAuthzFailure('machines.moveServer', input, memberManage))?.code).toBe(
      'FORBIDDEN',
    )

    const adminManage = deps(user(COLLEAGUE), {
      role: 'admin',
      grants: [{ subject: COLLEAGUE, verb: 'manage' }],
    })
    expect(await fleetAuthzFailure('machines.moveServer', input, adminManage)).toBeUndefined()

    const admin = deps(user(COLLEAGUE), { role: 'admin' })
    expect(await fleetAuthzFailure('machines.moveServer', input, admin)).toBeUndefined()
  })

  it('naming yourself as the recipient does not make you the owner', async () => {
    // The gate reads the TARGET machine, never `newOwnerUserId`. If the
    // extractor read the recipient instead, a colleague could nominate
    // themselves and be gated against a machine they own.
    const colleagueOwns = deps(user(COLLEAGUE), {
      machines: ['laptop', COLLEAGUE],
      owner: COLLEAGUE,
    })
    expect(
      (
        await fleetAuthzFailure(
          'machines.transferOwnership',
          { id: 'laptop', newOwnerUserId: COLLEAGUE },
          deps(user(COLLEAGUE)),
        )
      )?.code,
    ).toBe('NOT_FOUND')
    // Non-vacuity: the same principal IS admitted on a machine it owns.
    expect(
      await fleetAuthzFailure(
        'machines.transferOwnership',
        { id: 'laptop', newOwnerUserId: OWNER },
        colleagueOwns,
      ),
    ).toBeUndefined()
  })

  it('an admin may transfer an unowned machine, while a member cannot see it', async () => {
    // A quarantined machine (D19.4b) has no owner to derive authority from, and
    // it is refused BEFORE the owner rule is reached: `machineVerbsFor` gives a
    // quarantine admin `see` and nothing else, so the `manage` check answers
    // FORBIDDEN. A member sees nothing at all and gets the absent-shaped answer.
    // Both arms refuse; adoption is a separate act with separate authority.
    const input = { id: 'laptop', newOwnerUserId: COLLEAGUE }
    const unownedAdmin = deps(user(OWNER), { owner: null, role: 'admin' })
    expect(
      await fleetAuthzFailure('machines.transferOwnership', input, unownedAdmin),
    ).toBeUndefined()
    // A genuine non-admin. Two different roles are in play and only one decides
    // this: `machineVerbsFor`'s quarantine arm reads the CAPABILITY role (an
    // `IssueRole`), while `deps.role` is the ACCOUNT role the floor consults.
    // `user()` hardcodes capability `admin`, so lowering the account role alone
    // would leave the caller admin-graded exactly where it matters.
    const memberPrincipal: CommandPrincipal = {
      kind: 'user',
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      user: COLLEAGUE,
      capability: { workspaceId: SELF_HOSTED_WORKSPACE_ID, role: 'worker', scope: { kind: 'all' } },
    }
    const unownedMember = deps(memberPrincipal, { owner: null, role: 'member' })
    expect(
      (await fleetAuthzFailure('machines.transferOwnership', input, unownedMember))?.code,
    ).toBe('NOT_FOUND')
    // Non-vacuity: the SAME command on an owned machine admits its owner.
    expect(
      await fleetAuthzFailure('machines.transferOwnership', input, deps(user(OWNER))),
    ).toBeUndefined()
  })

  // -------------------------------------------------------------------------
  // ADOPTION (POD-1494) — the act the case above leaves undone
  // -------------------------------------------------------------------------
  //
  // The test directly above establishes that an unowned machine is transferable
  // by NOBODY. These establish who may give it an owner instead, and each one
  // drives TWO principals for the reason stated at the top of this block: with a
  // single actor, "an admin may adopt" and "everyone may adopt" produce
  // identical output.

  it('only an ADMIN may adopt an unowned machine — a member is refused at the floor', async () => {
    const input = { id: 'laptop', newOwnerUserId: COLLEAGUE }

    // POSITIVE FIRST. An admin, on a machine with no owner: admitted. Without
    // this the refusals below are satisfied by a gate that refuses everybody —
    // which is precisely what `machines.transferOwnership` does on this exact
    // input, so the vacuous version of this test would look identical.
    const admin = deps(user(OWNER), { owner: null, role: 'admin' })
    expect(await fleetAuthzFailure('machines.adopt', input, admin)).toBeUndefined()

    // A SECOND, GENUINELY NON-ADMIN PRINCIPAL on the SAME machine. Both roles
    // are lowered for the reason the transfer test above documents: the
    // capability role is what `machineVerbsFor`'s quarantine arm reads, and
    // `user()` hardcodes it to `admin`, so lowering `deps.role` alone would
    // leave the caller admin-graded exactly where it decides.
    const memberPrincipal: CommandPrincipal = {
      kind: 'user',
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      user: COLLEAGUE,
      capability: { workspaceId: SELF_HOSTED_WORKSPACE_ID, role: 'worker', scope: { kind: 'all' } },
    }
    const member = deps(memberPrincipal, { owner: null, role: 'member' })
    const refusal = await fleetAuthzFailure('machines.adopt', input, member)
    expect(refusal?.code).toBe('FORBIDDEN')
    // The FLOOR refused, before the machine id was read — so a member learns
    // nothing about the machine, not even that it is unowned.
    expect(refusal?.message).toBe('machines.adopt requires an admin account')

    // And the member is not merely locked out of everything: the same principal
    // on the same machine is admitted by a command whose floor it does clear.
    // This is what separates "the floor fired" from "this principal is inert".
    expect(
      await fleetAuthzFailure(
        'machines.revoke',
        anyInput,
        deps(memberPrincipal, { owner: COLLEAGUE }),
      ),
    ).toBeUndefined()
  })

  it('an admin sees an owned machine but cannot adopt it', async () => {
    const input = { id: 'laptop', newOwnerUserId: COLLEAGUE }

    // Role admits management; the unowned precondition still refuses adoption.
    const otherPersonsMachine = deps(user(COLLEAGUE), { role: 'admin', owner: OWNER })
    const refusal = await fleetAuthzFailure('machines.adopt', input, otherPersonsMachine)
    expect(refusal?.code).toBe('FORBIDDEN')
    expect(refusal?.message).toBe('machine already has an owner — use transfer ownership')
    const neverPaired = await fleetAuthzFailure(
      'machines.adopt',
      { ...input, id: 'never-paired' },
      otherPersonsMachine,
    )
    expect(neverPaired?.code).toBe('NOT_FOUND')
    expect(neverPaired?.message).toBe("unknown machine 'never-paired'")

    // The OWNER of that machine is an admin too, and reaches further — past the
    // verb, into the declared precondition, which is where the "already owned"
    // rule lives. Two principals, two different refusal shapes, one rule.
    const ownerAdmin = deps(user(OWNER), { role: 'admin', owner: OWNER })
    const owned = await fleetAuthzFailure('machines.adopt', input, ownerAdmin)
    expect(owned?.code).toBe('FORBIDDEN')
    expect(owned?.message).toBe('machine already has an owner — use transfer ownership')

    // Non-vacuity: drop the owner and the SAME principal is admitted.
    expect(
      await fleetAuthzFailure(
        'machines.adopt',
        input,
        deps(user(OWNER), { role: 'admin', owner: null }),
      ),
    ).toBeUndefined()
  })

  it('the unowned precondition reads the LEDGER, not the machines row', async () => {
    // D19.4d makes `machines.owner_user_id` a PROJECTION of the enrollment
    // ledger, so the row can legitimately disagree with the ledger in the window
    // between an append and its projection. Every other test in this file has
    // the two agreeing, which means none of them can tell which one the gate
    // reads. These two separate them, in both directions.
    const input = { id: 'laptop', newOwnerUserId: COLLEAGUE }

    // ROW says unowned, LEDGER says COLLEAGUE owns it — a transfer appended and
    // has not projected yet. Reading the row would let an admin adopt a machine
    // that is, at this instant, somebody's. REFUSED.
    const staleNullRow = deps(user(OWNER), {
      role: 'admin',
      owner: null,
      effectiveOwner: COLLEAGUE,
    })
    expect((await fleetAuthzFailure('machines.adopt', input, staleNullRow))?.code).toBe('FORBIDDEN')

    // ROW still shows a departed owner, LEDGER has none — the machine is
    // adoptable and reading the row would refuse a legitimate adoption. Note the
    // admin needs `see`, which the owner-null arm of `machineVerbsFor` does not
    // grant here because the ROW is not null; OWNER holds it as the row's owner,
    // which is what makes this arm reach the precondition at all.
    const staleOwnedRow = deps(user(OWNER), { role: 'admin', owner: OWNER, effectiveOwner: null })
    expect(await fleetAuthzFailure('machines.adopt', input, staleOwnedRow)).toBeUndefined()
  })

  it('adoption gates the MACHINE, never the person it is adopted for', async () => {
    // Same extractor hazard `machines.transferOwnership` documents: if
    // FLEET_TARGETS read `newOwnerUserId`, an admin could name a machine id as
    // the recipient and be gated against the wrong subject entirely.
    const admin = deps(user(OWNER), { owner: null, role: 'admin', machines: ['laptop'] })
    // The recipient is a machine that does not exist; the TARGET still resolves.
    expect(
      await fleetAuthzFailure(
        'machines.adopt',
        { id: 'laptop', newOwnerUserId: 'nonexistent' },
        admin,
      ),
    ).toBeUndefined()
    // And an unknown TARGET is refused however good the recipient is.
    expect(
      (await fleetAuthzFailure('machines.adopt', { id: 'ghost', newOwnerUserId: COLLEAGUE }, admin))
        ?.code,
    ).toBe('NOT_FOUND')
  })

  it('a `use` grant admits the discovery family and NOT the manage family', async () => {
    const use = deps(user(COLLEAGUE), { grants: [{ subject: COLLEAGUE, verb: 'use' }] })

    expect(await fleetAuthzFailure('discovery.scanMachine', anyInput, use)).toBeUndefined()
    expect((await fleetAuthzFailure('machines.revoke', anyInput, use))?.code).toBe('FORBIDDEN')
  })

  it('an omitted machine selector is gated against the DEFAULT machine, not waved through', async () => {
    // `repos.add` with no `machineId` resolves `machines.defaultMachine()` in the
    // handler. If the gate treated "no selector" as "no machine", the whole repo
    // family would be ungated by simply leaving the field out.
    const colleague = deps(user(COLLEAGUE))
    expect((await fleetAuthzFailure('repos.add', { path: '/repo' }, colleague))?.code).toBe(
      'NOT_FOUND',
    )
    expect(
      await fleetAuthzFailure('repos.add', { path: '/repo' }, deps(user(OWNER))),
    ).toBeUndefined()
  })

  it('`machines.pairingCode` names no machine and is gated by its floor alone', async () => {
    // It carries no `machineVerb` (there is no machine yet), so a principal that
    // can see nothing still passes once the floor is met.
    expect(
      await fleetAuthzFailure('machines.pairingCode', {}, deps(user(COLLEAGUE), { role: 'admin' })),
    ).toBeUndefined()
  })

  it('the fleet-wide command is narrowed, not refused, while it can reach ANY machine', async () => {
    const two = { machines: ['laptop', 'workstation'] }
    // The colleague holds `use` on one of the two.
    const partial = deps(user(COLLEAGUE), {
      ...two,
      grants: [{ subject: COLLEAGUE, verb: 'use' }],
    })
    expect(await fleetAuthzFailure('discovery.refreshRepos', undefined, partial)).toBeUndefined()

    // …and is refused when it can reach none, rather than silently scanning
    // everybody's machines.
    const none = deps(user(COLLEAGUE), two)
    expect((await fleetAuthzFailure('discovery.refreshRepos', undefined, none))?.code).toBe(
      'NOT_FOUND',
    )
  })
})

/**
 * THE WIRING ARM. Every assertion above is about a function; these are about the
 * SERVED procedure, and they would all pass against a gate nothing calls if the
 * refusing case were missing. The refusal is produced by an unowned row.
 */
describe('the derived fleet router actually calls the gate', () => {
  async function caller(ownerUserId: string | null, opts: { stateDir?: string } = {}) {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'machine-one',
      hostname: 'host-one',
      tokenHash: 'h1',
      assignment: { server: false, agentExecution: true },
      ownerUserId: ownerUserId === null ? null : asUserId(ownerUserId),
    })
    const registry = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      pairing: new PairingManager({ store }),
    })
    await registry.modules.machines.ensureHostMachine('machine-under-test')
    await registry.modules.machines.attach(asMachineId('m1'), () => {})
    const actualQueryAsk = registry.modules.machineQueries.ask.bind(registry.modules.machineQueries)
    vi.spyOn(registry.modules.machineQueries, 'ask').mockImplementation(
      async (kind, machineId, request, options) =>
        kind.kind === 'checkout.scan'
          ? { repositories: [], diagnostics: [] }
          : await actualQueryAsk(kind, machineId, request, options),
    )
    const repos = new RepoRegistry(registry, registry.sessionStore)

    return {
      store,
      // Expose the service so tests can read database-backed effective ownership.
      registry,
      call: appRouter.createCaller({
        registry,
        repos,
        capability: OPERATOR,
        principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
          parentSessionOf: () => undefined,
        }),
      }),
    }
  }

  const edge = (verb: 'see' | 'use' | 'manage', resourceId = 'm1') => ({
    resourceKind: 'machine',
    resourceId,
    grantee: firstAdminMemberId(),
    verb,
    owner: 'someone-else',
    visibility: 'owned-compute',
    createdAt: '2026-07-30T00:00:00.000Z',
    actorKind: 'user',
    actorId: 'someone-else',
    onBehalfOf: 'someone-else',
  })

  it.each([
    'authorization',
    'service',
  ] as const)('logs a revoke %s refusal with authenticated actor and reason', async (stage) => {
    const { call, registry, store } = await caller(firstAdminMemberId())
    const sink = createRingBufferSink()
    const dispose = addSink(sink)
    const guard =
      stage === 'service'
        ? vi
            .spyOn(registry.modules.machines, 'revokeMachine')
            .mockRejectedValue(new Error('machine transition refused'))
        : undefined
    const id = stage === 'authorization' ? 'missing-machine' : 'm1'
    try {
      const error = await call.machines.revoke({ id }).catch((error: Error) => error)
      expect(error).toBeInstanceOf(Error)
      const reason = (error as Error).message
      expect(sink.snapshot().filter((record) => record.msg === 'machine revoke refused')).toEqual([
        expect.objectContaining({
          level: 'warn',
          machineId: id,
          stage,
          reason,
          actorKind: 'user',
          actorId: firstAdminMemberId(),
          onBehalfOf: firstAdminMemberId(),
        }),
      ])
      expect((await store.machines.getMachine('m1'))?.revokedAt).toBeNull()
      expect(
        (await store.settingsAudit.list()).filter((event) => event.command === 'machines.revoke'),
      ).toEqual([])
    } finally {
      guard?.mockRestore()
      dispose()
      await store.close()
    }
  })

  it('returns the retained revoked row without a refusal log on success', async () => {
    const { call, store } = await caller(firstAdminMemberId())
    const sink = createRingBufferSink()
    const dispose = addSink(sink)
    try {
      const rows = await call.machines.revoke({ id: 'm1' })
      expect(rows.find((row) => row.id === 'm1')).toMatchObject({
        revokedAt: expect.any(String),
        online: false,
      })
      expect(sink.snapshot().filter((record) => record.msg === 'machine revoke refused')).toEqual(
        [],
      )
    } finally {
      dispose()
      await store.close()
    }
  })

  it('renames a machine the caller owns', async () => {
    const { call } = await caller(firstAdminMemberId())
    await renameMachine(call, 'm1', 'renamed')
    expect((await call.machines.list()).find((m) => m.id === 'm1')?.name).toBe('renamed')
  })

  it('persists owner-issued grants with authenticated attribution and revokes them', async () => {
    const { call, store } = await caller(firstAdminMemberId())

    // Sharing has no route of its own (POD-6417): `sync.submit` is its door.
    const submit = async (command: string, input: unknown) =>
      SyncSubmitReply.parse(
        await call.sync.submit({
          mutationId: asMutationId(`mut_${command}_${Math.random()}`),
          command,
          version: 1,
          input,
        }),
      )
    expect(
      await submit('machines.share', {
        id: 'm1',
        grantee: COLLEAGUE,
        verb: 'use',
        acknowledgeSharedMachine: true,
      }),
    ).toMatchObject({ outcome: 'applied' })
    expect(
      (await store.grants.listForResource('machine', 'm1')).filter(
        (edge) => edge.grantee === COLLEAGUE,
      ),
    ).toEqual([
      expect.objectContaining({
        grantee: COLLEAGUE,
        verb: 'use',
        owner: firstAdminMemberId(),
        actorKind: 'user',
        // The actor id is the MEMBER id now. It read `'sole'` while the first
        // admin was `'user:sole'` and the attribution encoder split that on the
        // colon; a `mem_` id has no colon to split, so the whole id is the actor.
        actorId: firstAdminMemberId(),
        onBehalfOf: firstAdminMemberId(),
      }),
    ])

    expect(
      await submit('machines.unshare', { id: 'm1', grantee: COLLEAGUE, verb: 'use' }),
    ).toMatchObject({ outcome: 'applied' })
    expect(
      (await store.grants.listForResource('machine', 'm1')).filter(
        (edge) => edge.grantee === COLLEAGUE,
      ),
    ).toEqual([])
  })

  it('transfers ownership through the SERVED procedure, executing the projection tail', async () => {
    // THE ACCEPTANCE TEST FOR POD-1480. Until this command existed, the tail of
    // `transferOwnership` — row write, cache invalidate, broadcast — had no
    // caller that reached it: the one caller anywhere passed `skipRowUpdate`.
    // This drives the real derived tRPC procedure, so it also proves the
    // contract/registry/target wiring produced a procedure at all.
    const dir = mkdtempSync(join(tmpdir(), 'podium-fleet-transfer-'))
    try {
      const { call, store } = await caller(firstAdminMemberId(), { stateDir: dir })
      await memberFacts(store).create(
        {
          id: COLLEAGUE,
          displayName: 'Colleague',
          role: 'member',
          createdAt: '2026-07-30T00:00:00.000Z',
          disabledAt: null,
        },
        'hash',
      )

      const after = await call.machines.transferOwnership({
        id: 'm1',
        newOwnerUserId: COLLEAGUE,
      })

      // The row moved — the projection half of D19.4d, which no caller had ever
      // reached before this command existed.
      expect(await store.machines.custodian('m1')).toBe(COLLEAGUE)
      // Role preserves manage after transfer; execution still needs consent.
      expect(after.map((m) => m.id)).toContain('m1')
      await renameMachine(call, 'm1', 'not-mine-anymore')
      expect((await store.machines.getMachine('m1'))?.name).toBe('not-mine-anymore')
      await expect(call.discovery.scanMachine({ machineId: 'm1' })).rejects.toThrow(
        /do not have access/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an admin takes over another member machine through the served procedure', async () => {
    const { call, store } = await caller(COLLEAGUE)
    const after = await call.machines.transferOwnership({
      id: 'm1',
      newOwnerUserId: firstAdminMemberId(),
    })
    expect(await store.machines.custodian('m1')).toBe(firstAdminMemberId())
    expect((await store.settingsAudit.list()).at(-1)).toMatchObject({
      command: 'takeover',
      onBehalfOf: firstAdminMemberId(),
    })
    expect(after.find((machine) => machine.id === 'm1')?.owned).toBe(true)
  })

  it('supersedes through the served procedure and projects admin recovery authority', async () => {
    const { call, store } = await caller(firstAdminMemberId())
    await store.machines.upsertMachine({
      id: asMachineId('replacement'),
      name: 'replacement',
      hostname: 'other.local',
      tokenHash: 'hash',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    const before = await call.machines.list()
    expect(before.find((row) => row.id === 'm1')?.supersedable).toBe(true)
    await expect(call.machines.supersede({ id: 'm1', replacementId: 'missing' })).rejects.toThrow()
    const after = await call.machines.supersede({ id: 'm1', replacementId: 'replacement' })
    expect(after.find((row) => row.id === 'm1')).toMatchObject({
      supersededBy: 'replacement',
      supersedable: false,
      use: 'denied',
    })
    expect((await store.settingsAudit.list()).at(-1)?.command).toBe('machines.supersede')
  })

  it('ADOPTS an unowned machine through the SERVED procedure, and the ledger holds it', async () => {
    // THE ACCEPTANCE TEST FOR POD-1494, and the counterfactual for every
    // decision-level adoption test above: those drive a function, and a function
    // nothing calls refuses nothing. This drives the real derived procedure, so
    // it also proves the contract/registry/target wiring produced one at all —
    // the exact defect class POD-1479 found on `transferOwnership`.
    //
    // `caller(null)` is an UNOWNED row: the machine every other test in this
    // block uses to produce a refusal is the one adoption is FOR.
    const dir = mkdtempSync(join(tmpdir(), 'podium-fleet-adopt-'))
    try {
      const { call, store, registry } = await caller(null, { stateDir: dir })
      await memberFacts(store).create(
        {
          id: COLLEAGUE,
          displayName: 'Colleague',
          role: 'member',
          createdAt: '2026-07-30T00:00:00.000Z',
          disabledAt: null,
        },
        'hash',
      )
      expect(await store.machines.custodian('m1')).toBeNull()

      const after = await call.machines.adopt({ id: 'm1', newOwnerUserId: COLLEAGUE })

      // The projection moved…
      expect(await store.machines.custodian('m1')).toBe(COLLEAGUE)
      // …and the LEDGER — the commit point — is what it moved from.
      expect(await registry.modules.machines.effectiveOwner(asMachineId('m1'))).toBe(COLLEAGUE)
      expect(after.map((m) => m.id)).toContain('m1')

      // Adoption ends the unowned state, so a repeat is refused by its precondition.
      await expect(call.machines.adopt({ id: 'm1', newOwnerUserId: COLLEAGUE })).rejects.toThrow(
        /already has an owner/,
      )
      expect(await store.machines.custodian('m1')).toBe(COLLEAGUE)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('served adoption follows the database when a compatibility transfer skips its write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-fleet-adopt-database-'))
    try {
      const { call, store, registry } = await caller(null, { stateDir: dir })
      await registry.modules.machines.transferOwnership(asMachineId('m1'), COLLEAGUE, {
        skipRowUpdate: true,
      })
      expect(await store.machines.custodian('m1')).toBeNull()
      expect(await registry.modules.machines.effectiveOwner(asMachineId('m1'))).toBeNull()
      await call.machines.adopt({ id: 'm1', newOwnerUserId: OWNER })
      expect(await store.machines.custodian('m1')).toBe(OWNER)
      expect(await registry.modules.machines.effectiveOwner(asMachineId('m1'))).toBe(OWNER)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an admin manages an unowned row without use', async () => {
    const { call, store } = await caller(null)
    await renameMachine(call, 'm1', 'renamed')
    expect((await store.machines.getMachine('m1'))?.name).toBe('renamed')
    const rows = await call.machines.list()
    expect(rows.find((m) => m.id === 'm1')).toMatchObject({
      unowned: true,
      adoptable: true,
      use: 'denied',
    })
  })

  it('explicit adoption defaults to the authenticated human', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-fleet-self-adopt-'))
    try {
      const { call, store } = await caller(null, { stateDir: dir })
      await call.machines.adopt({ id: 'm1' })
      expect(await store.machines.custodian('m1')).toBe(OWNER)
      expect((await call.machines.list()).find((m) => m.id === 'm1')).toMatchObject({
        unowned: false,
        adoptable: false,
        owned: true,
        use: 'granted',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('admin manage permits repository registration but not execution on an unowned machine', async () => {
    const { call } = await caller(null)
    await call.repos.add({ path: '/tmp/x', machineId: 'm1' })
    await expect(call.discovery.scanMachine({ machineId: 'm1' })).rejects.toThrow(
      /do not have access/,
    )
  })

  it('an authoritative database null grantee is unowned in the client projection', async () => {
    const { call, store, registry } = await caller(OWNER)
    await store.machines.setMachineOwner('m1', null)
    expect(await registry.modules.machines.effectiveOwner(asMachineId('m1'))).toBeNull()
    expect((await call.machines.list()).find((m) => m.id === 'm1')).toMatchObject({
      unowned: true,
      adoptable: true,
      owned: false,
      use: 'denied',
    })
    await call.machines.adopt({ id: 'm1' })
    expect(await registry.modules.machines.effectiveOwner(asMachineId('m1'))).toBe(OWNER)
  })

  it('admin manage survives removal of a share without granting use', async () => {
    const { call, store } = await caller('someone-else')
    await renameMachine(call, 'm1', 'before')
    await store.grants.upsert(edge('manage'))
    await store.grants.remove('machine', 'm1', firstAdminMemberId(), 'manage')
    await renameMachine(call, 'm1', 'after')
    expect((await store.machines.getMachine('m1'))?.name).toBe('after')
    await expect(call.discovery.scanMachine({ machineId: 'm1' })).rejects.toThrow(
      /do not have access/,
    )
  })

  it('a `manage` grant does not carry `use`: discovery on the same machine is still refused', async () => {
    const { call, store } = await caller('someone-else')
    await store.grants.upsert(edge('manage'))

    // Visible now (any verb implies `see`), so the refusal is FORBIDDEN-shaped
    // rather than the unknown-machine wording — the M2 line, at the router.
    await expect(call.discovery.scanMachine({ machineId: 'm1' })).rejects.toThrow(
      /do not have access/,
    )
  })

  it("the machine's last scan is read under the scan's gate: `use`, live (POD-6396)", async () => {
    const { call, store } = await caller('someone-else')
    // Somebody's finished scan of m1: a listing of that machine's disk.
    const id = 'eff_00000000-0000-4000-8000-000000006396'
    const now = Date.now()
    await store.effects.insert(
      fixtureWriteScope(),
      {
        id,
        kind: MACHINE_SCAN_KIND,
        target: { kind: 'machine', id: 'm1' },
        input: { deep: true },
        deadlineAt: now + 60_000,
        createdBy: null,
      },
      now,
    )
    await store.effects.claim(fixtureWriteScope(), id, now)
    const scan = { machineId: 'm1', repos: [{ path: '/home/o/secret', status: 'candidate' }] }
    await store.effects.settle(fixtureWriteScope(), id, 'succeeded', { result: scan }, now)

    await store.grants.upsert(edge('manage'))
    await expect(call.discovery.lastMachineScan({ machineId: 'm1' })).rejects.toThrow(
      /do not have access/,
    )
    await store.grants.upsert(edge('use'))
    expect(await call.discovery.lastMachineScan({ machineId: 'm1' })).toEqual(scan)
  })
})

/**
 * THE PAIRING PATH, END TO END — the one that broke first.
 *
 * `PairingGrant.ownerUserId` is stamped at MINT, from the transport principal,
 * and carried opaquely to redeem. The first version of this change added the
 * field and never set it, and every freshly paired machine came out UNOWNED and
 * therefore unusable — caught by `server.role.test.ts` driving a real pair
 * handshake. That is the regression these two cases pin, and they pin it at the
 * seam rather than through an HTTP server.
 */
describe('a paired machine belongs to whoever minted its code', () => {
  const pairer = asUserId('user:pairer')
  async function service() {
    const store = await openTestStore(':memory:')
    await memberFacts(store).create(
      {
        id: pairer,
        displayName: 'Pairer',
        role: 'admin',
        createdAt: new Date().toISOString(),
        disabledAt: null,
      },
      'hash',
    )
    const registry = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      installationId: 'installation-test',
      pairing: new PairingManager({ store, installationId: 'installation-test' }),
    })
    return { store, machines: registry.modules.machines }
  }

  const pairFrame = (code: string) => ({
    type: 'pair' as const,
    code,
    publicKey: publicKeyWire(mintSigningKeyPair()),
    machineId: asMachineId('joiner'),
    hostname: 'joiner.local',
    name: 'joiner',
  })

  it('the pairer named at mint becomes the owner of the machine that redeems the code', async () => {
    const { store, machines } = await service()
    try {
      const code = await machines.mintPairingCode({ ownerUserId: pairer })
      expect((await machines.authenticateDaemon(pairFrame(code))).ok).toBe(true)
      expect(await store.machines.custodian('joiner')).toBe(pairer)
    } finally {
      await store.close()
    }
  })

  it('refuses a code without a pairer before creating a machine row', async () => {
    const { store, machines } = await service()
    try {
      const code = await machines.mintPairingCode({})
      expect(await machines.authenticateDaemon(pairFrame(code))).toEqual({
        ok: false,
        reason: 'unknown machine — re-pair',
      })
      expect(await store.machines.getMachine('joiner')).toBeUndefined()
      // Refused enrollment has no visible identity and confers no authority.
      expect(
        (
          await fleetAuthzFailure(
            'machines.revoke',
            { id: 'joiner' },
            deps(user(OWNER), { machines: [] }),
          )
        )?.code,
      ).toBe('NOT_FOUND')
    } finally {
      await store.close()
    }
  })
})

describe('explicit replacement pairing authority', () => {
  it('admits the retained identity grantee but refuses another member', async () => {
    const input = { replaceMachineId: 'laptop' }
    expect(
      await fleetAuthzFailure('machines.pairingCode', input, deps(user(OWNER), { role: 'member' })),
    ).toBeUndefined()
    expect(
      await fleetAuthzFailure(
        'machines.pairingCode',
        input,
        deps(user(COLLEAGUE), { role: 'member' }),
      ),
    ).toMatchObject({ code: 'FORBIDDEN' })
    // A new enrollment is any member's own (POD-6883).
    expect(
      await fleetAuthzFailure('machines.pairingCode', {}, deps(user(OWNER), { role: 'member' })),
    ).toBeUndefined()
  })
})

it('supersession fleet gate checks both supplied identities after the admin floor', async () => {
  const input = { id: 'laptop', replacementId: 'replacement' }
  expect(
    (
      await fleetAuthzFailure(
        'machines.supersede',
        input,
        deps(user(OWNER), { role: 'member', machines: ['laptop', 'replacement'] }),
      )
    )?.code,
  ).toBe('FORBIDDEN')
  expect(
    await fleetAuthzFailure(
      'machines.supersede',
      input,
      deps(user(OWNER), { role: 'admin', machines: ['laptop', 'replacement'] }),
    ),
  ).toBeUndefined()
  expect(
    (await fleetAuthzFailure('machines.supersede', input, deps(user(OWNER), { role: 'admin' })))
      ?.code,
  ).toBe('NOT_FOUND')
})
