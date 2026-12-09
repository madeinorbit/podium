/**
 * THE FAKE OPENAI OF `fake-openai.ts`, SERVED OVER HTTP to the Core processes of a test
 * (`core-test-openai-api.ts` sends their calls to its origin). Besides OpenAI's endpoints it
 * answers {@link SERVED_REFRESH_COUNT_PATH}: how many renewal requests it received, which a
 * scenario's count reads from inside a Core (POD-8106).
 *
 * Runs in the test process (`bun:test`).
 */

import { fakeOpenAi } from '../modules/credentials/chatgpt-plan/fake-openai'
import { OPENAI_AUTH_ISSUER } from '../modules/credentials/chatgpt-plan/openai'
import { SERVED_REFRESH_COUNT_PATH } from './chatgpt-renew-scenarios'

/** The renewal requests among the forms the fake received. */
export const refreshForms = (openai: ReturnType<typeof fakeOpenAi>) =>
  openai.state.tokenForms.filter((form) => form.get('grant_type') === 'refresh_token')

export function servedOpenAi() {
  const openai = fakeOpenAi()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      if (url.pathname === SERVED_REFRESH_COUNT_PATH) {
        return new Response(String(refreshForms(openai).length))
      }
      return await openai.fetch(`${OPENAI_AUTH_ISSUER}${url.pathname}`, {
        method: request.method,
        body: request.method === 'GET' ? undefined : await request.text(),
      })
    },
  })
  return {
    openai,
    origin: `http://127.0.0.1:${server.port}`,
    /** The environment every Core needs to reach it. */
    env: {
      PODIUM_DEVELOPMENT: '1',
      PODIUM_CORE_TEST_OPENAI_API: `http://127.0.0.1:${server.port}`,
    },
    close: () => server.stop(true),
  }
}

/**
 * An answer whose status and first bytes arrive, and whose rest waits for `release`: OpenAI has
 * answered (it replaced the refresh token), and the worker has not read the whole answer yet.
 */
export function stalledAnswer(release: Promise<void>): Response {
  const body = JSON.stringify({
    access_token: 'FAKE-access-token-stalled',
    refresh_token: 'FAKE-refresh-token-stalled',
    token_type: 'Bearer',
    expires_in: 3600,
  })
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(body.slice(0, 10)))
        await release
        controller.enqueue(encoder.encode(body.slice(10)))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}
