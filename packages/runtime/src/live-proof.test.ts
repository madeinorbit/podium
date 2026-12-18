import {
  LIVE_WHERE_PROOF_DOMAIN,
  liveWhereTranscript,
  MACHINE_PROOF_HEADER,
  machineHelloTranscript,
  parseMachineProof,
} from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { liveWhereChallenge, machineLiveProofHeaders } from './live-proof'

describe("a machine's proof on the live directory", () => {
  it('is a hello challenge with the directory domain in place of the installation id', () => {
    const challenge = liveWhereChallenge({ machineId: 'm_1', selector: 'ws_1', issuedAtMs: 1_000 })
    expect(challenge).toEqual({
      type: 'machineChallenge',
      machineId: 'm_1',
      installationId: LIVE_WHERE_PROOF_DOMAIN,
      connectionId: 'ws_1',
      nonce: '1000',
      expiresAtMs: 61_000,
    })
    // Its hello transcript is exactly what the server checks.
    for (const selector of ['ws_1', ''])
      expect(
        machineHelloTranscript(
          liveWhereChallenge({ machineId: 'm_1', selector, issuedAtMs: 1_000 }),
        ),
      ).toBe(liveWhereTranscript({ machineId: 'm_1', selector, issuedAtMs: 1_000 }))
    // No selector (a self-hosted server): the challenge still parses as one.
    expect(
      liveWhereChallenge({ machineId: 'm_1', selector: '', issuedAtMs: 1_000 }).connectionId,
    ).toBe('-')
  })

  it('signs that challenge with the hello signer and sends the key form', async () => {
    const signed: string[] = []
    const headers = await machineLiveProofHeaders({
      machineId: 'm_1',
      credential: { kind: 'machineKey' },
      selector: 'ws_1',
      now: () => 5_000,
      sign: (challenge) => {
        signed.push(machineHelloTranscript(challenge))
        return 'sig'
      },
    })
    expect(signed).toEqual([
      JSON.stringify(['hello-v1', 'm_1', LIVE_WHERE_PROOF_DOMAIN, 'ws_1', '5000']),
    ])
    expect(parseMachineProof(headers[MACHINE_PROOF_HEADER] ?? null)).toEqual({
      kind: 'key',
      machineId: 'm_1',
      issuedAtMs: 5_000,
      signature: 'sig',
    })
  })

  it('sends a bearer machine its token form, unsigned', async () => {
    const headers = await machineLiveProofHeaders({
      machineId: 'm_1',
      credential: { kind: 'machineToken', token: 'secret' },
      selector: '',
      sign: () => {
        throw new Error('a token proof signs nothing')
      },
    })
    expect(parseMachineProof(headers[MACHINE_PROOF_HEADER] ?? null)).toEqual({
      kind: 'token',
      machineId: 'm_1',
      token: 'secret',
    })
  })

  it('sends a pairing machine its code, which the directory peeks without spending', async () => {
    const headers = await machineLiveProofHeaders({
      machineId: 'm_1',
      credential: { kind: 'pairCode', code: 'ABCD-1234' },
      selector: 'ws_1',
      sign: () => {
        throw new Error('a pair proof signs nothing')
      },
    })
    expect(parseMachineProof(headers[MACHINE_PROOF_HEADER] ?? null)).toMatchObject({
      kind: 'pair',
      machineId: 'm_1',
    })
  })
})
