import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import {
  transferHandoffPackage,
  verifiedBundleBases,
  verifiedCommonBundleBases,
} from './handoff-transfer'

it('stages self-hosted packages in the workspace folder and removes them after a failed push', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-workspace-'))
  const prior = process.env.PODIUM_STATE_DIR
  process.env.PODIUM_STATE_DIR = root
  const payload = Buffer.from('local package')
  const dir = join(root, 'handoff', SELF_HOSTED_WORKSPACE_ID)
  try {
    await expect(
      transferHandoffPackage({
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        stageToken: asSessionId('same-session'),
        sourceMachineId: asMachineId('source'),
        targetMachineId: asMachineId('target'),
        sourceStagePath: '/package.tgz',
        sizeBytes: payload.length,
        rpc: {
          handoffReadChunk: async () => ({ ok: true, data: payload.toString('base64') }),
          handoffWriteChunk: async () => {
            const files = readdirSync(dir)
            expect(files).toHaveLength(1)
            expect(readFileSync(join(dir, files[0]!)).equals(payload)).toBe(true)
            return { ok: false, error: 'target disconnected' }
          },
        },
      }),
    ).rejects.toThrow('target disconnected')
    expect(readdirSync(join(root, 'handoff'))).toEqual([SELF_HOSTED_WORKSPACE_ID])
    expect(readdirSync(dir)).toEqual([])
  } finally {
    if (prior === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = prior
    rmSync(root, { recursive: true, force: true })
  }
})

describe('verifiedBundleBases', () => {
  it('keeps only unique SHAs proven by successful target rev-parse calls', () => {
    const a = 'a'.repeat(40)
    const b = 'b'.repeat(40)
    expect(
      verifiedBundleBases([
        { ok: true, output: a },
        { ok: false, output: b },
        { ok: true, output: `${a}\n${b}` },
      ]),
    ).toEqual([a, b])
  })
})

describe('verifiedCommonBundleBases', () => {
  it('keeps a source base proven by the target even when their branch tips differ', () => {
    const shared = 'a'.repeat(40)
    const sourceTip = 'b'.repeat(40)
    const targetTip = 'c'.repeat(40)

    expect(
      verifiedCommonBundleBases(
        [
          { ok: true, output: sourceTip },
          { ok: true, output: shared },
        ],
        [
          { ok: false, output: sourceTip },
          { ok: true, output: shared },
          { ok: true, output: targetTip },
        ],
      ),
    ).toEqual([shared])
  })
})
