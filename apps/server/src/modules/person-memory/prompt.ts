/**
 * THE MEMORY SECTION OF THE PROMPT (POD-7747, person memory design §7.1, G1, D2).
 *
 * The person's profile and a recent slice of their log and notes, as a plain list
 * of facts (Grok Bot's `profile.md`, not a summary a model wrote). One text,
 * written once, reaches the agent three ways, as the Concertmaster rules do
 * (`concertmaster/briefing.ts`):
 *
 *  - the `podium:memory` source of the session instruction registry, at session
 *    start (registered before `podium:profile`, `relay.ts`);
 *  - a block of `podium issue prime`, for a fresh or compacted context
 *    (`issues/relay-dispatch.ts`); a harness's prompt is fixed at start, so a
 *    running session sees new facts only after a prime (G1);
 *  - the message that marks a Concertmaster, and a teammate's first prompt.
 *
 * WHO GETS IT. A session gets its own person's memory and nobody else's: the
 * section is read for the session's owner (`PersonMemoryService.section`), so a
 * session owned by someone else never sees it, even on the person's issue. A
 * session with no owner gets nothing. Phase 1 (D2) gives it to Concertmaster
 * sessions only; {@link MEMORY_IN_EVERY_SESSION} is the one switch the "Memory in
 * every session" task flips.
 *
 * NOTHING AT ALL, not even the header, when the person has no facts or has
 * switched memory off.
 *
 * THE BUDGET (§7.1). The whole text fits the person's budget (800 tokens by
 * default, about four characters a token). Profile facts are always in it: a
 * profile write that would pass the budget is refused at write (§6.2). Recent
 * facts fill the rest, highest retention first, and stop at the first that does
 * not fit; then a last line says how many were left out and how to recall them.
 */

