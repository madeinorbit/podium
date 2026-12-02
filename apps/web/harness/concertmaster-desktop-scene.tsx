// The Concertmaster tab's live desktop section (POD-7724), drawn by the real
// component against a stubbed machine: a live screen, and Take over / Hand back
// answered after a short delay, as a daemon would.
// /harness/concertmaster.html?theme=dark&view=desktop&width=360
import type { DesktopAction, DesktopActionResult, DesktopTopicPayload } from '@podium/protocol'
import { type JSX, useEffect, useMemo } from 'react'
import { ConcertmasterDesktopBody } from '@/features/concertmaster/desktop/ConcertmasterDesktopSection'
import { DesktopView } from '@/features/concertmaster/desktop/desktop-view'

const WIDTH = 1280
const HEIGHT = 800

/** A made-up screen: a browser window showing a page, drawn once as a PNG. */
function screenPicture(): string {
  const canvas = document.createElement('canvas')
  canvas.width = WIDTH
  canvas.height = HEIGHT
  const g = canvas.getContext('2d') as CanvasRenderingContext2D
  g.fillStyle = '#2b3340'
  g.fillRect(0, 0, WIDTH, HEIGHT)
  g.fillStyle = '#1d232d'
  g.fillRect(0, HEIGHT - 36, WIDTH, 36)
  g.fillStyle = '#f5f6f8'
  g.fillRect(80, 60, 1120, 640)
  g.fillStyle = '#dfe3ea'
  g.fillRect(80, 60, 1120, 44)
  for (const [i, color] of ['#ef6b5f', '#f4bf4f', '#61c554'].entries()) {
    g.fillStyle = color
    g.beginPath()
    g.arc(104 + i * 22, 82, 7, 0, Math.PI * 2)
    g.fill()
  }
  g.fillStyle = '#ffffff'
  g.fillRect(200, 70, 760, 24)
  g.fillStyle = '#5b6270'
  g.font = '15px sans-serif'
  g.fillText('localhost:5173/login', 214, 87)
  g.fillStyle = '#1b1f27'
  g.font = '600 30px sans-serif'
  g.fillText('Sign in', 540, 230)
  for (const [y, label] of [
    [280, 'Email'],
    [370, 'Password'],
  ] as const) {
    g.fillStyle = '#5b6270'
    g.font = '15px sans-serif'
    g.fillText(label, 470, y)
    g.strokeStyle = '#c6ccd6'
    g.lineWidth = 2
    g.strokeRect(470, y + 12, 340, 42)
  }
  g.fillStyle = '#3d6ef5'
  g.fillRect(470, 470, 340, 46)
  g.fillStyle = '#ffffff'
  g.font = '600 17px sans-serif'
  g.fillText('Continue', 604, 499)
  return canvas.toDataURL('image/png').split(',')[1] ?? ''
}

function stubDesktop(): DesktopView {
  if (new URLSearchParams(location.search).get('stream') === '1') return streamingDesktop()
  let revision = 1
  let takenOver = false
  let listener: ((value: DesktopTopicPayload) => void) | undefined
  const frame = { seq: 1, width: WIDTH, height: HEIGHT, cursor: { x: 640, y: 420 } }
  const publish = () =>
    listener?.({ state: 'live', width: WIDTH, height: HEIGHT, revision, takenOver, frame })
  const hub = {
    subscribeTopic: (
      _kind: string,
      _id: string,
      { onState }: { onState?: (state: { status: 'value'; value: DesktopTopicPayload }) => void },
    ) => {
      listener = (value) => onState?.({ status: 'value', value })
      setTimeout(publish, 0)
      return () => {
        listener = undefined
      }
    },
  }
  const act = async (action: DesktopAction): Promise<DesktopActionResult> => {
    await new Promise((resolve) => setTimeout(resolve, 150))
    if (action.kind === 'takeover') {
      takenOver = action.on
      revision += 1
    }
    return {
      ok: true,
      desktop: { state: 'live', width: WIDTH, height: HEIGHT, revision, takenOver },
    }
  }
  const png = screenPicture()
  return new DesktopView(hub as never, act, 's1', async () => ({ ...frame, png }))
}

/** Real worker/relay fixture, supplied only by the isolated measurement runner. */
function streamingDesktop(): DesktopView {
  const sessionId = 'desktop-streaming-measure'
  const hub = {
    subscribeTopic: (
      _kind: string,
      _id: string,
      listener: { onState?: (state: unknown) => void },
    ) => {
      let closed = false
      let running = false
      const read = async () => {
        if (closed || running) return
        running = true
        try {
          const value = await (await fetch('/desktop-stream-fixture/status')).json()
          if (!closed)
            listener.onState?.({ status: 'value', value, position: { epoch: 'fixture', seq: 1 } })
        } finally {
          running = false
        }
      }
      void read()
      const timer = setInterval(() => void read(), 250)
      return () => {
        closed = true
        clearInterval(timer)
      }
    },
  }
  const view = new DesktopView(
    hub as never,
    async (action) =>
      await (
        await fetch('/desktop-stream-fixture/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(action),
        })
      ).json(),
    sessionId,
    async () => await (await fetch('/desktop-stream-fixture/frame')).json(),
    `${location.origin}/desktop-stream/session/${sessionId}/`,
  )
  if (new URLSearchParams(location.search).get('standard') === '1') view.selectStandardStream()
  return view
}

export function DesktopScene(): JSX.Element {
  const view = useMemo(stubDesktop, [])
  useEffect(() => {
    view.open()
    return () => view.close()
  }, [view])
  return (
    <div className="cm-dock bg-engraved" data-testid="scene">
      <section className="cm-dock-section">
        <header className="cm-dock-section-head">
          <h3 className="cm-dock-section-title">Desktop</h3>
        </header>
        <ConcertmasterDesktopBody view={view} />
      </section>
    </div>
  )
}
