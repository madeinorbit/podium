/** Only the companion shell advertisement is stubbed; the private feed and updater are real. */
const originalFetch = globalThis.fetch
const shell = {
  version: '9.0.0-dev.1',
  bridgeVersion: 1,
  platforms: {
    'linux-x86_64': {
      url: 'https://github.com/madeinorbit/podium/releases/download/dev/Podium.AppImage',
      signature: 'fixture-shell-signature',
    },
  },
}
globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
  const input = args[0]
  const url = input instanceof Request ? input.url : String(input)
  if (url.startsWith('https://') && url.endsWith('/dev/latest.json')) return Response.json(shell)
  return originalFetch(...args)
}, originalFetch)

await import('../cli-compiled.ts')

export {}
