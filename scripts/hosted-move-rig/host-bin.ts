/** Build (from the vendored Rust source, with cargo on PATH) or find podium-host; copy it to argv[2]. */
import { chmodSync, copyFileSync } from 'node:fs'
import { resolveHostBin } from '../../packages/pty/src/host-bin'

const out = process.argv[2]
if (!out) throw new Error('usage: host-bin.ts <where to copy podium-host>')
const bin = resolveHostBin({ fresh: true })
if (!bin) process.exit(1)
copyFileSync(bin, out)
chmodSync(out, 0o755)
console.log(JSON.stringify({ podiumHost: bin }))
