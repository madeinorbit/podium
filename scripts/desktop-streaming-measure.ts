/**
 * Desktop transport measurement, on an isolated Linux test host only.
 * Uses the production PNG producer and a fixed animated-text workload. The
 * synthetic HTTP viewer preserves the current newest-picture fetch contract.
 * Run through remote-lane; never on the machine serving a live Podium backend.
 */
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import type { DesktopFramePicture, DesktopTopicPublish } from '@podium/protocol'
import { DesktopManager } from '../apps/daemon/src/desktop/manager'

const duration = Number(process.env.DESKTOP_MEASURE_SECONDS ?? 12)
const output = process.env.DESKTOP_MEASURE_OUT ?? '/tmp/desktop-streaming-png'
const sessionId = 'desktop-streaming-measure'
const width = 1280
const height = 800
const root = await mkdtemp(join(tmpdir(), 'podium-stream-measure-'))
let newest: DesktopFramePicture | undefined
let producerBytes = 0
let viewerBytes = 0
let frames = 0
let measuring = false
const source = `<!doctype html><style>body{margin:0;background:#121827;color:#e5eaf2;font:18px monospace}canvas{display:block}</style><canvas width="1280" height="800"></canvas><script>
const c=document.querySelector('canvas'),x=c.getContext('2d');let active=true,clicked=0;
document.addEventListener('pointerdown',()=>clicked=Date.now());window.workload=(on)=>active=on;
function paint(){if(active){const now=Date.now(),offset=(now/12)%30;x.fillStyle='#121827';x.fillRect(0,0,1280,800);x.font='18px monospace';for(let i=0;i<30;i++){x.fillStyle=i%3?'#dce4ef':'#72cbfa';x.fillText('Concertmaster  const result = await desktop.stream(); // sharp text 0123456789',24,90+i*30-offset)}x.fillStyle='#56d8a1';x.fillRect(1170,90+(now/3)%600,60,30);for(let i=0;i<24;i++){x.fillStyle=((now>>>i)&1)?'#fff':'#000';x.fillRect(16+i*12,16,12,24)}x.fillStyle=clicked?'#fff':'#000';x.fillRect(340,16,24,24)}requestAnimationFrame(paint)}paint();</script>`
const viewer = `<!doctype html><style>body{margin:0;background:#111}canvas{width:1280px;height:800px}</style><canvas width="1280" height="800"></canvas><script>
const c=document.querySelector('canvas'),x=c.getContext('2d',{willReadFrequently:true});window.samples=[];window.shown=0;let want=false,pulling=false,seq;
async function pull(){if(pulling)return;pulling=true;try{while(want){want=false;const f=await(await fetch('/frame')).json();if(!f||seq===f.seq)continue;const b=await createImageBitmap(await(await fetch('data:image/png;base64,'+f.png)).blob());x.drawImage(b,0,0);b.close();seq=f.seq;window.shown++;let stamp=0;for(let i=0;i<24;i++)if(x.getImageData(22+i*12,26,1,1).data[0]>128)stamp|=1<<i;const age=((Date.now()&0xffffff)-stamp+0x1000000)%0x1000000;if(age<3000)window.samples.push(age)}}finally{pulling=false}}
const ws=new WebSocket(location.origin.replace('http','ws')+'/frames');ws.onmessage=()=>{want=true;pull()};c.onpointerdown=()=>fetch('/input',{method:'POST'});
</script>`
const manager = new DesktopManager({
  root,
  env: () => ({}),
  send: (message) => {
    if (message.type !== 'topicPublish') return
    const value = message.payload as DesktopTopicPublish
    if (!value.frame) return
    newest = value.frame
    if (measuring) {
      frames++
      producerBytes += Buffer.byteLength(JSON.stringify(message))
    }
    server.publish('frames', String(newest.seq))
  },
})
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request, native) {
    const path = new URL(request.url).pathname
    if (path === '/frames') {
      if (native.upgrade(request)) return
      return new Response('upgrade required', { status: 426 })
    }
    if (path === '/source')
      return new Response(source, { headers: { 'content-type': 'text/html' } })
    if (path === '/frame') {
      const body = JSON.stringify(newest ?? null)
      if (measuring) viewerBytes += Buffer.byteLength(body)
      return new Response(body, { headers: { 'content-type': 'application/json' } })
    }
    if (path === '/input') {
      await manager.handle(sessionId, {
        kind: 'input',
        events: [
          { type: 'button', x: 600, y: 400, button: 1, down: true },
          { type: 'button', x: 600, y: 400, button: 1, down: false },
        ],
      })
      return new Response('ok')
    }
    return new Response(viewer, { headers: { 'content-type': 'text/html' } })
  },
  websocket: {
    open(socket) {
      socket.subscribe('frames')
    },
    message() {},
  },
})

