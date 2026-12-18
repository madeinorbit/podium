import { describe, expect, it } from 'vitest'
import { ControlMessage, DaemonMessage } from '../daemon'
import {
  canonicalServerTransferManifest,
  SERVER_MOVE_CAPABILITY,
  SERVER_MOVE_VAULT_KEY_CAPABILITY,
  SERVER_TRANSFER_FORMAT_VERSION,
  SERVER_TRANSFER_MAX_CHUNK_BYTES,
  ServerTransferChunkRequestMessage,
  ServerTransferErrorCode,
  ServerTransferManifest,
  ServerTransferPromoteRequestMessage,
  ServerTransferResultMessage,
  ServerTransferValidateRequestMessage,
  serverTransferStreamBytes,
} from './index'
import { CONTROL_PLANE_CLASS, DAEMON_PLANE_CLASS } from './message-class'

const transferId = '00000000-0000-4000-8000-000000000001'
const operationId = 'operation-1'
const manifestDigest = 'a'.repeat(64)
const pkg = {
  digest: 'b'.repeat(64),
  manifestBytes: 300,
  parts: 4,
  partBytes: 9_000,
  workspaceId: 'local',
}
const manifest = {
  formatVersion: SERVER_TRANSFER_FORMAT_VERSION,
  operationId,
  transferId,
  sourceInstanceId: 'source-instance',
  sourceMachineId: 'source-machine',
  targetMachineId: 'target-machine',
  appVersion: '2026.8.10',
  schemaLevel: 'level-1/0001_schema',
  package: pkg,
  requiredBytes: 100_000,
} satisfies ServerTransferManifest

