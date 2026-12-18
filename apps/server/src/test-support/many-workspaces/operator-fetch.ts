/**
 * THE HARNESS'S OPERATOR CALLS, FROM AN ADDRESS THAT IS NOT THE FRONT'S (POD-9106). A hosted
 * process answers `/operator` and `/metrics` 404 to a peer in `PODIUM_ROUTER_ADDRESSES`, and the
 * harness's processes name the test router's address, 127.0.0.1, there. The harness's own
 * operator calls therefore leave from 127.0.0.2 (Linux answers the whole 127/8 loopback range),
 * as a deployment's operator reaches a process from inside its private network, not through the
 * front. Bun's fetch cannot choose its source address; node:http can.
 */
import { request } from 'node:http'

export const OPERATOR_SOURCE_ADDRESS = '127.0.0.2'

export function operatorFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const call = request(
      target,
      {
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
        localAddress: OPERATOR_SOURCE_ADDRESS,
      },
      (answer) => {
        const chunks: Buffer[] = []
        answer.on('data', (chunk: Buffer) => chunks.push(chunk))
        answer.on('error', reject)
        answer.on('end', () => {
          const headers = new Headers()
          for (const [name, value] of Object.entries(answer.headers)) {
            if (value === undefined) continue
            for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one)
          }
          resolve(
            new Response(Buffer.concat(chunks), { status: answer.statusCode ?? 500, headers }),
          )
        })
      },
    )
    call.on('error', reject)
    if (init.body !== undefined) call.write(init.body)
    call.end()
  })
}
