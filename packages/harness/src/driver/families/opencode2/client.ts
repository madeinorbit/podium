import {
  type OpencodeClient,
  type OpencodeClientConfig,
  OpencodeHttpError,
} from '../opencode/client.js'
import type {
  OpencodeEvent,
  OpencodeMessageWithParts,
  OpencodePermissionReply,
  OpencodePromptAdmission,
  OpencodePromptBody,
  OpencodeQuestionAnswers,
  OpencodeQuestionRequest,
  OpencodeSession,
} from '../opencode/protocol.js'
import { pendingPromptIds } from './pending.js'

/** Adapter from the OpenCode 2 preview /api surface to the stable OpenCode
 * runtime port. The admitted preview builds scope session routes by path and
 * `/api/event` across all server locations; unlike v1, their OpenAPI contract
 * exposes no directory query parameter. Payload casts are deliberately bounded
 * by the exact-build admission gate (beta-18743 and beta-18866). Stable
 * 1.18.x uses the v1 client: its /api takes a nested `prompt`, with a different
 * admission/event schema (POD-4864). Keeping this translation here lets both
 * protocol generations share the RuntimeDriver implementation and conformance. */
export function createOpencode2Client(config: OpencodeClientConfig): OpencodeClient {
  const fetcher = config.fetch ?? globalThis.fetch
  const auth = `Basic ${base64(`${config.username}:${config.password}`)}`
  const timeoutMs = config.timeoutMs ?? 30_000
  let session: string | undefined
  const forms = new Map<string, Opencode2Form>()
  const pending = new Map<string, Set<string>>()
  const remember = (sessionID: string, messageID: string, admitted: boolean) => {
    if (!admitted) {
      pending.get(sessionID)?.delete(messageID)
      return
    }
    let ids = pending.get(sessionID)
    if (!ids) {
      ids = new Set()
      pending.set(sessionID, ids)
    }
    ids.add(messageID)
  }
  const request = async (
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    streaming = false,
  ) => {
    const timer = new AbortController()
    const onAbort = (): void => timer.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timeout = setTimeout(() => timer.abort(), timeoutMs)
    if (typeof timeout === 'object' && 'unref' in timeout) timeout.unref()
    let response: Response
    try {
      response = await fetcher(`${config.baseUrl}${path}`, {
        method,
        headers: {
          authorization: auth,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: timer.signal,
      })
    } finally {
      clearTimeout(timeout)
      if (!streaming) signal?.removeEventListener('abort', onAbort)
    }
    // The status travels as data: the driver refuses a send only on the 400 or
    // 404 measured to record nothing, never on a 409, which means the id IS
    // recorded (POD-4834, POD-4839).
    if (!response.ok)
      throw new OpencodeHttpError(response.status, `${method} ${path}`, await response.text())
    return response
  }
  const sid = () => {
    if (!session) throw new Error('opencode2 session is not bound')
    return session
  }

  return {
    baseUrl: config.baseUrl,
    async readJson(path, options) {
      if (!path.startsWith('/') || path.startsWith('//'))
        throw new Error('Expected relative GET path')
      const signal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)])
        : AbortSignal.timeout(options.timeoutMs)
      signal.throwIfAborted()
      const response = await request('GET', path, undefined, signal, true)
      return response.json()
    },
    async health() {
      try {
        await request('GET', '/api/health')
        return true
      } catch {
        return false
      }
    },
    async createSession(input) {
      const model = input?.model
      const response = await request('POST', '/api/session', {
        title: input?.title,
        agent: input?.agent,
        location: { directory: config.directory },
        ...(model
          ? {
              model: {
                providerID: model.providerID,
                id: model.id,
                variant: model.variant,
              },
            }
          : {}),
      })
      const row = ((await response.json()) as { data: OpencodeSession }).data
      session = row.id
      return row
    },
    async defaultModel() {
      const query = new URLSearchParams({ 'location[directory]': config.directory })
      const response = await request('GET', `/api/model/default?${query}`)
      const { data } = (await response.json()) as {
        data: { providerID: string; id: string } | null
      }
      return data ? { providerID: data.providerID, modelID: data.id } : undefined
    },
    async getSession(sessionId) {
      session = sessionId
      const response = await request('GET', `/api/session/${encodeURIComponent(sessionId)}`)
      return ((await response.json()) as { data: OpencodeSession }).data
    },
    async prompt(sessionId, body: OpencodePromptBody): Promise<OpencodePromptAdmission> {
      session = sessionId
      const current =
        !body.model && body.variant !== undefined ? await this.getSession(sessionId) : undefined
      const model =
        body.model ??
        (current?.model
          ? { providerID: current.model.providerID, modelID: current.model.id }
          : body.variant
            ? await this.defaultModel?.()
            : undefined)
      if (body.variant && !model)
        throw new Error('OpenCode has not reported a model to configure effort on')
      if (model) {
        await request('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, {
          model: {
            providerID: model.providerID,
            id: model.modelID,
            ...(body.variant ? { variant: body.variant } : {}),
          },
        })
      }
      if (body.agent) {
        await request('POST', `/api/session/${encodeURIComponent(sessionId)}/agent`, {
          agent: body.agent,
        })
      }
      if (body.system !== undefined) {
        await request(
          'PUT',
          `/api/session/${encodeURIComponent(sessionId)}/instructions/entries/podium-system`,
          {
            value: body.system,
          },
        )
      }
      const text = body.parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
      const files = body.parts
        .filter((part) => part.type === 'file')
        .map((part) => ({ uri: part.url, ...(part.filename ? { name: part.filename } : {}) }))
      /**
       * DURABLE ADMISSION OF ONE INPUT PER ID (POD-4813; measured on
       * beta-18866). The 200 answers with the admitted input, and a repeat of
       * an id answers with the ORIGINAL admission — its first text, no second
       * record, no second turn. This is a durable hold outside the conversation;
       * only promotion and its user row can confirm delivery (POD-4819 §4).
       *
       * `queue` UNLESS THE RUNTIME ASKS TO STEER. A plain send posts only once
       * opencode reports the session idle, and `queue` keeps it waiting if a
       * turn opened in between (a human at an attached terminal). A `steer`
       * (POD-7707) posts into the running turn on purpose: measured on
       * beta-18866, a `steer` prompt posted during a tool call is recorded
       * right after that call and the turn's next step answers it, while a
       * `queue` prompt waits for the whole turn and gets a reply of its own.
       */
      let response: Response
      try {
        response = await request('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
          id: body.messageID,
          text,
          ...(files.length > 0 ? { files } : {}),
          delivery: body.delivery ?? 'queue',
        })
      } catch (error) {
        if (!(error instanceof OpencodeHttpError) || error.status !== 409) throw error
        // Ids are unique per database. Both measured builds answer 409 for
        // another session's id; stable also does so for different text under
        // our id. This means already recorded, never a refusal. Credit only
        // the user text record found under our id in THIS session's history.
        // An absent (possibly pending) record or a failed lookup leaves the
        // original 409 unproven, including when the lookup answers 400/404.
        const recorded = await this.messages(sessionId).catch(() => [])
        if (
          recorded.some(
            (message) =>
              message.info.id === body.messageID &&
              message.info.role === 'user' &&
              message.parts.some((part) => part.type === 'text'),
          )
        ) {
          return { textPartId: userTextPartId(body.messageID) }
        }
        const pendingIds: readonly string[] =
          (await this.pendingPrompts?.(sessionId).catch(() => [])) ?? []
        if (pendingIds.includes(body.messageID)) {
          return { held: 'durable' }
        }
        throw error
      }
      const admitted = ((await response.json()) as { data?: { id?: unknown; sessionID?: unknown } })
        .data
      // A successful admission must echo both our session and our message id.
      // Cross-session collisions answer 409, handled by the lookup above.
      if (admitted?.sessionID !== sessionId || admitted.id !== body.messageID) {
        throw new Error(
          `opencode2 did not admit ${body.messageID} to ${sessionId}: ${JSON.stringify(admitted)}`,
        )
      }
      remember(sessionId, body.messageID, true)
      return { held: 'durable' }
    },
    async abort(sessionId) {
      await request('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`)
    },
    async pendingPrompts(sessionId) {
      const stored = config.databasePath
        ? pendingPromptIds(config.databasePath, sessionId)
        : undefined
      return stored ?? [...(pending.get(sessionId) ?? [])]
    },
    async messages(sessionId) {
      session = sessionId
      const rows: Array<Record<string, unknown>> = []
      let path = `/api/session/${encodeURIComponent(sessionId)}/message?order=asc&limit=200`
      for (;;) {
        const response = await request('GET', path)
        const page = (await response.json()) as {
          data?: Array<Record<string, unknown>>
          cursor?: { next?: string | null }
        }
        rows.push(...(page.data ?? []))
        if (!page.cursor?.next) break
        path = `/api/session/${encodeURIComponent(
          sessionId,
        )}/message?limit=200&cursor=${encodeURIComponent(page.cursor.next)}`
      }
      return rows.map((row): OpencodeMessageWithParts => {
        const id = String(row.id)
        const type = String(row.type)
        const time = row.time as { created?: number; completed?: number } | undefined
        const model = row.model as { id?: string; providerID?: string } | undefined
        const content = Array.isArray(row.content)
          ? (row.content as Array<Record<string, unknown>>)
          : []
        const parts =
          type === 'user'
            ? typeof row.text === 'string'
              ? [{ type: 'text', text: row.text }]
              : []
            : content
        if (type === 'user' && parts.length) remember(sessionId, id, false)
        return {
          info: {
            ...row,
            id,
            sessionID: sessionId,
            role: type === 'user' ? 'user' : type === 'assistant' ? 'assistant' : 'system',
            time,
            ...(model?.id ? { modelID: model.id } : {}),
            ...(model?.providerID ? { providerID: model.providerID } : {}),
          },
          parts: historyPartIds(id, parts).map((partID, index) => {
            const part = parts[index] ?? {}
            const type = String(part.type ?? 'text')
            const span = type === 'reasoning' ? reasoningSpan(part.time) : undefined
            return {
              ...part,
              id: partID,
              messageID: id,
              sessionID: sessionId,
              type,
              ...(span ? { time: span } : {}),
            }
          }),
        }
      })
    },
    async permissions() {
      const response = await request('GET', `/api/session/${encodeURIComponent(sid())}/permission`)
      const rows = ((await response.json()) as { data?: Array<Record<string, unknown>> }).data ?? []
      return rows.map((row) => ({
        id: String(row.id),
        sessionID: String(row.sessionID),
        permission: String(row.action),
        patterns: Array.isArray(row.resources) ? row.resources.map(String) : [],
        metadata: (row.metadata ?? {}) as Record<string, unknown>,
        always: Array.isArray(row.save) ? row.save.map(String) : [],
      }))
    },
    async questions() {
      const response = await request('GET', `/api/session/${encodeURIComponent(sid())}/form`)
      const rows = ((await response.json()) as { data?: Opencode2Form[] }).data ?? []
      forms.clear()
      for (const row of rows) forms.set(row.id, row)
      return rows.map(formToQuestion)
    },
    async replyPermission(requestId, reply: OpencodePermissionReply, message) {
      await request(
        'POST',
        `/api/session/${encodeURIComponent(
          sid(),
        )}/permission/${encodeURIComponent(requestId)}/reply`,
        { reply, message },
      )
    },
    async replyQuestion(requestId: string, answers: OpencodeQuestionAnswers) {
      let form = forms.get(requestId)
      if (!form) {
        const response = await request('GET', `/api/session/${encodeURIComponent(sid())}/form`)
        const rows = ((await response.json()) as { data?: Opencode2Form[] }).data ?? []
        for (const row of rows) forms.set(row.id, row)
        form = forms.get(requestId)
      }
      if (!form) throw new Error(`opencode2 form ${requestId} is no longer pending`)
      const answer = Object.fromEntries(
        form.fields.map((field, index) => [field.key, answerForField(field, answers[index] ?? [])]),
      )
      await request(
        'POST',
        `/api/session/${encodeURIComponent(sid())}/form/${encodeURIComponent(requestId)}/reply`,
        { answer },
      )
      forms.delete(requestId)
    },
    async rejectQuestion(requestId) {
      await request(
        'POST',
        `/api/session/${encodeURIComponent(sid())}/form/${encodeURIComponent(requestId)}/cancel`,
      )
    },
    events(signal, onContextPayload) {
      return events(request, signal, remember, onContextPayload)
    },
  }
}

