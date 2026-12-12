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
import { addSink, configureLevelsFromEnv, createConsoleSink } from '@podium/logger'
import { asMachineId, asSessionId } from '@podium/model'
import type { DesktopFramePicture, DesktopTopicPublish } from '@podium/protocol'
import { DesktopAction } from '@podium/protocol'
import WebSocket from 'ws'
import { DesktopManager } from '../apps/daemon/src/desktop/manager'
import type { GatewaySocket } from '../apps/server/src/gateway/ws-send'
import { NativeGatewaySocket } from '../apps/server/src/live/gateway/ws-server'
import { DesktopService } from '../apps/server/src/modules/desktop/service'
import {
  type DesktopStreamSocket,
  DesktopStreamTransport,
} from '../apps/server/src/modules/desktop/stream-transport'

const mode = process.env.DESKTOP_MEASURE_MODE ?? 'png'
if (process.env.PODIUM_LOG_LEVEL === 'debug') {
  configureLevelsFromEnv(process.env)
  addSink(createConsoleSink())
}
const linkMbit = Number(process.env.DESKTOP_MEASURE_MBIT ?? 0)
const linkLatency = Number(process.env.DESKTOP_MEASURE_LATENCY_MS ?? 0)
const warmupSeconds = Number(process.env.DESKTOP_MEASURE_WARMUP_SECONDS ?? 5)
const idleSettleSeconds = Number(process.env.DESKTOP_MEASURE_IDLE_SETTLE_SECONDS ?? 35)
const phone = process.env.DESKTOP_MEASURE_PHONE === '1'
const viewerUi = process.env.DESKTOP_MEASURE_VIEWER_UI === '1'
let cleanupStep = 'measurement'
process.once('SIGTERM', () => {
  console.error(`Measurement terminated during ${cleanupStep}`)
  process.exit(143)
})

