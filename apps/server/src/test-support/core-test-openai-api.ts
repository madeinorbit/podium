/**
 * A Core test's fake OpenAI sign-in server (POD-7999): calls to `https://auth.openai.com` go to
 * the origin the test names. Production always calls OpenAI's own endpoints.
 */
const origin = process.env.PODIUM_CORE_TEST_OPENAI_API
if (origin) {
  const outbound = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('https://auth.openai.com/')) {
        return await outbound(input.replace('https://auth.openai.com', origin), init)
      }
      return await outbound(input, init)
    },
    outbound,
  )
}

export {}