/** The preview's rows carry content, not parts: a part is named by its row
 *  and its position, and a user row is its one text part. */
function partId(messageId: string, index: number | string): string {
  return `${messageId}:${index}`
}

/** A message's reasoning part, numbered apart from its text parts (POD-9068). */
function reasoningPartId(messageId: string, index: number | string): string {
  return `${messageId}:reasoning:${index}`
}

/**
 * The ids of a stored message's parts, as the live events name them.
 * opencode2 numbers a message's text parts and its reasoning parts each from
 * zero (its `ordinal`), so a text part's id counts only text parts and a
 * reasoning part's only reasoning parts. Any other kind is named by its kind
 * and place, so it never takes a text part's id (POD-9068).
 */
/** A stored thought's times, `{created, completed}` in opencode2, as a part's
 *  `{start, end}`: a thought without an end is still being written (POD-9068). */
function reasoningSpan(time: unknown): { start: number; end?: number } | undefined {
  if (typeof time !== 'object' || time === null) return undefined
  const { created, completed } = time as { created?: unknown; completed?: unknown }
  if (typeof created !== 'number') return undefined
  return { start: created, ...(typeof completed === 'number' ? { end: completed } : {}) }
}

function historyPartIds(
  messageId: string,
  parts: ReadonlyArray<Record<string, unknown>>,
): string[] {
  let text = 0
  let reasoning = 0
  return parts.map((part, index) => {
    const type = String(part.type ?? 'text')
    if (type === 'text') return partId(messageId, text++)
    if (type === 'reasoning') return reasoningPartId(messageId, reasoning++)
    return partId(messageId, `${type}:${index}`)
  })
}

