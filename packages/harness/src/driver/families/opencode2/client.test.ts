import { describe, expect, it, vi } from 'vitest'
import { opencodePartToItems } from '../../../adapters/opencode/transcript.js'
import { deltaItemIdForPart, partToItems } from '../opencode/map.js'
import { createOpencode2Client } from './client.js'

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })

function makeClient(fetch: typeof globalThis.fetch, timeoutMs?: number) {
  return createOpencode2Client({
    baseUrl: 'http://127.0.0.1:41427',
    username: 'opencode',
    password: 'secret',
    directory: '/repo',
    fetch,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
}

describe('OpenCode 2 client adapter', () => {
  it('applies effort-only changes to the current model and clears an explicit variant for Auto', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (init?.method === 'GET')
        return json({
          data: { id: 'ses_v2', model: { providerID: 'openai', id: 'gpt-5', variant: 'low' } },
        })
      if (String(url).endsWith('/prompt')) {
        const body = JSON.parse(String(init?.body))
        return json({ data: { id: body.id, sessionID: 'ses_v2', type: 'user', delivery: 'queue' } })
      }
      return json({ data: {} })
    })
    const client = makeClient(fetch)
    for (const [messageID, variant] of [
      ['msg_high', 'high'],
      ['msg_auto', ''],
    ]) {
      await client.prompt('ses_v2', {
        messageID: messageID!,
        variant,
        parts: [{ type: 'text', text: 'hi' }],
      })
    }
    const changes = fetch.mock.calls
      .filter(([url]) => String(url).endsWith('/model'))
      .map(([, init]) => JSON.parse(String(init?.body)))
    expect(changes).toEqual([
      { model: { providerID: 'openai', id: 'gpt-5', variant: 'high' } },
      { model: { providerID: 'openai', id: 'gpt-5' } },
    ])
  })

  it('resolves Auto from the model default API in the session directory', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      json({ data: { providerID: 'openai', id: 'default-model' } }),
    )
    expect(await makeClient(fetch).defaultModel!()).toEqual({
      providerID: 'openai',
      modelID: 'default-model',
    })
    const url = new URL(String(fetch.mock.calls[0]?.[0]))
    expect(url.pathname).toBe('/api/model/default')
    expect(url.searchParams.get('location[directory]')).toBe('/repo')
  })

  it('configures and admits a prompt through the v2 session API', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
      String(url).endsWith('/prompt')
        ? json({ data: { id: 'msg_ours', sessionID: 'ses_v2', type: 'user', delivery: 'queue' } })
        : json({ data: {} }),
    )
    const client = makeClient(fetch)

    const admission = await client.prompt('ses_v2', {
      messageID: 'msg_ours',
      model: { providerID: 'openai', modelID: 'gpt-5' },
      agent: 'build',
      system: 'Stay focused.',
      variant: 'high',
      parts: [
        { type: 'text', text: 'Ship it' },
        { type: 'file', mime: 'text/plain', filename: 'notes.txt', url: 'file:///tmp/notes.txt' },
      ],
    })

    expect(
      fetch.mock.calls.map(([url, init]) => [
        String(url),
        init?.method,
        init?.body && JSON.parse(String(init.body)),
      ]),
    ).toEqual([
      [
        'http://127.0.0.1:41427/api/session/ses_v2/model',
        'POST',
        { model: { providerID: 'openai', id: 'gpt-5', variant: 'high' } },
      ],
      ['http://127.0.0.1:41427/api/session/ses_v2/agent', 'POST', { agent: 'build' }],
      [
        'http://127.0.0.1:41427/api/session/ses_v2/instructions/entries/podium-system',
        'PUT',
        { value: 'Stay focused.' },
      ],
      [
        'http://127.0.0.1:41427/api/session/ses_v2/prompt',
        'POST',
        {
          id: 'msg_ours',
          text: 'Ship it',
          files: [{ uri: 'file:///tmp/notes.txt', name: 'notes.txt' }],
          delivery: 'queue',
        },
      ],
    ])
    // The admitted input is held outside the conversation until promotion.
    expect(admission).toEqual({ held: 'durable' })
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      authorization: 'Basic b3BlbmNvZGU6c2VjcmV0',
    })
  })

  it('names the part history reads back, the same on a repeat', async () => {
    // A repeat answers with the FIRST admission under that id (beta-18866).
    const row = {
      id: 'msg_ours',
      sessionID: 'ses_v2',
      type: 'user',
      text: 'first',
      time: { created: 5 },
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
      String(url).includes('/message?')
        ? json({ data: [row], cursor: { next: null } })
        : json({ data: { ...row, payload: { text: 'first' } } }),
    )
    const client = makeClient(fetch)
    const prompt = { messageID: 'msg_ours', parts: [{ type: 'text' as const, text: 'again' }] }

    const first = await client.prompt('ses_v2', prompt)
    const repeat = await client.prompt('ses_v2', prompt)
    const [message] = await client.messages('ses_v2')

    expect(repeat).toEqual(first)
    expect(first).toEqual({ held: 'durable' })
    expect(message?.parts.map((part) => part.id)).toEqual(['msg_ours:0'])
  })

  it('does not credit a malformed admission naming another session', async () => {
    // The admission must echo our session. Real cross-session id collisions
    // answer 409 instead (POD-4864; replayed in prompt-contract.test.ts).
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      json({ data: { id: 'msg_ours', sessionID: 'ses_other', type: 'user' } }),
    )
    const client = makeClient(fetch)

    await expect(
      client.prompt('ses_v2', { messageID: 'msg_ours', parts: [{ type: 'text', text: 'hi' }] }),
    ).rejects.toThrow(/did not admit msg_ours to ses_v2/)
  })

  it('translates pending forms and replies with field-keyed v2 answers', async () => {
    const form = {
      id: 'frm_1',
      sessionID: 'ses_v2',
      title: 'Release',
      fields: [
        {
          key: 'channel',
          type: 'string',
          title: 'Channel',
          options: [{ value: 'stable', label: 'Stable', description: 'Production' }],
        },
        { key: 'notify', type: 'boolean', title: 'Notify users' },
        {
          key: 'regions',
          type: 'multiselect',
          title: 'Regions',
          options: [
            { value: 'eu', label: 'Europe' },
            { value: 'us', label: 'United States' },
          ],
        },
      ],
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
      String(url).endsWith('/form') ? json({ data: [form] }) : json({ data: {} }),
    )
    const client = makeClient(fetch)
    await client.getSession('ses_v2').catch(() => undefined)

    await expect(client.questions()).resolves.toEqual([
      {
        id: 'frm_1',
        sessionID: 'ses_v2',
        questions: [
          {
            question: 'Channel',
            header: 'Release',
            options: [{ label: 'Stable', description: 'Production' }],
            multiple: false,
            custom: false,
          },
          {
            question: 'Notify users',
            header: 'Release',
            options: [{ label: 'Yes' }, { label: 'No' }],
            multiple: false,
            custom: false,
          },
          {
            question: 'Regions',
            header: 'Release',
            options: [{ label: 'Europe' }, { label: 'United States' }],
            multiple: true,
            custom: false,
          },
        ],
      },
    ])

    await client.replyQuestion('frm_1', [['Stable'], ['Yes'], ['Europe', 'United States']])
    const [, init] = fetch.mock.calls.at(-1) ?? []
    expect(init?.body && JSON.parse(String(init.body))).toEqual({
      answer: { channel: 'stable', notify: true, regions: ['eu', 'us'] },
    })
  })

  it('maps v2 message history into the shared OpenCode transcript shape', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
      String(url).includes('cursor=next-page')
        ? json({
            data: [
              {
                id: 'msg_a',
                type: 'assistant',
                time: { created: 2, completed: 3 },
                model: { providerID: 'openai', id: 'gpt-5' },
                content: [{ type: 'text', text: 'Hi' }],
              },
            ],
            cursor: { next: null },
          })
        : json({
            data: [
              {
                id: 'msg_u',
                type: 'user',
                text: 'Hello',
                time: { created: 1 },
              },
            ],
            cursor: { next: 'next-page' },
          }),
    )

    await expect(makeClient(fetch).messages('ses_v2')).resolves.toMatchObject([
      {
        info: { id: 'msg_u', sessionID: 'ses_v2', role: 'user' },
        parts: [{ id: 'msg_u:0', messageID: 'msg_u', text: 'Hello' }],
      },
      {
        info: {
          id: 'msg_a',
          sessionID: 'ses_v2',
          role: 'assistant',
          providerID: 'openai',
          modelID: 'gpt-5',
        },
        parts: [{ id: 'msg_a:0', messageID: 'msg_a', text: 'Hi' }],
      },
    ])
    expect(String(fetch.mock.calls[0]?.[0])).toContain('order=asc&limit=200')
    expect(String(fetch.mock.calls[1]?.[0])).toContain('limit=200&cursor=next-page')
  })

  it('maps live v2 form creation into a shared question ask', async () => {
    const payload = {
      id: 'evt_1',
      created: 10,
      type: 'form.created',
      data: {
        form: {
          id: 'frm_live',
          sessionID: 'ses_v2',
          title: 'Confirm',
          fields: [{ key: 'choice', type: 'boolean', title: 'Proceed?' }],
        },
      },
    }
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(`data:not-json\n\ndata:${JSON.stringify(payload)}\n\n`),
    )
    const controller = new AbortController()
    const iterator = makeClient(fetch).events(controller.signal)[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toMatchObject({
      value: {
        type: 'question.asked',
        properties: {
          id: 'frm_live',
          sessionID: 'ses_v2',
          questions: [{ question: 'Proceed?', header: 'Confirm' }],
        },
      },
    })
    controller.abort()
    await iterator.return?.()
  })
  it('preserves v2 execution failure and interruption verdicts', async () => {
    const frames = [
      {
        id: 'evt_start',
        type: 'session.execution.started',
        data: { sessionID: 'ses_v2' },
      },
      {
        id: 'evt_fail',
        type: 'session.execution.failed',
        data: {
          sessionID: 'ses_v2',
          error: { type: 'provider.no-route', message: 'Model unavailable' },
        },
      },
      {
        id: 'evt_stop',
        type: 'session.execution.interrupted',
        data: { sessionID: 'ses_v2' },
      },
    ]
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')),
    )
    const iterator = makeClient(fetch).events(new AbortController().signal)[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toMatchObject({
      value: {
        type: 'session.status',
        properties: { status: { type: 'busy' } },
      },
    })
    await expect(iterator.next()).resolves.toMatchObject({
      value: {
        type: 'session.error',
        properties: {
          error: { type: 'provider.no-route', message: 'Model unavailable' },
        },
      },
    })
    await expect(iterator.next()).resolves.toMatchObject({
      value: {
        type: 'session.error',
        properties: { error: { name: 'MessageAborted' } },
      },
    })
  })

  it('bounds a loopback request that never answers', async () => {
    let observed: AbortSignal | undefined
    const fetch = vi.fn<typeof globalThis.fetch>(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          observed = init?.signal ?? undefined
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        }),
    )

    await expect(makeClient(fetch, 5).health()).resolves.toBe(false)
    expect(observed?.aborted).toBe(true)
  })
})

