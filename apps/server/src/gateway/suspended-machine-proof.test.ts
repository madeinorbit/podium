/**
 * A SUSPENDED WORKSPACE'S MACHINE PROVES ITS KEY ON ONE ROW (POD-8491,
 * suspended-machine-proof.ts, store/machines.ts `proveMachineHello`): the live handshake's
 * challenge and signature check, verify-only, over the machine's one row: one statement, no
 * write. Only a proven machine is established (and then told its workspace's state); a wrong key,
 * an unknown or revoked machine, and a pairing code are refused as an unknown machine is.
 */
import { createHash } from 'node:crypto'
import { asMachineId, asUserId, type MachineId } from '@podium/model'
import {
  DAEMON_WIRE_VERSION,
  type MachineChallenge,
  machineHelloTranscript,
} from '@podium/protocol'
import { machinePublicKeyWire, signWithMachine } from '@podium/runtime/machine-credential'
import { mintSigningKeyPair } from '@podium/runtime/signing'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { workspaceQueries } from '../store/executor/sync-drizzle'
import { memberFacts } from '../store/fixtures/test-support'
import { proveMachineHello } from '../store/machines'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'
import { createDaemonAcceptor, prepareDaemonFrame } from './peer-handshake'
import { suspendedMachineAuthenticator } from './suspended-machine-proof'

const machineId = asMachineId('suspended-machine')
const member = asUserId('suspended-member')
const key = mintSigningKeyPair()
const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const hello = (credential: unknown, id: string = machineId) =>
  JSON.stringify({
    type: 'peerHello',
    v: DAEMON_WIRE_VERSION,
    peerRole: 'machine',
    caps: [],
    credential,
    claims: { machineId: id, hostname: 'box' },
  })
const keyHello = (id: string = machineId) => hello({ kind: 'machineKey', machineHint: id }, id)
const proofHello = (challenge: MachineChallenge, signer = key) =>
  hello(
    {
      kind: 'machineKey',
      machineHint: challenge.machineId,
      proof: {
        nonce: challenge.nonce,
        connectionId: challenge.connectionId,
        installationId: challenge.installationId,
        signature: signWithMachine(signer, machineHelloTranscript(challenge)),
      },
    },
    challenge.machineId,
  )

async function world() {
  const store = await openTestStore(':memory:')
  stores.push(store)
  await memberFacts(store).create(
    {
      id: member,
      displayName: 'Owner',
      role: 'member',
      createdAt: new Date().toISOString(),
      disabledAt: null,
    },
    'unused',
  )
  expect(
    await store.machines.enrollMachine({
      id: machineId,
      name: 'box',
      hostname: 'box',
      tokenHash: '',
      credentialKind: 'ed25519',
      publicKey: machinePublicKeyWire(key),
      ownerUserId: member,
      podiumManaged: true,
      assignment: { server: false, agentExecution: true },
      assignmentEvidence: { version: 1, source: 'test', requestId: 'test' },
    }),
  ).toBe(true)
  let serial = 0
  const acceptor = () =>
    createDaemonAcceptor({
      machines: suspendedMachineAuthenticator({
        installationId: 'installation-a',
        prove: (id: MachineId, proof) =>
          proveMachineHello(workspaceQueries(store.database.queries, store.workspaceId), id, proof),
      }),
      connectionId: `suspended-${++serial}`,
      verifyOnly: true,
    })
  return { store, acceptor }
}

async function challengeOf(acceptor: ReturnType<typeof createDaemonAcceptor>, id?: string) {
  const { outcome } = await prepareDaemonFrame(acceptor, keyHello(id))
  if (outcome.kind !== 'challenge') throw new Error(`no challenge: ${JSON.stringify(outcome)}`)
  return outcome.reply
}

describe("a suspended workspace's machine proves its key", () => {
  it('establishes a proven machine with one read of its row, and writes nothing', async () => {
    const { store, acceptor } = await world()
    const connection = acceptor()
    const challenge = await challengeOf(connection)
    const tally = await countStatements(store, () =>
      prepareDaemonFrame(connection, proofHello(challenge)),
    )
    expect(tally.result.outcome.kind).toBe('established')
    expect(tally.statements).toBe(1)
    for (const query of tally.byQuery.keys()) expect(query).toMatch(/^select\b/i)
  })

  it('proves a token on a bearer-hash row the same way', async () => {
    const { store, acceptor } = await world()
    const old = asMachineId('suspended-old-machine')
    await store.machines.upsertMachine({
      id: old,
      name: 'old',
      hostname: 'old',
      ownerUserId: member,
      tokenHash: createHash('sha256').update('stage-1-token').digest('hex'),
    })
    const token = (value: string) =>
      hello({ kind: 'machineToken', token: value, machineHint: old }, old)
    expect((await prepareDaemonFrame(acceptor(), token('stage-1-token'))).outcome.kind).toBe(
      'established',
    )
    expect((await prepareDaemonFrame(acceptor(), token('another-token'))).outcome.kind).toBe(
      'rejected',
    )
  })

  it('refuses a wrong key, an unknown machine and a pairing code as an unknown machine', async () => {
    const { acceptor } = await world()
    const wrong = acceptor()
    const answers = [
      (await prepareDaemonFrame(wrong, proofHello(await challengeOf(wrong), mintSigningKeyPair())))
        .outcome,
    ]
    const stranger = acceptor()
    answers.push(
      (await prepareDaemonFrame(stranger, proofHello(await challengeOf(stranger, 'nobody'))))
        .outcome,
    )
    answers.push(
      (
        await prepareDaemonFrame(
          acceptor(),
          hello({ kind: 'pairCode', code: 'ANYCODE', publicKey: machinePublicKeyWire(key) }),
        )
      ).outcome,
    )
    for (const outcome of answers) {
      expect(outcome).toMatchObject({
        kind: 'rejected',
        reply: { type: 'peerHelloRejected', reason: 'auth-failed' },
      })
    }
  })

  it('refuses a revoked machine', async () => {
    const { store, acceptor } = await world()
    await store.machines.revokeMachine(machineId)
    const revoked = acceptor()
    expect(
      (await prepareDaemonFrame(revoked, proofHello(await challengeOf(revoked)))).outcome.kind,
    ).toBe('rejected')
  })
})
