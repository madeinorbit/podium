/** The labels a task can carry: the workspace's own list. A new one is made in Podium. */

import { literal, ToolRefusal } from './tool-refusal'
import type { AssistantToolContext } from './tools'

/** At most this many names in a refusal. */
const MANY = 50

const key = (name: string): string => name.trim().toLowerCase()

/** Every label there is, by name. */
export const labelNames = async (ctx: AssistantToolContext): Promise<string[]> =>
  (await ctx.services.issues.reports.labelList()).map(({ name }) => name)

/** `asked` as Podium spells them, or the refusal that lists the labels there are. */
export async function knownLabels(
  ctx: AssistantToolContext,
  asked: readonly string[],
): Promise<string[]> {
  if (asked.length === 0) return []
  const known = new Map((await labelNames(ctx)).map((name) => [key(name), name]))
  const missing = asked.filter((name) => !known.has(key(name)))
  if (missing.length > 0) {
    const names = [...known.values()]
    throw new ToolRefusal(
      `Podium has no label ${missing.map(literal).join(', ')}. ${
        names.length === 0
          ? 'It has none yet'
          : `It has ${names.slice(0, MANY).map(literal).join(', ')}${names.length > MANY ? ` and ${names.length - MANY} more (list_options shows them)` : ''}`
      }; the person makes a new one in Podium. Nothing was changed.`,
    )
  }
  return asked.map((name) => known.get(key(name)) ?? name)
}