/** Includes capture, source browser and viewer browser. Linux jiffies, 100 Hz. */
async function cpuTree(): Promise<number> {
  const rows = new Map<number, { parent: number; ticks: number }>()
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const raw = await readFile(`/proc/${name}/stat`, 'utf8')
      const parts = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
      rows.set(Number(name), {
        parent: Number(parts[1]),
        ticks: Number(parts[11]) + Number(parts[12]),
      })
    } catch {
      /* a short-lived child exited */
    }
  }
  let total = 0
  for (const [pid, row] of rows) {
    let ancestor = pid
    const seen = new Set<number>()
    while (ancestor && !seen.has(ancestor)) {
      if (ancestor === process.pid) {
        total += row.ticks
        break
      }
      seen.add(ancestor)
      ancestor = rows.get(ancestor)?.parent ?? 0
    }
  }
  return total / 100
}
const percentile = (values: number[], fraction: number): number | null => {
  values.sort((a, b) => a - b)
  return values.length
    ? (values[Math.min(values.length - 1, Math.floor(values.length * fraction))] ?? null)
    : null
}

let stopWatching: (() => void) | undefined
let sourceBrowser: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined
let viewerBrowser: Awaited<ReturnType<typeof chromium.launch>> | undefined
try {
  const desktop = await manager.start(sessionId)
  sourceBrowser = await chromium.launchPersistentContext(join(root, 'browser'), {
    headless: false,
    env: { ...process.env, ...desktop.appEnv },
    viewport: { width, height },
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--app=${server.url}source`,
      '--start-fullscreen',
      '--window-position=0,0',
      `--window-size=${width},${height}`,
    ],
  })
  const sourcePage = sourceBrowser.pages()[0]
  if (!sourcePage) throw new Error('Source browser has no page')
  await sourcePage.goto(`${server.url}source`)
  viewerBrowser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
  const page = await viewerBrowser.newPage({ viewport: { width, height } })
  await page.goto(String(server.url))
  stopWatching = manager.watch(sessionId)
  await page.waitForFunction('window.shown > 3')
  const cpu = await cpuTree()
  const ownCpu = process.cpuUsage()
  await page.evaluate('window.samples=[];window.shown=0')
  const began = performance.now()
  measuring = true
  await page.waitForTimeout(duration * 1000)
  measuring = false
  const seconds = (performance.now() - began) / 1000
  const sample = (await page.evaluate('({samples:window.samples,shown:window.shown})')) as {
    samples: number[]
    shown: number
  }
  const cpuSeconds = (await cpuTree()) - cpu
  const own = process.cpuUsage(ownCpu)
  const inputs: number[] = []
  await manager.handle(sessionId, { kind: 'takeover', on: true })
  for (let attempt = 0; attempt < 8; attempt++) {
    await sourcePage.reload()
    await page.waitForFunction(
      "document.querySelector('canvas').getContext('2d').getImageData(350,26,1,1).data[0]<50",
    )
    const start = performance.now()
    await page.locator('canvas').click({ position: { x: 600, y: 400 } })
    await page.waitForFunction(
      "document.querySelector('canvas').getContext('2d').getImageData(350,26,1,1).data[0]>200",
      null,
      { polling: 'raf' },
    )
    inputs.push(performance.now() - start)
  }
  await page.screenshot({ path: `${output}.png` })
  const screenshot = await manager.handle(sessionId, { kind: 'screenshot' })
  if (!screenshot.ok || !screenshot.screenshot) throw new Error('Agent screenshot failed')
  const report = {
    mode: 'png',
    width,
    height,
    seconds,
    source:
      'production DesktopManager; synthetic newest-picture HTTP viewer; loopback, no network delay',
    captureFps: frames / seconds,
    presentedFps: sample.shown / seconds,
    frameAgeMs: {
      median: percentile(sample.samples, 0.5),
      p95: percentile(sample.samples, 0.95),
      samples: sample.samples.length,
    },
    inputToVisibleMs: {
      median: percentile(inputs, 0.5),
      p95: percentile(inputs, 0.95),
      samples: inputs.length,
    },
    producerMbitS: (producerBytes * 8) / seconds / 1e6,
    viewerMbitS: (viewerBytes * 8) / seconds / 1e6,
    producerCpuPercent: ((own.user + own.system) / 1e6 / seconds) * 100,
    wholeFixtureCpuPercent: (cpuSeconds / seconds) * 100,
    agentScreenshot:
      screenshot.screenshot.width === width && screenshot.screenshot.height === height,
  }
  await writeFile(`${output}.json`, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
} finally {
  stopWatching?.()
  await viewerBrowser?.close()
  await sourceBrowser?.close()
  await manager.stopAll()
  await server.stop(true)
}
