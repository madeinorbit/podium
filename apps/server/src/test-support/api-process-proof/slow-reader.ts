/** C0: the production machine send pump, in its own process, through the deployment router. */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Cluster } from '../many-workspaces/cluster'
import { TestRouter } from '../many-workspaces/router'
import { firstEntityId, rawClient } from '../throttled-ws-client'

if (import.meta.main) {
  const args = process.argv.slice(2)
  const smoke = args.includes('--smoke')
  const out =
    args.find((arg) => arg.startsWith('--out='))?.slice(6) ??
    join(tmpdir(), `api-slow-reader-${Date.now()}`)
  mkdirSync(out, { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'api-slow-reader-'))
  // The transport fixture does not open a database. Cluster supplies the same process env,
  // lifecycle and router target as its hosted machine processes.
  const cluster = new Cluster(
    { root, operatorToken: randomBytes(24).toString('hex') },
    'postgres://test:test@127.0.0.1:1/unused',
  )
  const router = new TestRouter()
  let client: ReturnType<typeof rawClient> | undefined
  const started = performance.now()
  try {
    const minBytes = (smoke ? 4 : 50) * 1024 * 1024
    const bytesPerSecond = (smoke ? 512 : 100) * 1024
    const machine = await cluster.start('machine', {
      rootFile: fileURLToPath(new URL('./transport-root.ts', import.meta.url)),
      env: { API_PROOF_BOOTSTRAP_BYTES: String(minBytes) },
    })
    router.setPools({
      apis: [],
      machines: [{ name: machine.name, url: machine.url, holderId: 'transport-fixture' }],
      sync: undefined,
    })
    router.listen()
    client = rawClient(
      Number(new URL(router.url).port),
      { readMs: 0, gapMs: 0 },
      {
        path: '/client?workspace=api-process-proof',
        bytesPerSecond,
      },
    )
    const deadline = performance.now() + (smoke ? 60_000 : 900_000)
    let view: {
      finished: boolean
      closed: boolean
      chunks: string[]
      bytes: number
      failure?: string
    }
    for (;;) {
      view = (await (await fetch(`${machine.url}/proof`)).json()) as typeof view
      if (view.finished) break
      if (view.closed || view.failure || performance.now() > deadline)
        throw new Error(`send did not finish: ${JSON.stringify(view)}`)
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    await client.waitForFrames(view.chunks.length, Math.max(1, deadline - performance.now()))
    const ids = client.frames
      .filter((frame) => frame.opcode === 1)
      .map((frame) => firstEntityId(frame, false))
    view = (await (await fetch(`${machine.url}/proof`)).json()) as typeof view
    const passed =
      !view.closed &&
      !view.failure &&
      view.bytes >= minBytes &&
      JSON.stringify(ids) === JSON.stringify(view.chunks)
    const report = {
      passed,
      acceptanceShape: !smoke,
      minBytes,
      bytesPerSecond,
      jsonBytes: view.bytes,
      chunks: view.chunks.length,
      frames: ids.length,
      closed: view.closed,
      ms: Math.round(performance.now() - started),
    }
    writeFileSync(join(out, 'slow-reader.json'), JSON.stringify(report, null, 2))
    console.log(`C0 ${passed ? 'PASS' : 'FAIL'} ${JSON.stringify(report)}`)
    if (!passed) process.exitCode = 1
  } finally {
    client?.destroy()
    await router.close()
    await cluster.stopAll()
    rmSync(root, { recursive: true, force: true })
  }
}
