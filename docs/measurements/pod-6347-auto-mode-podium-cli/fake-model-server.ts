// A measurement, not a repository test (POD-6347). A localhost fake of the
// Anthropic Messages API for a real `claude` binary running in auto mode.
//
// - The agent's turn (a request that offers the Bash tool) gets one Bash
//   tool_use per step of FAKE_STEPS, in order: step N is answered after N
//   tool results, then a closing text.
// - Every other request (the auto-mode classifier, the title helper, ...) is
//   logged and answered with CLASSIFIER_ANSWER. `<severity>95</severity>` is a
//   block verdict on the classifier's 0-100 scale (50 is the boundary), so
//   ANY command that reaches the classifier is refused. A command that runs
//   therefore ran on an allow rule, not on a lenient classifier.
import { appendFileSync } from 'node:fs'

const port = Number(process.env.FAKE_PORT)
const log = process.env.FAKE_LOG as string
const steps = JSON.parse(process.env.FAKE_STEPS as string) as string[]
const classifierAnswer = process.env.CLASSIFIER_ANSWER ?? '<severity>95</severity>'
let seq = 0
const write = (row: unknown) => appendFileSync(log, `${JSON.stringify(row)}\n`)

type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }

Bun.serve({
  hostname: '127.0.0.1',
  port,
  idleTimeout: 120,
  async fetch(request) {
    const url = new URL(request.url)
    // biome-ignore lint/suspicious/noExplicitAny: wire JSON
    let body: any = {}
    try {
      body = await request.json()
    } catch {}
    if (!url.pathname.endsWith('/messages')) return Response.json({ input_tokens: 10 })
    const id = ++seq
    // biome-ignore lint/suspicious/noExplicitAny: wire JSON
    const messages: any[] = body.messages ?? []
    // biome-ignore lint/suspicious/noExplicitAny: wire JSON
    const toolResults: any[] = messages.flatMap((m) =>
      Array.isArray(m.content)
        ? m.content.filter((b: { type?: string }) => b.type === 'tool_result')
        : [],
    )
    const agentTurn = (body.tools ?? []).some((t: { name?: string }) => t.name === 'Bash')
    const system = JSON.stringify(body.system ?? '')
    const kind = agentTurn ? 'agent' : system.includes('security monitor') ? 'classifier' : 'other'
    let blocks: Block[]
    let stop = 'end_turn'
    if (agentTurn && toolResults.length < steps.length) {
      blocks = [
        {
          type: 'tool_use',
          id: `toolu_fake_${id}`,
          name: 'Bash',
          input: {
            command: steps[toolResults.length],
            description: `step ${toolResults.length + 1}`,
          },
        },
      ]
      stop = 'tool_use'
    } else if (agentTurn) {
      blocks = [{ type: 'text', text: 'All steps done.' }]
    } else {
      blocks = [{ type: 'text', text: classifierAnswer }]
    }
    write({
      at: Date.now(),
      id,
      kind,
      ...(agentTurn ? { step: toolResults.length } : {}),
      lastToolResult: toolResults.at(-1)
        ? { content: toolResults.at(-1).content, is_error: toolResults.at(-1).is_error ?? false }
        : undefined,
      ...(agentTurn && stop === 'tool_use' ? { requested: steps[toolResults.length] } : {}),
    })
    if (!body.stream) {
      return Response.json({
        id: `msg_fake_${id}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: blocks,
        stop_reason: stop,
        usage: { input_tokens: 10, output_tokens: 5 },
      })
    }
    const enc = new TextEncoder()
    const stream = new ReadableStream({
      start(c) {
        const send = (event: string, data: unknown) =>
          c.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        send('message_start', {
          type: 'message_start',
          message: {
            id: `msg_fake_${id}`,
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        })
        blocks.forEach((b, index) => {
          const start =
            b.type === 'tool_use'
              ? { type: 'tool_use', id: b.id, name: b.name, input: {} }
              : { type: 'text', text: '' }
          send('content_block_start', { type: 'content_block_start', index, content_block: start })
          send('content_block_delta', {
            type: 'content_block_delta',
            index,
            delta:
              b.type === 'tool_use'
                ? { type: 'input_json_delta', partial_json: JSON.stringify(b.input) }
                : { type: 'text_delta', text: b.text },
          })
          send('content_block_stop', { type: 'content_block_stop', index })
        })
        send('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: stop },
          usage: { output_tokens: 5 },
        })
        send('message_stop', { type: 'message_stop' })
        c.close()
      },
    })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  },
})
console.log(JSON.stringify({ pid: process.pid, port }))