describe('server transfer protocol', () => {
  it('names a workspace package by its manifest, or none for the reservation (POD-9043)', () => {
    expect(SERVER_TRANSFER_FORMAT_VERSION).toBe(2)
    expect(SERVER_MOVE_CAPABILITY).toBe('server-move.v2')
    expect(ServerTransferManifest.parse(manifest)).toEqual(manifest)
    expect(ServerTransferManifest.parse({ ...manifest, package: null }).package).toBeNull()
    // The stream is the package's manifest, then its parts.
    expect(serverTransferStreamBytes(manifest)).toBe(9_300)
    expect(serverTransferStreamBytes({ ...manifest, package: null })).toBe(0)
    // No file list and no size cap: a package of any size is named by its digest.
    expect(
      ServerTransferManifest.safeParse({
        ...manifest,
        package: { ...pkg, partBytes: 8 * 1024 * 1024 * 1024 },
      }).success,
    ).toBe(true)
    expect(ServerTransferManifest.safeParse({ ...manifest, formatVersion: 1 }).success).toBe(false)
  })

  it('binds every manifest identity and version field into the canonical digest input', () => {
    const variants = [
      { ...manifest, formatVersion: 3 },
      { ...manifest, operationId: 'operation-2' },
      { ...manifest, transferId: '00000000-0000-4000-8000-000000000002' },
      { ...manifest, sourceInstanceId: 'other-instance' },
      { ...manifest, sourceMachineId: 'other-source' },
      { ...manifest, targetMachineId: 'other-target' },
      { ...manifest, appVersion: 'other-app' },
      { ...manifest, schemaLevel: 'other-level' },
      { ...manifest, requiredBytes: 4 },
      { ...manifest, package: null },
      { ...manifest, package: { ...pkg, digest: 'c'.repeat(64) } },
      { ...manifest, package: { ...pkg, manifestBytes: 301 } },
      { ...manifest, package: { ...pkg, parts: 5 } },
      { ...manifest, package: { ...pkg, partBytes: 9_001 } },
      { ...manifest, package: { ...pkg, workspaceId: 'other' } },
    ]
    const canonical = canonicalServerTransferManifest(manifest)
    expect(
      variants.every((variant) => canonicalServerTransferManifest(variant as never) !== canonical),
    ).toBe(true)
  })

  it('registers every transfer operation on the authenticated command planes', () => {
    const common = { requestId: 'request-1', transferId, manifestDigest }
    const requests = [
      {
        type: 'serverTransferPrepareRequest',
        ...common,
        manifest,
        publicUrl: 'https://podium.example.com',
        bindHost: '0.0.0.0',
        reachabilityToken: 'r'.repeat(64),
        port: 24_444,
      },
      {
        type: 'serverTransferChunkRequest',
        ...common,
        part: 'manifest',
        offset: 0,
        data: 'eA==',
        expectedLength: 1,
      },
      { type: 'serverTransferValidateRequest', ...common },
      {
        type: 'serverTransferPromoteRequest',
        ...common,
        publicUrl: 'https://podium.example.com',
        bindHost: '0.0.0.0',
        port: 24_444,
        targetMode: 'server',
        idempotencyKey: 'promote-once',
      },
      { type: 'serverTransferAbortRequest', ...common, reason: 'cleanup' },
      { type: 'serverTransferInspectRequest', ...common },
      {
        type: 'serverEndpointProbeRequest',
        ...common,
        publicUrl: 'https://podium.example.com',
        reachabilityToken: 'r'.repeat(64),
        targetMachineId: 'target-machine',
      },
      {
        type: 'serverEndpointCommitRequest',
        requestId: common.requestId,
        transferId,
        publicUrl: 'https://podium.example.com',
        targetMachineId: 'target-machine',
      },
      { type: 'serverEndpointResumeRequest', requestId: common.requestId, transferId },
    ]

    for (const request of requests) {
      expect(ControlMessage.safeParse(request).success, request.type).toBe(true)
      expect(CONTROL_PLANE_CLASS[request.type as keyof typeof CONTROL_PLANE_CLASS]).toBe(
        'control.command',
      )
    }
    expect(requests.map((request) => request.type)).toEqual([
      'serverTransferPrepareRequest',
      'serverTransferChunkRequest',
      'serverTransferValidateRequest',
      'serverTransferPromoteRequest',
      'serverTransferAbortRequest',
      'serverTransferInspectRequest',
      'serverEndpointProbeRequest',
      'serverEndpointCommitRequest',
      'serverEndpointResumeRequest',
    ])
    expect(DAEMON_PLANE_CLASS.serverTransferResult).toBe('control.command')
    expect(DAEMON_PLANE_CLASS.serverEndpointResult).toBe('control.command')
  })

  it('carries the vault data keys and their check values only in validation', () => {
    const validate = {
      type: 'serverTransferValidateRequest',
      requestId: 'request-1',
      transferId,
      manifestDigest,
    } as const
    const key = 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=' // 32 bytes
    const check = 'c'.repeat(64)
    // Absent (an empty vault) and null both parse.
    expect(ServerTransferValidateRequestMessage.parse(validate)).not.toHaveProperty('vaultDataKey')
    expect(
      ServerTransferValidateRequestMessage.parse({ ...validate, vaultDataKey: null }).vaultDataKey,
    ).toBeNull()
    expect(
      ServerTransferValidateRequestMessage.parse({
        ...validate,
        vaultDataKey: key,
        vaultCheck: check,
        installVaultDataKey: key,
        installVaultCheck: check,
      }),
    ).toMatchObject({ vaultDataKey: key, vaultCheck: check, installVaultDataKey: key })
    // A key must be 32 bytes of base64, and a check a SHA-256 HMAC in hex.
    expect(
      ServerTransferValidateRequestMessage.safeParse({
        ...validate,
        vaultDataKey: 'AAAAAAAAAAAAAAAAAAAAAA==', // 16 bytes
        vaultCheck: check,
      }).success,
    ).toBe(false)
    expect(
      ServerTransferValidateRequestMessage.safeParse({
        ...validate,
        vaultDataKey: key,
        vaultCheck: 'not-hex',
      }).success,
    ).toBe(false)
    // Promotion carries no key at all: a key field there is dropped, never read.
    const promote = ServerTransferPromoteRequestMessage.parse({
      type: 'serverTransferPromoteRequest',
      requestId: 'request-1',
      transferId,
      manifestDigest,
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0',
      port: 24_444,
      targetMode: 'server',
      idempotencyKey: 'promote-once',
      vaultDataKey: key,
    })
    expect(promote).not.toHaveProperty('vaultDataKey')
    expect(
      ServerTransferResultMessage.parse({
        type: 'serverTransferResult',
        requestId: 'request-1',
        transferId,
        operation: 'validate',
        ok: false,
        state: 'staging',
        vaultCheck: check,
        errorCode: 'refused',
      }).vaultCheck,
    ).toBe(check)
    // The import runs on after the answer.
    expect(
      ServerTransferResultMessage.parse({
        type: 'serverTransferResult',
        requestId: 'request-1',
        transferId,
        operation: 'validate',
        ok: true,
        state: 'importing',
      }).state,
    ).toBe('importing')
    expect(ServerTransferErrorCode.safeParse('import-failed').success).toBe(true)
    expect(SERVER_MOVE_VAULT_KEY_CAPABILITY).toBe('server-move.vault-key.v1')
  })

  it('pins strong promoted proof and stable recovery metadata on the single result family', () => {
    const result = {
      type: 'serverTransferResult',
      requestId: 'request-1',
      transferId,
      operation: 'status',
      ok: true,
      state: 'promoted',
      manifestDigest,
      sourceMachineId: 'source-machine',
      publicUrl: 'https://podium.example.com',
      idempotent: true,
      targetCapability: 'server-only',
      buildVersion: '2026.8.10',
      wireSchemaDigest: 'wire-v1',
      space: { availableBytes: 20, requiredBytes: 10, sufficient: true },
      proof: {
        operationId,
        transferId,
        manifestDigest,
        targetMachineId: 'target-machine',
        feedId: 'feed-1',
        feedEpoch: 'epoch-1',
        schemaVersion: 'schema-1',
        buildVersion: '2026.8.10',
      },
      servingProof: {
        operationId,
        transferId,
        manifestDigest,
        targetMachineId: 'target-machine',
        feedId: 'feed-1',
        feedEpoch: 'epoch-1',
        schemaVersion: 'schema-1',
        buildVersion: '2026.8.10',
        publicUrl: 'https://podium.example.com',
        bindHost: '0.0.0.0',
        port: 24_444,
        health: 'serving',
      },
    } as const

    expect(DaemonMessage.safeParse(result).success).toBe(true)
    expect(ServerTransferResultMessage.parse(result)).toEqual(result)
  })

  it('bounds decoded chunks and keeps error codes machine-readable', () => {
    const data = 'A'.repeat(Math.ceil(SERVER_TRANSFER_MAX_CHUNK_BYTES / 3) * 4)
    const valid = {
      type: 'serverTransferChunkRequest',
      requestId: 'chunk-max',
      transferId,
      manifestDigest,
      part: 3,
      offset: 0,
      data,
      expectedLength: SERVER_TRANSFER_MAX_CHUNK_BYTES,
    } as const
    expect(ServerTransferChunkRequestMessage.safeParse(valid).success).toBe(true)
    expect(
      ServerTransferChunkRequestMessage.safeParse({
        ...valid,
        expectedLength: SERVER_TRANSFER_MAX_CHUNK_BYTES + 1,
      }).success,
    ).toBe(false)
    expect(
      ServerTransferChunkRequestMessage.safeParse({
        ...valid,
        data: `${data}AAAA`,
      }).success,
    ).toBe(false)
    // A part is the package's manifest or a numbered part; never a path.
    expect(
      ServerTransferChunkRequestMessage.safeParse({ ...valid, part: 'podium.db' }).success,
    ).toBe(false)
    expect(ServerTransferErrorCode.safeParse('uncertain-commit').success).toBe(true)
    expect(ServerTransferErrorCode.safeParse('free-form failure').success).toBe(false)
  })
})
