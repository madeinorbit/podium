/** The real section around the isolated measurement runner's sandbox worker. */
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

export async function desktopStreamViewer(upstream: string) {
  const server = await createServer({
    configFile: fileURLToPath(new URL('./vite.concertmaster.config.ts', import.meta.url)),
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
      proxy: {
        '/desktop-stream': { target: upstream, ws: true },
      },
    },
  })
  await server.listen()
  const address = server.httpServer?.address()
  if (!address || typeof address !== 'object') {
    await server.close()
    throw new Error('Viewer did not listen')
  }
  return {
    url: `http://127.0.0.1:${address.port}/harness/concertmaster.html?view=desktop&theme=dark&width=360&stream=1`,
    close: () => server.close(),
  }
}