function userTextPartId(messageId: string): string {
  return partId(messageId, 0)
}

type Opencode2FormField = {
  key: string
  type: 'string' | 'number' | 'integer' | 'boolean' | 'multiselect' | 'external'
  title?: string
  description?: string
  options?: Array<{ value: string; label: string; description?: string }>
  custom?: boolean
}

type Opencode2Form = {
  id: string
  sessionID: string
  title: string
  fields: Opencode2FormField[]
}

function formToQuestion(form: Opencode2Form): OpencodeQuestionRequest {
  return {
    id: form.id,
    sessionID: form.sessionID,
    questions: form.fields.map((field) => {
      const options =
        field.type === 'boolean'
          ? [{ label: 'Yes' }, { label: 'No' }]
          : (field.options ?? []).map(({ label, description }) => ({
              label,
              ...(description ? { description } : {}),
            }))
      return {
        question: field.title ?? field.description ?? field.key,
        header: form.title,
        options,
        multiple: field.type === 'multiselect',
        custom:
          field.custom === true ||
          ((field.type === 'string' || field.type === 'number' || field.type === 'integer') &&
            (field.options?.length ?? 0) === 0),
      }
    }),
  }
}

function answerForField(field: Opencode2FormField, labels: readonly string[]): unknown {
  const optionValue = (label: string): string =>
    field.options?.find((option) => option.label === label)?.value ?? label
  if (field.type === 'multiselect') return labels.map(optionValue)
  const value = optionValue(labels[0] ?? '')
  if (field.type === 'boolean') return value.toLowerCase() === 'yes' || value === 'true'
  if (field.type === 'number' || field.type === 'integer') {
    const number = Number(value)
    return Number.isFinite(number) ? number : value
  }
  return value
}