it('gives SSE live, REST replay, and the file mapper identical deterministic item IDs', async () => {
  const sessionID = 'ses_v2'
  const messageID = 'msg_a'
  const content = [
    { type: 'reasoning', text: 'Thinking' },
    { type: 'text', text: 'Hello' },
    { type: 'text', text: 'World' },
  ]
  // opencode2 numbers each kind of part from zero (POD-9068).
  const ordinals = [0, 0, 1]
  const frames = content.flatMap((part, index) => [
    {
      id: `delta-${index}`,
      type: `session.${part.type}.delta`,
      data: {
        sessionID,
        assistantMessageID: messageID,
        ordinal: ordinals[index],
        delta: part.text,
      },
    },
    {
      id: `ended-${index}`,
      type: `session.${part.type}.ended`,
      data: { sessionID, assistantMessageID: messageID, ordinal: ordinals[index], text: part.text },
    },
  ])
  const historyBytes = JSON.stringify({
    data: [{ id: messageID, type: 'assistant', time: { created: 1 }, content }],
    cursor: { next: null },
  })
  const eventBytes = frames.map((frame) => `data:${JSON.stringify(frame)}\n\n`).join('')
  const parse = async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
      String(url).includes('/message')
        ? new Response(historyBytes, { headers: { 'content-type': 'application/json' } })
        : new Response(eventBytes),
    )
    const client = makeClient(fetch)
    const [message] = await client.messages(sessionID)
    if (!message) throw new Error('Missing history fixture')
    const controller = new AbortController()
    const iterator = client.events(controller.signal)[Symbol.asyncIterator]()
    const ids: string[] = []
    try {
      for (const part of message.parts) {
        const delta = (await iterator.next()).value
        const ended = (await iterator.next()).value
        if (delta?.type !== 'message.part.delta' || ended?.type !== 'message.part.updated') {
          throw new Error('Missing delta/complete fixture pair')
        }
        expect(delta.properties.partID).toBe(part.id)
        expect(ended.properties.part.id).toBe(part.id)
        const rest = partToItems(sessionID, message.info, part)
        const live = partToItems(sessionID, message.info, ended.properties.part)
        const file = opencodePartToItems({
          sessionId: sessionID,
          messageId: messageID,
          partId: part.id,
          timeCreated: 1,
          timeUpdated: 2,
          messageData: JSON.stringify(message.info),
          partData: JSON.stringify(part),
        })
        expect(live.map((item) => item.id)).toEqual(rest.map((item) => item.id))
        expect(file.map((item) => item.id)).toEqual(rest.map((item) => item.id))
        rest.forEach((item, sub) => {
          expect(deltaItemIdForPart(sessionID, delta.properties.partID, sub)).toBe(item.id)
          ids.push(item.id)
        })
      }
    } finally {
      controller.abort()
      await iterator.return?.()
    }
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    return ids
  }
  expect(await parse()).toEqual(await parse())
})

