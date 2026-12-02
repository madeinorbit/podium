/** Local output only: no hub/socket/session or device credentials. */
export const OUTPUT_FIXTURE = {
  replayBytes: 8 * 1024 * 1024,
  burstFrames: 32,
  frameBytes: 1024,
  burstIntervalMs: 8,
  burstCount: 384,
  sentinel: 'OUTPUT FIXTURE FINISHED € 🧪',
} as const

export function terminalFixtureBytes(length: number): Uint8Array {
  const line = new TextEncoder().encode(
    '\x1b[32mfixture\x1b[0m 0123456789 abcdefghijklmnopqrstuvwxyz € 🧪\r\n',
  )
  const result = new Uint8Array(length)
  for (let offset = 0; offset < length; offset += line.length) {
    result.set(line.subarray(0, Math.min(line.length, length - offset)), offset)
  }
  return result
}

export function timingSummary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    count: samples.length,
    totalMs: samples.reduce((sum, value) => sum + value, 0),
    p95Ms: sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0,
    maxMs: sorted.at(-1) ?? 0,
  }
}