async function* events(
  request: (
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    streaming?: boolean,
  ) => Promise<Response>,
  signal: AbortSignal,
  remember: (sessionID: string, messageID: string, admitted: boolean) => void,
  onContextPayload?: (payload: unknown) => void,
): AsyncIterable<OpencodeEvent> {
  const response = await request('GET', '/api/event', undefined, signal, true)
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ''
  /** When each open reasoning part began, for its finished part (POD-9068). */
  const reasoningStarts = new Map<string, number>()
  try {
    while (!signal.aborted) {
      const next = await reader.read()
      if (next.done) return
      buffer += decoder.decode(next.value, { stream: true })
      for (;;) {
        const end = buffer.indexOf('\n\n')
        if (end < 0) break
        const frame = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const line = frame.split('\n').find((candidate) => candidate.startsWith('data:'))
        if (!line) continue
        let raw: {
          id?: string
          type?: string
          created?: number
          data?: Record<string, unknown>
        }
        try {
          raw = JSON.parse(line.slice(5).trimStart()) as typeof raw
        } catch {
          continue
        }
        onContextPayload?.(raw)
        if (!raw || typeof raw !== 'object') continue
        const data = raw.data ?? {}
        const eventID = raw.id ?? `opencode2-${crypto.randomUUID()}`
        const sessionID = typeof data.sessionID === 'string' ? data.sessionID : undefined
        let mapped: OpencodeEvent | undefined
        if (
          sessionID &&
          (raw.type === 'session.next.prompt.admitted' ||
            raw.type === 'session.inbox.enqueued' ||
            raw.type === 'session.next.prompted' ||
            raw.type === 'session.inbox.delivered')
        ) {
          const messageID = data.messageID ?? data.inboxID
          if (typeof messageID !== 'string' || !messageID) continue
          const admitted =
            raw.type === 'session.next.prompt.admitted' || raw.type === 'session.inbox.enqueued'
          remember(sessionID, messageID, admitted)
          mapped = {
            id: eventID,
            type: admitted ? 'prompt.admitted' : 'prompt.promoted',
            properties: { sessionID, messageID },
          }
        } else if (raw.type === 'form.created') {
          const form = data.form as Opencode2Form | undefined
          if (form)
            mapped = { id: eventID, type: 'question.asked', properties: formToQuestion(form) }
        } else if (raw.type === 'form.replied' && sessionID) {
          mapped = {
            id: eventID,
            type: 'question.replied',
            properties: { sessionID, requestID: String(data.id), answers: [] },
          }
        } else if (raw.type === 'form.cancelled' && sessionID) {
          mapped = {
            id: eventID,
            type: 'question.rejected',
            properties: { sessionID, requestID: String(data.id) },
          }
        } else if (raw.type === 'permission.asked') {
          const permission = (data.request ?? data) as Record<string, unknown>
          const permissionSessionID =
            typeof permission.sessionID === 'string' ? permission.sessionID : undefined
          if (permissionSessionID) {
            mapped = {
              id: eventID,
              type: 'permission.asked',
              properties: {
                id: String(permission.id),
                sessionID: permissionSessionID,
                permission: String(permission.action),
                patterns: Array.isArray(permission.resources)
                  ? permission.resources.map(String)
                  : [],
                metadata: (permission.metadata ?? {}) as Record<string, unknown>,
                always: Array.isArray(permission.save) ? permission.save.map(String) : [],
              },
            }
          }
        } else if (raw.type === 'permission.replied' && sessionID) {
          mapped = {
            id: eventID,
            type: 'permission.replied',
            properties: {
              sessionID,
              requestID: String(data.id ?? data.requestID),
              reply: String(data.reply) as OpencodePermissionReply,
            },
          }
        }
        if (!mapped && raw.type === 'session.execution.started' && sessionID)
          mapped = {
            id: eventID,
            type: 'session.status',
            properties: { sessionID, status: { type: 'busy' } },
          }
        else if (!mapped && raw.type === 'session.execution.succeeded' && sessionID)
          mapped = {
            id: eventID,
            type: 'session.idle',
            properties: { sessionID },
          }
        else if (!mapped && raw.type === 'session.execution.failed' && sessionID)
          mapped = {
            id: eventID,
            type: 'session.error',
            properties: { sessionID, error: data.error ?? data },
          }
        else if (!mapped && raw.type === 'session.execution.interrupted' && sessionID)
          mapped = {
            id: eventID,
            type: 'session.error',
            properties: { sessionID, error: { name: 'MessageAborted', ...data } },
          }
        else if (raw.type === 'session.step.started' && sessionID) {
          const messageID = String(data.assistantMessageID)
          const model = data.model as { id?: string; providerID?: string } | undefined
          mapped = {
            id: eventID,
            type: 'message.updated',
            properties: {
              sessionID,
              info: {
                id: messageID,
                sessionID,
                role: 'assistant',
                time: { created: raw.created },
                modelID: model?.id,
                providerID: model?.providerID,
              },
            },
          }
        } else if (raw.type === 'session.reasoning.started' && sessionID) {
          // A thought began (POD-9068): the part exists, with its start and
          // no text yet, so the chat shows "Thinking…" before any words.
          const messageID = String(data.assistantMessageID)
          const id = reasoningPartId(messageID, String(data.ordinal ?? 0))
          if (typeof raw.created === 'number') reasoningStarts.set(id, raw.created)
          mapped = {
            id: eventID,
            type: 'message.part.updated',
            properties: {
              sessionID,
              time: raw.created,
              part: {
                id,
                messageID,
                sessionID,
                type: 'reasoning',
                text: '',
                ...(typeof raw.created === 'number' ? { time: { start: raw.created } } : {}),
              },
            },
          }
        } else if (
          (raw.type === 'session.text.ended' || raw.type === 'session.reasoning.ended') &&
          sessionID
        ) {
          const messageID = String(data.assistantMessageID)
          const reasoning = raw.type === 'session.reasoning.ended'
          const id = reasoning
            ? reasoningPartId(messageID, String(data.ordinal ?? 0))
            : partId(messageID, String(data.ordinal ?? 0))
          // A finished thought carries when it began and ended, as a part
          // does on the first flavour; without an end it is no item at all.
          const start = reasoning ? (reasoningStarts.get(id) ?? raw.created) : undefined
          if (reasoning) reasoningStarts.delete(id)
          mapped = {
            id: eventID,
            type: 'message.part.updated',
            properties: {
              sessionID,
              time: raw.created,
              part: {
                id,
                messageID,
                sessionID,
                type: reasoning ? 'reasoning' : 'text',
                text: String(data.text ?? ''),
                ...(reasoning && typeof raw.created === 'number'
                  ? { time: { start: start ?? raw.created, end: raw.created } }
                  : {}),
              },
            },
          }
        } else if (
          (raw.type === 'session.text.delta' || raw.type === 'session.reasoning.delta') &&
          sessionID
        ) {
          const messageID = String(data.assistantMessageID)
          const reasoning = raw.type === 'session.reasoning.delta'
          mapped = {
            id: eventID,
            type: 'message.part.delta',
            properties: {
              sessionID,
              messageID,
              // opencode2 numbers a message's text parts and its reasoning
              // parts separately, so each kind takes its own part id: under
              // one, a thought and the answer after it were one row of text.
              partID: reasoning
                ? reasoningPartId(messageID, String(data.ordinal ?? 0))
                : partId(messageID, String(data.ordinal ?? 0)),
              field: reasoning ? 'reasoning' : 'text',
              delta: String(data.delta ?? ''),
            },
          }
        }
        if (mapped) yield mapped
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function base64(value: string): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(value).toString('base64')
  return btoa(value)
}
