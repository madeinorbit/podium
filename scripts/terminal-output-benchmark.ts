/**
 * Local-only heavy lane for the iOS output bridge. Serve the same fixture in
 * desktop WebKit; coordinator-owned native verification remains a separate step.
 * bun scripts/validation-admission.ts heavy --label terminal-output -- bun --conditions=@podium/source scripts/terminal-output-benchmark.ts
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  OUTPUT_FIXTURE,
  terminalFixtureBytes,
} from '../apps/mobile/harness/terminal-output-fixture'

if (process.argv.includes('--stdout')) {
  // Coordinator-owned native check: run only in a dedicated disposable PTY.
  const write = (bytes: Uint8Array) =>
    new Promise<void>((resolve, reject) => {
      process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()))
    })
  await write(terminalFixtureBytes(OUTPUT_FIXTURE.replayBytes))
  const frame = terminalFixtureBytes(OUTPUT_FIXTURE.frameBytes)
  const burst = new Uint8Array(OUTPUT_FIXTURE.burstFrames * frame.length)
  for (let i = 0; i < OUTPUT_FIXTURE.burstFrames; i++) burst.set(frame, i * frame.length)
  for (let i = 0; i < OUTPUT_FIXTURE.burstCount; i++) {
    await write(burst)
    await new Promise((resolve) => setTimeout(resolve, OUTPUT_FIXTURE.burstIntervalMs))
  }
  await write(new TextEncoder().encode(`\r\n${OUTPUT_FIXTURE.sentinel}\r\n`))
  process.exit(0)
}

const output = mkdtempSync(join(tmpdir(), 'podium-terminal-output-'))
const build = await Bun.build({
  entrypoints: [
    'apps/mobile/harness/terminal-output-entry.ts',
    'apps/mobile/harness/terminal-output-worker.ts',
  ],
  outdir: output,
  target: 'browser',
  conditions: ['@podium/source'],
})
if (!build.success) {
  rmSync(output, { recursive: true, force: true })
  throw new AggregateError(build.logs, 'Fixture build failed')
}
const html = `<!doctype html><meta charset="utf-8"><title>Terminal output fixture</title>
<link rel="stylesheet" href="/terminal-output-entry.css">
<style>body{background:#16171a;color:#ddd;font:16px system-ui;margin:20px}button,input{font:inherit;margin:4px;padding:8px}#terminal{height:400px;overflow:auto}pre{white-space:pre-wrap}</style>
<h1>Local terminal output fixture</h1><p>8 MiB replay, then 12 MiB across 384 bursts. Separate app-JS worker and WebKit parser. No network sessions.</p>
<button id="synchronous">Run synchronous</button><button id="scheduled">Run scheduled</button>
<button id="navigate">Toggle terminal</button><span id="navigation-count">0</span>
<input id="input" aria-label="Responsiveness input" placeholder="Type during the burst"><p id="status">Ready</p>
<div id="terminal"></div><pre id="report"></pre><script type="module" src="/terminal-output-entry.js"></script>`
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/') return new Response(html, { headers: { 'Content-Type': 'text/html' } })
    if (
      ![
        '/terminal-output-entry.js',
        '/terminal-output-entry.css',
        '/terminal-output-worker.js',
      ].includes(path)
    )
      return new Response('Not found', { status: 404 })
    return new Response(Bun.file(join(output, path.slice(1))))
  },
})
console.log(`Terminal fixture: ${server.url}`)
const cleanup = () => {
  server.stop(true)
  rmSync(output, { recursive: true, force: true })
  process.exit(0)
}
process.on('SIGINT', cleanup)
process.on('SIGTERM', cleanup)
