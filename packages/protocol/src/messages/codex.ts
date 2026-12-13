import { boundedArray, WIRE_SHORT_LIST_MAX } from '@podium/model'
import { z } from 'zod'

// ── Server-side LLM over a catalog Codex login (POD-4750; machine query POD-8028) ──
// The server's built-in AI (one-shot background completions and any other
// server-side LLM call on the `codex` provider) runs on the ChatGPT login of
// the machine the catalog names — never on a login file on the server's own
// host. The daemon on that machine performs the Codex Responses API call with
// its CLI-maintained token and returns ONLY the model's reply: the token never
// leaves its machine.
//
// The call is the machine query `codex.complete` (`machine-queries.ts`): the
// request and answer below are its shapes. The message/tool shapes mirror the
// server's internal LLM shapes (`apps/server/src/llm.ts`) and the harness's
// Responses wire (`packages/harness/src/adapters/codex/responses.ts`) field for
// field, so the HTTP call the daemon makes is byte-identical to the one the
// server used to make.

/** One chat message, exactly as the server's LLM layer shapes it. */
export const CodexLlmMessageWire = z.union([
  z.object({ role: z.literal('system'), content: z.string() }),
  z.object({ role: z.literal('user'), content: z.string() }),
  z.object({
    role: z.literal('assistant'),
    content: z.string(),
    toolCalls: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          /** JSON-encoded arguments, exactly as the model produced them. */
          arguments: z.string(),
        }),
      )
      .optional(),
  }),
  z.object({
    role: z.literal('tool'),
    content: z.string(),
    toolCallId: z.string(),
    name: z.string(),
  }),
])
export type CodexLlmMessageWire = z.infer<typeof CodexLlmMessageWire>

/** One function tool the model may call. */
export const CodexLlmToolWire = z.object({
  name: z.string(),
  description: z.string(),
  /** JSON Schema for the arguments object. */
  parameters: z.record(z.string(), z.unknown()),
})
export type CodexLlmToolWire = z.infer<typeof CodexLlmToolWire>

/** server -> daemon: "run one Responses turn on your machine's Codex login". */
export const CodexTurnRequest = z.object({
  /** Resolved model ('auto' resolved server-side; the daemon sees a real slug). */
  model: z.string(),
  messages: z.array(CodexLlmMessageWire),
  tools: z.array(CodexLlmToolWire),
  effort: z.enum(['low', 'medium', 'high']),
})
export type CodexTurnRequest = z.infer<typeof CodexTurnRequest>

/**
 * daemon -> server: the turn's outcome. A failure of the model call itself rides
 * `ok: false` with an actionable `error` (login missing or expired, model
 * timeout, backend refusal) so the server can show it. The answer NEVER carries
 * credential material — only the model's text and tool calls.
 */
export const CodexTurnAnswer = z.object({
  ok: z.boolean(),
  text: z.string().optional(),
  toolCalls: boundedArray(
    z.object({
      id: z.string(),
      name: z.string(),
      arguments: z.string(),
    }),
    WIRE_SHORT_LIST_MAX,
  ).optional(),
  error: z.string().optional(),
})
export type CodexTurnAnswer = z.infer<typeof CodexTurnAnswer>
