/**
 * A Core test's fake OpenAI sign-in server (POD-7999): calls to `https://auth.openai.com` go to
 * the origin the test names. Production always calls OpenAI's own endpoints.
 */
const origin = process.env.PODIUM_CORE_TEST_OPENAI_API
if (origin) {
  const outbound = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (typeof input === 'string' && URL.canParse(input)) {
        const url = new URL(input)
        // Hosted provider requests pin a checked public address while retaining
        // the authority in Host. Redirect that form to the same fake endpoint.
        const host = new Headers(init?.headers).get('host')
        if (
          url.origin === 'https://auth.openai.com' ||
          (url.protocol === 'https:' && host === 'auth.openai.com')
        ) {
          return await outbound(`${origin}${url.pathname}${url.search}`, init)
        }
      }
      return await outbound(input, init)
    },
    outbound,
  )
}

export {}