describe('OpenCode 2 failure answers (POD-4839)', () => {
  it('carries the HTTP status as data, so the driver refuses only a 400 or 404', async () => {
    for (const status of [400, 404, 409]) {
      const client = makeClient(
        vi.fn<typeof globalThis.fetch>(async () => json({ error: 'no' }, status)),
      )
      await expect(
        client.prompt('ses_v2', { messageID: 'msg_ours', parts: [{ type: 'text', text: 'x' }] }),
      ).rejects.toMatchObject({ name: 'OpencodeHttpError', status })
    }
  })
})

describe('OpenCode 2 thinking (POD-9068)', () => {
  it('streams a thought as its own reasoning part, apart from the answer, with its start and end', async () => {
    const sessionID = 'ses_v2'
    const messageID = 'msg_t'
    const at = (s: number) => 1_786_700_000_000 + s * 1000
    const frames = [
      {
        id: 'r-start',
        type: 'session.reasoning.started',
        created: at(1),
        data: { sessionID, assistantMessageID: messageID, ordinal: 0 },
      },
      {
        id: 'r-delta',
        type: 'session.reasoning.delta',
        created: at(2),
        data: { sessionID, assistantMessageID: messageID, ordinal: 0, delta: 'Hmm' },
      },
      {
        id: 'r-end',
        type: 'session.reasoning.ended',
        created: at(13),
        data: { sessionID, assistantMessageID: messageID, ordinal: 0, text: 'Hmm.' },
      },
      {
        id: 't-delta',
        type: 'session.text.delta',
        created: at(14),
        data: { sessionID, assistantMessageID: messageID, ordinal: 0, delta: 'Done' },
      },
    ]
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')),
    )
    const controller = new AbortController()
    const iterator = makeClient(fetch).events(controller.signal)[Symbol.asyncIterator]()
    const events = []
    for (let i = 0; i < frames.length; i++) events.push((await iterator.next()).value)
    controller.abort()
    await iterator.return?.()

    expect(events[0]).toMatchObject({
      type: 'message.part.updated',
      properties: {
        part: { id: 'msg_t:reasoning:0', type: 'reasoning', text: '', time: { start: at(1) } },
      },
    })
    expect(events[1]).toMatchObject({
      type: 'message.part.delta',
      properties: { partID: 'msg_t:reasoning:0', field: 'reasoning', delta: 'Hmm' },
    })
    expect(events[2]).toMatchObject({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'msg_t:reasoning:0',
          type: 'reasoning',
          text: 'Hmm.',
          time: { start: at(1), end: at(13) },
        },
      },
    })
    // The answer's first part has ordinal 0 too, and a part of its own.
    expect(events[3]).toMatchObject({
      type: 'message.part.delta',
      properties: { partID: 'msg_t:0', field: 'text', delta: 'Done' },
    })

    // The finished part is a thinking item under the fragments' identity.
    const ended = events[2]
    if (ended?.type !== 'message.part.updated') throw new Error('no finished part')
    const items = partToItems(
      sessionID,
      { id: messageID, sessionID, role: 'assistant', time: { created: at(0) } },
      ended.properties.part,
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: deltaItemIdForPart(sessionID, 'msg_t:reasoning:0'),
      role: 'thinking',
      text: 'Hmm.',
      ts: new Date(at(1)).toISOString(),
      thinking: { endTs: new Date(at(13)).toISOString() },
    })
  })

  it('reads a stored thought under the same name and times as the live one', async () => {
    const sessionID = 'ses_v2'
    const historyBytes = JSON.stringify({
      data: [
        {
          id: 'msg_t',
          type: 'assistant',
          time: { created: 1 },
          content: [
            { type: 'reasoning', text: 'Hmm.', time: { created: 1000, completed: 13_000 } },
            { type: 'tool', callID: 'call_1' },
            { type: 'text', text: 'Done' },
          ],
        },
      ],
      cursor: { next: null },
    })
    const client = makeClient(
      vi.fn<typeof globalThis.fetch>(
        async () => new Response(historyBytes, { headers: { 'content-type': 'application/json' } }),
      ),
    )
    const [message] = await client.messages(sessionID)
    expect(message?.parts.map((part) => part.id)).toEqual([
      'msg_t:reasoning:0',
      'msg_t:tool:1',
      'msg_t:0',
    ])
    expect(message?.parts[0]?.time).toEqual({ start: 1000, end: 13_000 })
  })
})
