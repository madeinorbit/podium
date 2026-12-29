/**
 * `set_defaults` (POD-9405): what every later task of this connection runs with, said once. The
 * words are matched and checked as start_task's are ({@link resolveDefaults}); the choices are kept
 * on the connection, where the person sees and changes them too (Settings › Connections).
 */

import {
  askedOf,
  CHOICE_FIELDS,
  type ChoiceField,
  type RememberedView,
  readerOf,
  readFleet,
  rememberedView,
  resolveDefaults,
  START_CHOICE_PROPERTIES,
} from './start-options'
import { textResult } from './task-tools'
import { literal, ToolRefusal } from './tool-refusal'
import type { AssistantTool, AssistantToolContext } from './tools'

const NULLABLE = { type: ['string', 'null'] } as const

export const REMEMBERED_SCHEMA = {
  type: 'object',
  description:
    'What this connection remembers for every task (set_defaults). Null: nothing, so the agent profile or the person’s own default decides.',
  properties: { machine: NULLABLE, agent: NULLABLE, model: NULLABLE, effort: NULLABLE },
  required: [...CHOICE_FIELDS],
} as const

/** What the connection remembers now, by name. */
export async function rememberedNow(
  ctx: AssistantToolContext,
  defaults = ctx.connection.defaults,
): Promise<RememberedView> {
  const { machineId } = defaults
  const [fleet, names] = await Promise.all([
    readFleet(ctx),
    ctx.services.machines.machineNames(machineId ? [machineId] : []),
  ])
  return rememberedView(defaults, fleet, names)
}

/** `machine "flatblock", model "GPT-6.3 Astra"`, or null when nothing is remembered. */
export function rememberedLine(view: RememberedView): string | null {
  const parts = CHOICE_FIELDS.flatMap((field) =>
    view[field] === null ? [] : [`${field} ${literal(view[field])}`],
  )
  return parts.length > 0 ? parts.join(', ') : null
}

const said = (field: ChoiceField) => ({
  ...START_CHOICE_PROPERTIES[field],
  description: {
    machine: 'The computer to use from now on, as the person says it, e.g. "flatblock", "my Mac".',
    agent: 'The coding agent, e.g. "Codex". A model alone is enough.',
    model:
      'The model, in the person’s words, e.g. "GPT-6.3 Astra", "Opus". The one it names now is kept, not each newer version.',
    effort: 'How hard the model thinks, e.g. "low", "high", "max".',
  }[field],
})

export const SET_DEFAULTS_TOOL: AssistantTool = {
  name: 'set_defaults',
  title: 'Remember what tasks run with',
  description:
    'Remember the machine, agent, model or effort for all later tasks from this connection. Only when the person asks for it to be remembered ("always use flatblock with Astra on high"); for one task, name them in start_task instead. start_task then uses them by itself, so never pass them again. It holds for every repository. What a start_task names always wins: a model remembered for one agent is never used with another, and a profile named there brings its own agent, model and effort. What is remembered comes before the profile set for you in Settings. What you do not name here stays as it was; clear forgets. The answer is what is remembered now.',
  inputSchema: {
    type: 'object',
    properties: {
      machine: said('machine'),
      agent: said('agent'),
      model: said('model'),
      effort: said('effort'),
      clear: {
        type: 'array',
        items: { type: 'string', enum: [...CHOICE_FIELDS, 'all'] },
        description:
          'What to forget, e.g. ["effort"], or ["all"]. Forgetting the agent forgets its model.',
      },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      remembered: REMEMBERED_SCHEMA,
      warning: {
        ...NULLABLE,
        description: 'Something the person must do before a task can start with this.',
      },
    },
    required: ['remembered', 'warning'],
  },
  annotations: {
    title: 'Remember what tasks run with',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async run(args, ctx) {
    const asked = askedOf(args)
    const words = Object.fromEntries(
      CHOICE_FIELDS.flatMap((field) => (asked[field] ? [[field, asked[field]]] : [])),
    )
    const cleared = Array.isArray(args.clear) ? args.clear.map(String) : []
    const clear = CHOICE_FIELDS.filter(
      (field) => cleared.includes('all') || cleared.includes(field),
    )
    if (clear.length === 0 && Object.keys(words).length === 0) {
      throw new ToolRefusal(
        'nothing to remember: pass machine, agent, model or effort, or clear. list_options shows what is remembered now',
      )
    }
    const { connection } = ctx
    const { change, signedOut } = await resolveDefaults(
      readerOf(ctx),
      words,
      clear,
      connection.defaults,
    )
    const saved = await ctx.services.assistantConnections.updatePolicy(
      connection.memberId,
      connection.id,
      { defaults: change },
    )
    const remembered = await rememberedNow(ctx, saved.defaults)
    const warning = signedOut
      ? `${signedOut}; the person must sign it in there before a task can start with this.`
      : null
    const line = rememberedLine(remembered)
    return textResult(
      [
        line
          ? `Remembered for every task from here on: ${line}.`
          : 'Nothing is remembered; the person’s own defaults decide.',
        ...(warning ? [warning] : []),
        'The person can see and change it in Podium: Settings › Connections.',
      ].join('\n'),
      { remembered, warning },
    )
  },
}
