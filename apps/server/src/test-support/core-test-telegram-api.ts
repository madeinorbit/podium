/** A Core test's fake outbound endpoint; production always uses Telegram's HTTPS endpoint. */
const origin = process.env.PODIUM_CORE_TEST_TELEGRAM_API
if (origin) {
  const outbound = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('https://api.telegram.org/')) {
        const headers = new Headers(init?.headers)
        headers.set('x-test-process', String(process.pid))
        return await outbound(input.replace('https://api.telegram.org', origin), {
          ...init,
          headers,
        })
      }
      return await outbound(input, init)
    },
    outbound,
  )
}

export {}