const duration = Number(process.env.DESKTOP_MEASURE_SECONDS ?? 12)
const output = process.env.DESKTOP_MEASURE_OUT ?? '/tmp/desktop-streaming-png'
const sessionId = asSessionId('desktop-streaming-measure')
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
window.engineInputs=0;window.sourceWheel=0;document.addEventListener('pointerdown',()=>{clicked=Date.now();window.engineInputs++});document.addEventListener('keydown',()=>window.engineInputs++);document.addEventListener('wheel',e=>window.sourceWheel+=e.deltaY);window.workload=(on)=>active=on;
function paint(){if(active){const now=Date.now(),offset=(now/12)%30;x.fillStyle='#121827';x.fillRect(0,0,1280,800);x.font='18px monospace';for(let i=0;i<30;i++){x.fillStyle=i%3?'#dce4ef':'#72cbfa';x.fillText('Concertmaster  const result = await desktop.stream(); // sharp text 0123456789',24,90+i*30-offset)}x.fillStyle='#56d8a1';x.fillRect(1170,90+(now/3)%600,60,30);for(let i=0;i<24;i++){x.fillStyle=((now>>>i)&1)?'#fff':'#000';x.fillRect(16+i*12,16,12,24)}x.fillStyle=clicked?'#fff':'#000';x.fillRect(340,16,24,24)}requestAnimationFrame(paint)}paint();</script>`
const viewer = `<!doctype html><style>body{margin:0;background:#111}canvas{width:1280px;height:800px}</style><canvas width="1280" height="800"></canvas><script>
const c=document.querySelector('canvas'),x=c.getContext('2d',{willReadFrequently:true});window.samples=[];window.shown=0;let want=false,pulling=false,seq;
async function pull(){if(pulling)return;pulling=true;try{while(want){want=false;const f=await(await fetch('/frame')).json();if(!f||seq===f.seq)continue;const b=await createImageBitmap(await(await fetch('data:image/png;base64,'+f.png)).blob());x.drawImage(b,0,0);b.close();seq=f.seq;window.shown++;let stamp=0;for(let i=0;i<24;i++)if(x.getImageData(22+i*12,26,1,1).data[0]>128)stamp|=1<<i;const age=((Date.now()&0xffffff)-stamp+0x1000000)%0x1000000;if(age<3000)window.samples.push(age)}}finally{pulling=false}}
const ws=new WebSocket(location.origin.replace('http','ws')+'/frames');ws.onmessage=()=>{want=true;pull()};c.onpointerdown=()=>fetch('/input',{method:'POST'});
</script>`
const videoViewer = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#111}iframe{display:block;width:100%;height:auto;aspect-ratio:1280/800;border:0;pointer-events:none}</style><iframe sandbox="allow-scripts" src="/desktop-stream/session/${sessionId}/"></iframe>`
// DevTools instrumentation executes inside each frame. Production never reads
// the opaque decoder's DOM or asks it to fetch privileged application data.
const videoProbe = `(()=>{
if(window.parent!==window){
 const probe=document.createElement('canvas');probe.width=360;probe.height=24;
 const x=probe.getContext('2d',{willReadFrequently:true});let last;
 function sample(){try{
  const surface=Array.from(document.querySelectorAll('video')).find(v=>v.readyState>=2&&v.videoWidth>=1000)||Array.from(document.querySelectorAll('canvas')).find(c=>c.width>=1000&&c.height>=700);
  if(surface){x.drawImage(surface,16,16,360,24,0,0,360,24);let stamp=0;
   for(let i=0;i<24;i++)if(x.getImageData(6+i*12,10,1,1).data[0]>128)stamp|=1<<i;
   const clicked=x.getImageData(334,10,1,1).data[0]>200;
   parent.postMessage({type:'desktop-measurement-frame',stamp,clicked,changed:stamp!==last},'*');last=stamp;
  }
 }catch{}requestAnimationFrame(sample)}sample();return;
}
window.samples=[];window.shown=0;window.clickVisible=false;window.mediaLive=false;
window.addEventListener('pointerdown',()=>window.pointerAt=Date.now(),true);
window.addEventListener('message',e=>{
 if(e.source!==document.querySelector('iframe')?.contentWindow||e.origin!=='null')return;
 const d=e.data;
 if(d?.type==='podium-desktop-stream'&&typeof d.live==='boolean')window.mediaLive=d.live;
 if(d?.type!=='desktop-measurement-frame')return;
 if(d.clicked&&!window.clickVisible)window.clickVisibleAt=Date.now();window.clickVisible=d.clicked;
 if(d.changed){const age=((Date.now()&0xffffff)-d.stamp+0x1000000)%0x1000000;if(age<60000){window.samples.push(age);window.shown++}}
});
})()`
const manager = new DesktopManager({
  root,
  env: () => ({}),
  streamEndpoint: () => `${String(server.url).replace('http:', 'ws:')}desktop-stream/attach`,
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
const desktopService = new DesktopService({
  enabled: () => true,
  isConcertmaster: async () => true,
  live: async (id) => ({ sessionId: id, machineId: asMachineId('measurement-machine') }),
  picture: async () => newest,
  act: async (_machineId, request) => ({
    status: 'answered',
    answer: await manager.handle(sessionId, request.action),
  }),
})
const relay = new DesktopStreamTransport({
  service: desktopService,
  access: async (request) =>
    request.headers.get('cookie')?.includes('desktop-measure-person=fixture')
      ? { mayDrive: async () => true, maintain: async () => true }
      : undefined,
})
let connectionsStarted = 0

/** A deterministic downstream link, confined to this fixture's own sockets. */
function viewerLink(native: NativeGatewaySocket): GatewaySocket {
  let pending = 0
  let available = performance.now()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  native.on('close', () => {
    for (const timer of timers) clearTimeout(timer)
    pending = 0
  })
  const send = (value: string | Uint8Array) => {
    const bytes = typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength
    const write = () => {
      const result =
        typeof value === 'string' ? native.send(value, false) : native.sendBinary(value, false)
      if (measuring && result !== 0) viewerBytes += bytes
      return result
    }
    if (!linkMbit && !linkLatency) return write()
    available =
      Math.max(performance.now() + linkLatency, available) +
      (linkMbit ? (bytes * 8) / (linkMbit * 1000) : 0)
    pending += bytes
    const timer = setTimeout(
      () => {
        timers.delete(timer)
        pending -= bytes
        if (native.readyState === 1) write()
      },
      Math.max(0, available - performance.now()),
    )
    timers.add(timer)
    return -1
  }
  return {
    get readyState() {
      return native.readyState
    },
    get bufferedAmount() {
      return pending + native.bufferedAmount
    },
    send,
    sendBinary: send,
    terminate: () => native.terminate(),
    ping: () => native.ping(),
    on: native.on.bind(native),
  } as GatewaySocket
}
const server = Bun.serve<{
  stream?: DesktopStreamSocket
  adapter?: NativeGatewaySocket
  machine?: boolean
}>({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request, native) {
    const path = new URL(request.url).pathname
    if (path === '/desktop-stream-fixture/status') {
      const { png: _png, ...frame } = newest ?? { png: '' }
      return Response.json({ ...manager.status(sessionId), ...(newest ? { frame } : {}) })
    }
    if (path === '/desktop-stream-fixture/frame') return Response.json(newest ?? null)
    if (path === '/desktop-stream-fixture/action' && request.method === 'POST') {
      return Response.json(
        await desktopService.person(
          sessionId,
          DesktopAction.parse(await request.json()),
          async () => true,
        ),
      )
    }
    if (path.startsWith('/desktop-stream/')) {
      if (request.headers.get('upgrade') === 'websocket') {
        const stream = await relay.upgrade(request, path)
        if (stream instanceof Response) return stream
        if (!stream) return new Response('not found', { status: 404 })
        if (path !== '/desktop-stream/attach') connectionsStarted++
        if (
          native.upgrade(request, { data: { stream, machine: path === '/desktop-stream/attach' } })
        )
          return
        return new Response('upgrade failed', { status: 400 })
      }
      return await relay.http(request, path)
    }
    if (path === '/frames') {
      if (native.upgrade(request, { data: {} })) return
      return new Response('upgrade required', { status: 426 })
    }
    if (path === '/source')
      return new Response(source, { headers: { 'content-type': 'text/html' } })
    if (path === '/frame') {
      const body = JSON.stringify(newest ?? null)
      if (linkMbit || linkLatency)
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            linkLatency + (linkMbit ? (Buffer.byteLength(body) * 8) / (linkMbit * 1000) : 0),
          ),
        )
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
    return new Response(mode === 'video' ? videoViewer : viewer, {
      headers: { 'content-type': 'text/html' },
    })
  },
  websocket: {
    open(socket) {
      if (socket.data.stream) {
        const adapter = new NativeGatewaySocket(socket as never)
        socket.data.adapter = adapter
        socket.data.stream.open(socket.data.machine ? adapter : viewerLink(adapter))
        return
      }
      socket.subscribe('frames')
    },
    message(socket, message) {
      if (measuring && socket.data.machine) producerBytes += Buffer.byteLength(message)
      socket.data.adapter?.emit('message', message)
    },
    close(socket) {
      socket.data.adapter?.emit('close')
    },
    pong(socket) {
      socket.data.adapter?.emit('pong')
    },
    drain(socket) {
      socket.data.adapter?.emit('drain')
    },
  },
})

/** Includes capture, source browser and viewer browser. Linux jiffies, 100 Hz. */
async function cpuTree(): Promise<{ total: number; encoder: number; display: number }> {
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
  let encoder = 0
  let display = 0
  for (const [pid, row] of rows) {
    let ancestor = pid
    const seen = new Set<number>()
    while (ancestor && !seen.has(ancestor)) {
      if (ancestor === process.pid) {
        total += row.ticks
        try {
          const command = await readFile(`/proc/${pid}/cmdline`, 'utf8')
          if (command.includes('selkies') || command.includes('worker.py')) encoder += row.ticks
          if (command.split('\0')[0]?.endsWith('/Xvfb')) display += row.ticks
        } catch {
          /* the owned child exited */
        }
        break
      }
      seen.add(ancestor)
      ancestor = rows.get(ancestor)?.parent ?? 0
    }
  }
  return { total: total / 100, encoder: encoder / 100, display: display / 100 }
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
let ui:
  | Awaited<
      ReturnType<typeof import('../apps/web/harness/desktop-stream-viewer').desktopStreamViewer>
    >
  | undefined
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
  sourcePage.setDefaultTimeout(20_000)
  await sourcePage.goto(`${server.url}source`)
  viewerBrowser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
  const page = await viewerBrowser.newPage({
    viewport: phone ? { width: 390, height: 844 } : { width, height },
    isMobile: phone,
    hasTouch: phone,
    deviceScaleFactor: phone ? 2 : 1,
  })
  page.setDefaultTimeout(20_000)
  page.on('pageerror', (error) => console.error('Viewer script error:', error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') console.error('Viewer console:', message.text())
  })
  if (mode === 'video') await page.addInitScript(videoProbe)
  const authorizePage = async (target: typeof page, url: string) => {
    await target
      .context()
      .addCookies([
        { name: 'desktop-measure-person', value: 'fixture', url: new URL('/', url).href },
      ])
  }
  const decoderFrame = () => {
    const frame = page
      .frames()
      .find(
        (frame) =>
          frame.parentFrame() === page.mainFrame() && frame.url().includes('/desktop-stream/'),
      )
    if (!frame) throw new Error('No isolated decoder frame')
    return frame
  }
  if (viewerUi) {
    ui = await (await import('../apps/web/harness/desktop-stream-viewer')).desktopStreamViewer(
      String(server.url),
    )
  }
  await authorizePage(page, ui?.url ?? String(server.url))
  await page.goto(ui?.url ?? String(server.url))
  stopWatching = manager.watch(sessionId)
  await page.waitForFunction('window.shown > 3')
  let decoderIsolation:
    | {
        origin: string
        parentReadable: boolean
        cookiesReadable: boolean
        secureContext: boolean
        videoDecoder: boolean
      }
    | undefined
  if (mode === 'video') {
    await page.waitForFunction('window.mediaLive === true').catch(() => {
      throw new Error('The embedded media client did not report a live video pipeline')
    })
    if (viewerUi) {
      await page.getByTestId('concertmaster-desktop-takeover').click()
      await page.getByTestId('concertmaster-desktop-overlay').waitFor()
      await page.waitForFunction('window.mediaLive === true')
      await page.waitForTimeout(1000)
    }
    decoderIsolation = await decoderFrame().evaluate(() => {
      let parentReadable = false,
        cookiesReadable = false
      try {
        parentReadable = !!parent.document
      } catch {}
      try {
        void document.cookie
        cookiesReadable = true
      } catch {}
      return {
        origin: window.origin,
        parentReadable,
        cookiesReadable,
        secureContext: isSecureContext,
        videoDecoder: 'VideoDecoder' in window,
      }
    })
    if (
      decoderIsolation.origin !== 'null' ||
      decoderIsolation.parentReadable ||
      decoderIsolation.cookiesReadable
    )
      throw new Error(`Decoder isolation failed: ${JSON.stringify(decoderIsolation)}`)
    // Send the engine's real input protocol through the authenticated media
    // path. The stream may own encoder feedback, but must never drive X11.
    const raw = new WebSocket(`${decoderFrame().url().replace(/^http/, 'ws')}api/websockets`)
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error('Media authority probe did not connect')),
        10_000,
      )
      raw.on('error', (error) => {
        clearTimeout(deadline)
        reject(error)
      })
      raw.on('close', (code, reason) => {
        clearTimeout(deadline)
        reject(new Error(`Media authority probe closed: ${code} ${reason.toString()}`))
      })
      raw.on('message', (message) => {
        if (message.toString().startsWith('AUTH_SUCCESS,')) {
          clearTimeout(deadline)
          resolve()
        }
      })
    })
    const forbiddenFile = join(root, 'media-command-must-not-run')
    raw.send('kd,97')
    raw.send('ku,97')
    raw.send('m,32000,32000,1')
    raw.send('m,32000,32000,0')
    raw.send(`cmd,printf forbidden > ${forbiddenFile}`)
    await page.waitForTimeout(500)
    raw.terminate()
    if ((await sourcePage.evaluate('window.engineInputs')) !== 0)
      throw new Error('Media transport injected desktop input')
    try {
      await readFile(forbiddenFile)
      throw new Error('Media transport executed a shell command')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  await page.waitForTimeout(warmupSeconds * 1000)
  const startup = (await page.evaluate('({samples:window.samples,shown:window.shown})')) as {
    samples: number[]
    shown: number
  }
  const cpuBegan = performance.now()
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
  const motion = { frames, producerBytes, viewerBytes }
  const cpuFinal = await cpuTree()
  const own = process.cpuUsage(ownCpu)
  const cpuWindow = (performance.now() - cpuBegan) / 1000
  const inputs: number[] = []
  const inputTrace: {
    driverToVisibleMs: number
    dispatchToSourceMs: number
    dispatchToVisibleMs: number
  }[] = []
  await manager.handle(sessionId, { kind: 'takeover', on: true })
  if (phone) {
    await sourcePage.evaluate(() => {
      const field = document.createElement('textarea')
      field.id = 'phone-input'
      field.style.cssText = 'position:fixed;left:40px;top:100px;width:300px;height:80px'
      document.body.append(field)
      field.focus()
    })
    const surface = viewerUi
      ? await page.getByTestId('concertmaster-desktop-screen').boundingBox()
      : null
    if (surface)
      await page.touchscreen.tap(
        surface.x + (surface.width * 100) / width,
        surface.y + (surface.height * 120) / height,
      )
    else
      await desktopService.person(
        sessionId,
        {
          kind: 'input',
          events: [
            { type: 'button', x: 100, y: 120, button: 1, down: true },
            { type: 'button', x: 100, y: 120, button: 1, down: false },
          ],
        },
        async () => true,
      )
    await sourcePage.waitForFunction("document.activeElement?.id === 'phone-input'")
    const text = 'Phone 日本語 😀'
    if (viewerUi) {
      await page.getByRole('button', { name: 'Keyboard', exact: true }).click()
      await page.keyboard.insertText(text)
    } else {
      const typed = await desktopService.person(
        sessionId,
        { kind: 'input', events: [{ type: 'text', text }] },
        async () => true,
      )
      if (!typed.ok) throw new Error('Phone text input was refused')
    }
    await sourcePage
      .waitForFunction(
        (text) => (document.getElementById('phone-input') as HTMLTextAreaElement)?.value === text,
        text,
      )
      .catch(async () => {
        const actual = await sourcePage.evaluate("document.getElementById('phone-input')?.value")
        throw new Error(`Phone text did not reach the source browser: ${JSON.stringify(actual)}`)
      })
    await sourcePage.evaluate("document.getElementById('phone-input').remove()")
  }
  const clicked =
    mode === 'video'
      ? 'window.clickVisible'
      : "document.querySelector('canvas').getContext('2d').getImageData(350,26,1,1).data[0]>200"
  for (let attempt = 0; attempt < 8; attempt++) {
    await sourcePage.evaluate('clicked=0')
    await page.waitForFunction(`!(${clicked})`)
    const start = performance.now()
    if (viewerUi) {
      const rect = await page.getByTestId('concertmaster-desktop-screen').boundingBox()
      if (!rect) throw new Error('No controlled desktop surface')
      if (phone) await page.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2)
      else await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2)
    } else await page.evaluate("fetch('/input',{method:'POST'})")
    await page.waitForFunction(clicked, null, { polling: 'raf' })
    const driverToVisibleMs = performance.now() - start
    if (viewerUi) {
      const stamps = (await page.evaluate(
        '({pointer:window.pointerAt,visible:window.clickVisibleAt})',
      )) as { pointer: number; visible: number }
      const sourceClick = (await sourcePage.evaluate('clicked')) as number
      if (!stamps.pointer || stamps.visible < stamps.pointer)
        throw new Error('Missing input presentation timestamps')
      const dispatchToVisibleMs = stamps.visible - stamps.pointer
      inputs.push(dispatchToVisibleMs)
      inputTrace.push({
        driverToVisibleMs,
        dispatchToSourceMs: sourceClick - stamps.pointer,
        dispatchToVisibleMs,
      })
    } else inputs.push(driverToVisibleMs)
  }
  let reconnectMs: number | undefined
  if (mode === 'video') {
    const before = connectionsStarted
    const beganReconnect = performance.now()
    relay.closeAll()
    for (let tries = 0; connectionsStarted <= before && tries < 200; tries++)
      await page.waitForTimeout(50)
    if (connectionsStarted <= before) throw new Error('Video did not reconnect')
    const shown = (await page.evaluate('window.shown')) as number
    await page.waitForFunction(`window.shown > ${shown + 3}`)
    reconnectMs = performance.now() - beganReconnect
    if (!manager.status(sessionId).takenOver) throw new Error('Reconnect lost takeover')
  }
  let touchScrollVerified: boolean | undefined
  let standardFallbackVerified: boolean | undefined
  let detailPanVerified: boolean | undefined
  let detailScaleVerified: boolean | undefined
  if (viewerUi && phone) {
    const cdp = await page.context().newCDPSession(page)
    const gesture = async (dx: number, dy: number) => {
      const rect = await page.getByTestId('concertmaster-desktop-viewport').boundingBox()
      if (!rect) throw new Error('No desktop viewport')
      const points = [0, 1].map((id) => ({
        id,
        x: rect.x + rect.width * 0.6 + id * 20,
        y: rect.y + rect.height * 0.5,
      }))
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points })
      for (let step = 1; step <= 4; step++) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: points.map((point) => ({
            ...point,
            x: point.x + (dx * step) / 4,
            y: point.y + (dy * step) / 4,
          })),
        })
        await page.waitForTimeout(30)
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    await sourcePage.evaluate('window.sourceWheel = 0')
    await gesture(0, -60)
    await sourcePage.waitForFunction('window.sourceWheel > 0')
    touchScrollVerified = true
    await page.getByRole('button', { name: '100%', exact: true }).click()
    await page.waitForTimeout(500)
    const geometry = await decoderFrame().evaluate(() => {
      return [...document.querySelectorAll('video,canvas')].map((element) => {
        const rect = element.getBoundingClientRect()
        return { id: element.id, width: rect.width, height: rect.height }
      })
    })
    detailScaleVerified = geometry.some(
      (rect) => Math.abs(rect.width - 1280) < 2 && Math.abs(rect.height - 800) < 2,
    )
    if (!detailScaleVerified)
      throw new Error(
        `100% video does not fill the native desktop pixel geometry: ${JSON.stringify(geometry)}`,
      )
    await gesture(-60, 0)
    detailPanVerified = await page
      .getByTestId('concertmaster-desktop-viewport')
      .evaluate((element) => element.scrollLeft > 0)
    if (!detailPanVerified) throw new Error('Two-finger detail panning did not move the viewport')
    await page.screenshot({ path: `${output}-text-detail.png` })
    await page.getByRole('button', { name: 'Fit', exact: true }).click()
    await cdp.detach()
  }
  if (ui) {
    const standard = await viewerBrowser.newPage()
    try {
      await authorizePage(standard, ui.url)
      await standard.goto(`${ui.url}&standard=1`)
      await standard.waitForFunction(() => {
        const canvas = document.querySelector('canvas')
        return canvas && canvas.width === 1280
      })
      const stamp = () =>
        standard.evaluate(() => {
          const context = document.querySelector('canvas')?.getContext('2d')
          if (!context) throw new Error('No standard-view picture')
          return Array.from(context.getImageData(16, 16, 288, 1).data).join(',')
        })
      const first = await stamp()
      await standard.waitForFunction((previous) => {
        const context = document.querySelector('canvas')?.getContext('2d')
        return (
          context && Array.from(context.getImageData(16, 16, 288, 1).data).join(',') !== previous
        )
      }, first)
      standardFallbackVerified = true
    } finally {
      await standard.close()
      await page.bringToFront()
    }
    await page.waitForFunction('window.mediaLive === true')
  }
  await page.screenshot({ path: `${output}-motion.png` })
  await sourcePage.evaluate('window.workload(false)')
  await page.waitForTimeout(5000)
  const idleStart = viewerBytes
  measuring = true
  await page.waitForTimeout(3000)
  measuring = false
  const refinementMbitS = ((viewerBytes - idleStart) * 8) / 3 / 1e6
  // Measure a settled screen separately from the encoder's text refinement.
  await page.waitForTimeout(Math.max(0, idleSettleSeconds - 8) * 1000)
  const settledStart = viewerBytes
  measuring = true
  await page.waitForTimeout(3000)
  measuring = false
  const idleMbitS = ((viewerBytes - settledStart) * 8) / 3 / 1e6
  await page.screenshot({ path: `${output}.png` })
  const screenshot = await manager.handle(sessionId, { kind: 'screenshot' })
  if (!screenshot.ok || !screenshot.screenshot) throw new Error('Agent screenshot failed')
  const reference = await readFile(screenshot.screenshot.path)
  await writeFile(`${output}-reference.png`, reference)
  const textPsnr = await (mode === 'video' ? decoderFrame() : page).evaluate(async (base64) => {
    const image = await createImageBitmap(
      new Blob([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], {
        type: 'image/png',
      }),
    )
    const referenceCanvas = document.createElement('canvas')
    referenceCanvas.width = 1280
    referenceCanvas.height = 800
    const referenceContext = referenceCanvas.getContext('2d')
    if (!referenceContext) throw new Error('No reference image context')
    referenceContext.drawImage(image, 0, 0)
    image.close()
    const outputCanvas = document.createElement('canvas')
    outputCanvas.width = 1280
    outputCanvas.height = 800
    const outputContext = outputCanvas.getContext('2d')
    if (!outputContext) throw new Error('No decoded image context')
    const surface =
      Array.from(document.querySelectorAll('video')).find(
        (video) => video.readyState >= 2 && video.videoWidth >= 1000,
      ) ??
      Array.from(document.querySelectorAll('canvas')).find(
        (canvas) => canvas.width >= 1000 && canvas.height >= 700,
      ) ??
      document.querySelector('canvas')
    if (!surface) throw new Error('No decoded desktop surface')
    outputContext.drawImage(surface, 0, 0)
    const a = referenceContext.getImageData(20, 70, 900, 650).data
    const b = outputContext.getImageData(20, 70, 900, 650).data
    let squared = 0,
      count = 0
    for (let i = 0; i < a.length; i++) {
      if (i % 4 === 3) continue
      squared += ((a[i] ?? 0) - (b[i] ?? 0)) ** 2
      count++
    }
    return squared === 0 ? 100 : 10 * Math.log10(255 ** 2 / (squared / count))
  }, reference.toString('base64'))
  const report = {
    mode,
    width,
    height,
    viewport: phone ? '390x844, touch emulation, DPR 2, Chromium' : '1280x800, Chromium',
    seconds,
    warmupSeconds,
    startupFrameAgeMs: {
      median: percentile(startup.samples, 0.5),
      p95: percentile(startup.samples, 0.95),
      max: Math.max(...startup.samples),
      samples: startup.samples.length,
    },
    link: {
      downstreamMbit: linkMbit || 'unlimited',
      additionalOneWayMs: linkLatency,
      simulation: 'fixture-only serialized downstream; no packet loss or OS network changes',
    },
    source:
      mode === 'video'
        ? 'production sandbox worker, daemon adapter and server relay; synthetic embedding page; loopback'
        : 'production DesktopManager; synthetic newest-picture HTTP viewer; loopback, no network delay',
    viewer: viewerUi
      ? 'shipping ConcertmasterDesktopBody, fixture action/status transport'
      : 'synthetic embedding page',
    captureFps: mode === 'video' ? null : motion.frames / seconds,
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
    inputTrace,
    decoderIsolation,
    phoneTextVerified: phone || undefined,
    touchScrollVerified,
    detailPanVerified,
    detailScaleVerified,
    standardFallbackVerified,
    producerMbitS: (motion.producerBytes * 8) / seconds / 1e6,
    viewerMbitS: (motion.viewerBytes * 8) / seconds / 1e6,
    reconnectMs,
    refinementMbitS,
    idleMbitS,
    idleSettleSeconds,
    restingTextPsnrDb: textPsnr,
    daemonRelayCpuPercent: ((own.user + own.system) / 1e6 / cpuWindow) * 100,
    encoderCpuPercent: ((cpuFinal.encoder - cpu.encoder) / cpuWindow) * 100,
    captureStackCpuPercent:
      (((own.user + own.system) / 1e6 +
        cpuFinal.encoder -
        cpu.encoder +
        cpuFinal.display -
        cpu.display) /
        cpuWindow) *
      100,
    wholeFixtureCpuPercent: ((cpuFinal.total - cpu.total) / cpuWindow) * 100,
    agentScreenshot:
      screenshot.screenshot.width === width && screenshot.screenshot.height === height,
  }
  await writeFile(`${output}.json`, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  if (viewerUi) {
    const wide = await viewerBrowser.newPage({ viewport: { width: 1440, height: 900 } })
    try {
      await wide.addInitScript(videoProbe)
      await authorizePage(wide, ui?.url ?? String(server.url))
      await wide.goto(ui?.url ?? String(server.url))
      await wide.getByTestId('concertmaster-desktop-expand').click()
      await wide.waitForFunction('window.mediaLive === true')
      await wide.waitForTimeout(1000)
      await wide.screenshot({ path: `${output}-desktop.png` })
      const connectionsBefore = connectionsStarted
      await page.evaluate('window.shown=0')
      await wide.evaluate('window.shown=0')
      await sourcePage.evaluate('window.workload(true)')
      await Promise.all([
        page.waitForFunction('window.shown>10'),
        wide.waitForFunction('window.shown>10'),
      ])
      await page.waitForTimeout(1000)
      if (connectionsStarted !== connectionsBefore)
        throw new Error('Concurrent viewers replaced one another')
      await sourcePage.evaluate('window.workload(false)')
      console.log('Concurrent isolated video viewers verified')
    } finally {
      await wide.close()
      await page.bringToFront()
    }
    await page.getByTestId('concertmaster-desktop-handback').click()
    await page.getByTestId('concertmaster-desktop-overlay').waitFor({ state: 'detached' })
    await page.waitForFunction('window.mediaLive === true')
    await page.waitForTimeout(1000)
    await page.screenshot({ path: `${output}-handed-back.png` })
  }
} finally {
  cleanupStep = 'relay cleanup'
  stopWatching?.()
  relay.dispose()
  cleanupStep = 'viewer browser cleanup'
  await viewerBrowser?.close()
  cleanupStep = 'viewer harness cleanup'
  await ui?.close()
  cleanupStep = 'source browser cleanup'
  await sourceBrowser?.close()
  cleanupStep = 'desktop worker cleanup'
  await manager.stopAll()
  cleanupStep = 'HTTP fixture cleanup'
  await server.stop(true)
  console.log('Measurement cleanup complete')
}