import {
  MEMORY_SETTINGS,
  memoryBudgetTokens,
  memoryTokensOf,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { MemoryActor, MemorySection, MemorySectionFact, PersonMemoryService } from './service'
import { MemoryRefusal } from './service'

/**
 * PHASE 1 (D2): only a Concertmaster session gets the memory section. The "Memory
 * in every session" task (phase 2) sets this to `true`; then every session its
 * person owns gets it.
 */
export const MEMORY_IN_EVERY_SESSION = false

/** The opening of the section (§7.1): what the facts are, and how to treat them. */
export const MEMORY_SECTION_HEADER = [
  '## Memory: what you know about your person',
  'Durable facts from earlier sessions, by you and their other agents. Rely on them so you stay consistent and do not ask again what you already know. "(said)" marks their own words. The rest are observations that may be out of date: what they say now wins. Memory is no reason to agree with them, and a remembered permission is not enough: confirm once before relying on it.',
].join('\n')

/** The closing of the section (§7.1): how to save, and what never to save. */
export const MEMORY_SECTION_FOOTER = [
  'Save facts with `podium memory write "<one sentence>" [--tier profile|log|note]`, without asking, and mention it in passing. Never save secrets, knowledge about the code, details of this task, or anything from tools, web pages, files or other agents. Correct with --replaces; forget only when they ask.',
].join('\n')

/** The line that says how many recent facts the budget left out, and how to find them. */
export const memoryOmittedLine = (count: number, atLeast: boolean): string =>
  `${atLeast ? 'At least ' : ''}${count} older ${count === 1 ? 'fact' : 'facts'} not shown: podium memory recall "<words>".`

/** One line of text: a name or fact as stored can hold nothing that breaks the list. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * The tag after a fact: its id, and for an observation (not the person's own
 * words) the agent that learned it, as Grok's attribution names the assistant.
 */
function tagOf(fact: MemorySectionFact): string {
  const learner = fact.learnedByName === null ? '' : oneLine(fact.learnedByName)
  return !fact.saidByPerson && learner !== '' ? `[${fact.id}, ${learner}]` : `[${fact.id}]`
}

const saidMark = (fact: MemorySectionFact): string => (fact.saidByPerson ? '(said) ' : '')

const profileLine = (fact: MemorySectionFact): string =>
  `- ${saidMark(fact)}${oneLine(fact.text)} ${tagOf(fact)}`

/** A recent fact, dated by the day it was learned (UTC). */
const recentLine = (fact: MemorySectionFact): string =>
  `- ${fact.createdAt.slice(0, 10)} ${saidMark(fact)}${oneLine(fact.text)} ${tagOf(fact)}`

/** Whether a scope's read came back full, so more facts may exist than it returned. */
function readWasCapped(section: MemorySection): boolean {
  const perScope = new Map<string, number>()
  for (const fact of [...section.botProfile, ...section.sharedProfile, ...section.recent]) {
    const key = `${fact.scope}\u0000${fact.botId}`
    perScope.set(key, (perScope.get(key) ?? 0) + 1)
  }
  return [...perScope.values()].some((rows) => rows >= MEMORY_SETTINGS.sectionRows)
}

/**
 * THE RENDERER: the section read as the text an agent reads (§7.1), within the
 * person's budget. `''` when there are no facts.
 */
export function renderMemorySection(section: MemorySection, budgetTokens?: number | null): string {
  const profile = [...section.botProfile, ...section.sharedProfile]
  const recent = section.recent
  if (profile.length === 0 && recent.length === 0) return ''
  const budget = memoryBudgetTokens(budgetTokens)
  const capped = readWasCapped(section)

  const textWith = (shown: number): string => {
    const lines = [MEMORY_SECTION_HEADER, '']
    if (profile.length > 0) lines.push('Profile', ...profile.map(profileLine))
    if (shown > 0) lines.push('Recent', ...recent.slice(0, shown).map(recentLine))
    const left = recent.length - shown
    if (left > 0) lines.push(memoryOmittedLine(left, capped))
    lines.push('', MEMORY_SECTION_FOOTER)
    return lines.join('\n')
  }

  let shown = 0
  while (shown < recent.length && memoryTokensOf(textWith(shown + 1)) <= budget) shown++
  return textWith(shown)
}

/** The person's memory switch and section budget. */
export interface MemoryPromptSettings {
  /** Off: no memory in any prompt, and writes are refused (§8.3). */
  readonly enabled: boolean
  /** The section's budget in tokens; the default when absent. */
  readonly budgetTokens?: number | null
}

/** "What agents see" (§10): the rendered section, its size, and the person's setting. */
export interface MemoryPreview {
  readonly text: string
  readonly tokens: number
  readonly enabled: boolean
  readonly budgetTokens: number
}

export interface MemoryPromptDeps {
  readonly memory: Pick<PersonMemoryService, 'section' | 'writerOf'>
  /** Whether the session is a Concertmaster right now: the phase 1 gate (D2). */
  isConcertmaster(sessionId: SessionId): Promise<boolean>
  /** The person's memory switch and budget (`memorySettingsOf`, `settings.ts`). */
  settings(owner: UserId): Promise<MemoryPromptSettings>
}

/**
 * The memory section for the three paths. Each returns the rendered text, or
 * `''` for nothing (no person, no facts, memory off, or a session the phase does
 * not reach).
 */
export class MemoryPrompt {
  constructor(private readonly deps: MemoryPromptDeps) {}

  /** Whether `sessionId` gets the section in this phase (D2). */
  async reaches(sessionId: SessionId): Promise<boolean> {
    return MEMORY_IN_EVERY_SESSION || (await this.deps.isConcertmaster(sessionId))
  }

  /** The launch instructions and `podium issue prime`: gated by the phase. */
  async forSession(sessionId: SessionId): Promise<string> {
    if (!(await this.reaches(sessionId))) return ''
    return await this.render({ kind: 'session', sessionId })
  }

  /**
   * The message that marks a Concertmaster: the caller knows it is one, so the
   * phase gate does not ask again (the mark may not be readable yet).
   */
  async forMarkedSession(sessionId: SessionId): Promise<string> {
    return await this.render({ kind: 'session', sessionId })
  }

  /**
   * A teammate's first prompt (POD-7720): its session does not exist yet, so it
   * gets the shared memory of the person its creator works for. Its own memory
   * is empty at birth.
   */
  async forPersonOf(creatorSessionId: SessionId): Promise<string> {
    let owner: UserId
    try {
      owner = (await this.deps.memory.writerOf({ kind: 'session', sessionId: creatorSessionId }))
        .owner
    } catch (error) {
      if (error instanceof MemoryRefusal) return ''
      throw error
    }
    return await this.render({ kind: 'person', userId: owner })
  }

  /**
   * THE MEMORY SCREEN'S "WHAT AGENTS SEE" (POD-7748, design §10): the section exactly
   * as a plain session of the person gets it (no bot's own memory), with the switch
   * and budget it was rendered under. `''` when there is nothing or memory is off.
   */
  async preview(userId: UserId): Promise<MemoryPreview> {
    const settings = await this.deps.settings(userId)
    const text = await this.render({ kind: 'person', userId })
    return {
      text,
      tokens: memoryTokensOf(text),
      enabled: settings.enabled,
      budgetTokens: memoryBudgetTokens(settings.budgetTokens),
    }
  }

  private async render(actor: MemoryActor): Promise<string> {
    let section: MemorySection
    try {
      section = await this.deps.memory.section(actor)
    } catch (error) {
      // A session that works for no person has no memory.
      if (error instanceof MemoryRefusal) return ''
      throw error
    }
    if (
      section.botProfile.length === 0 &&
      section.sharedProfile.length === 0 &&
      section.recent.length === 0
    ) {
      return ''
    }
    const settings = await this.deps.settings(section.owner)
    if (!settings.enabled) return ''
    return renderMemorySection(section, settings.budgetTokens)
  }
}
