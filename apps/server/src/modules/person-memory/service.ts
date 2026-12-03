/**
 * PERSON MEMORY (POD-7745, person memory design §5–§9, §11).
 *
 * Facts an agent learned about its person, kept in the workspace's database: the
 * person's shared memory (scope `user`) and each lasting bot's own (scope `agent`,
 * a Concertmaster session, POD-7720). This service is what every memory surface
 * calls: the `podium memory` command (write, forget, recall), the memory section
 * of the prompt (its read), and the Memory screen (edit, pin, forget).
 *
 * WHO MAY DO WHAT (§5.2, §11, D7). A session works for the person who owns it
 * (`sessions.owner_user_id`); it reads and writes that person's shared memory, and,
 * when it is a lasting bot, its own. A bot's own memory is reachable from that bot
 * alone. A session with no owner has no memory. The person reaches all of their
 * facts from the Memory screen. There is no read path for anyone else: a workspace
 * admin included. A removed member's memory is deleted with them ({@link removeOwner}).
 *
 * WRITES (§8.2). One short transaction: find a duplicate, insert or reinforce, add
 * the evidence row, capture the change. A duplicate (the same text once case, spaces
 * and punctuation are folded, in the same scope) adds no fact: it reinforces the one
 * it matched (§6.3). `replaces` keeps the old fact as history (G3); an inferred fact
 * may not replace one the person said. Recall and the section read never reinforce.
 *
 * Faded facts are not deleted here (the daily job does that, §9.3); they are left
 * out of the section and of recall unless recall asks for `all`.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import {
  fadesAtMs as fadesAtOf,
  initialHalfLifeMs,
  isMemoryTier,
  MEMORY_SETTINGS,
  type MemoryScope,
  type MemoryTier,
  memoryBudgetTokens,
  memoryTokensOf,
  reinforcedHalfLifeMs,
  retentionAt,
  retentionOfAge,
  type SessionId,
  type UserId,
} from '@podium/model'
import { CLIENT_REFUSAL, type RefusalCode, refusalKindCode } from '../../client-refusal'
import type {
  MemoryEvidenceRow,
  MemoryFactRow,
  MemoryScopeKey,
  MemorySectionRow,
  PersonMemoryRepository,
} from '../../store/person-memory'
import type { SessionRow } from '../../store/types'
import { cleanMemoryText, distinctiveWords, looksLikeCredential, normalizeMemoryText } from './text'

export class MemoryRefusal extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return refusalKindCode(this.kind)
  }
  constructor(
    readonly kind: 'invalid' | 'unauthorized' | 'target-not-found' | 'conflict',
    message: string,
    /** A profile write over the budget: the profile facts it would join. */
    readonly profile?: readonly MemoryFactRow[],
  ) {
    super(message)
  }
}

/** Who acts: an agent session (resolved to its person, and its bot when it is one), or the person. */
export type MemoryActor =
  | { readonly kind: 'session'; readonly sessionId: SessionId; readonly messageId?: string }
  | { readonly kind: 'person'; readonly userId: UserId }

/** A session resolved to the memory it works with. */
export interface MemoryWriter {
  readonly owner: UserId
  readonly sessionId: SessionId | null
  /** The lasting bot this session is (its own session id), or `null` in an ordinary session. */
  readonly botId: SessionId | null
  /** Shown as who learned a fact: the bot's or the session's name. */
  readonly name: string | null
  readonly messageId: string | null
}

export interface MemoryWriteInput {
  readonly text: string
  /** Default `log` (Grok's default). */
  readonly tier?: string
  /** Default `agent` in a bot, `user` in an ordinary session (G2, D3). */
  readonly scope?: string
  /** The person said it (G4); default inferred. */
  readonly said?: boolean
  /** The fact this one corrects, by id or by its exact text (G3). */
  readonly replaces?: string
  /** The person's chosen budget in tokens; the default when absent. */
  readonly budgetTokens?: number | null
}

export interface MemoryWriteResult {
  /** `saved`: a new fact. `reinforced`: a duplicate kept the fact it matched (§6.3). */
  readonly outcome: 'saved' | 'reinforced'
  readonly fact: MemoryFactRow
  /** The fact this write replaced (now history), when it replaced one. */
  readonly replaced: MemoryFactRow | null
  /** Current facts that read alike, so the agent can correct instead of adding (§8.1). */
  readonly closeMatches: readonly MemoryFactRow[]
}

export type RecallScope = 'agent' | 'user' | 'all'

export interface MemoryRecallInput {
  readonly query: string
  /** Default `all` (Grok's RecallMemory). */
  readonly scope?: string
  /** Default 20, at most 50. */
  readonly limit?: number
  /** Also faded facts and history, each labelled. */
  readonly all?: boolean
}

export interface MemoryRecallHit {
  readonly fact: MemoryFactRow
  /** With `all`: `history` for a replaced fact, `faded` for a faded one. */
  readonly label: 'history' | 'faded' | null
}

/** A fact of the memory section, with its retention now. */
export interface MemorySectionFact extends MemoryFactRow {
  readonly retention: number
}

/** The memory section's rows (§7.1); T3 renders them into the prompt text. */
export interface MemorySection {
  readonly owner: UserId
  readonly botId: SessionId | null
  /** The bot's own profile (`agent`), empty outside a bot. */
  readonly botProfile: readonly MemorySectionFact[]
  /** The person's shared profile (`user`). */
  readonly sharedProfile: readonly MemorySectionFact[]
  /** The recent slice of both scopes, highest retention first. */
  readonly recent: readonly MemorySectionFact[]
}

export interface PersonMemoryDeps {
  readonly facts: PersonMemoryRepository
  readonly sessions: { loadSession(id: SessionId): Promise<SessionRow | undefined> }
  readonly now?: () => number
  /**
   * The person's `memory` preference (§8.3, D4): `enabled` false when they turned
   * memory off, and then an agent's write is refused; `budgetTokens`, the budget a
   * profile write is held to. Absent = on, with the default budget (a test, a
   * hand-built server).
   */
  readonly settingsOf?: (
    owner: UserId,
  ) => Promise<{ readonly enabled: boolean; readonly budgetTokens: number | null }>
}

/** What a write by a session added, as its receipt names it (G5). */
export interface MemoryWriteUndo {
  /** The fact the write saved. */
  readonly factId: string
  /** For a correction, the fact it replaced. */
  readonly replacedFactId: string | null
}

export interface MemoryUndoResult {
  /** The saved fact, deleted; `null` when it was gone already. */
  readonly forgotten: MemoryFactRow | null
  /** For a correction, the replaced fact, current again. */
  readonly restored: MemoryFactRow | null
}

/** The Memory screen's export (§10): every fact, history included, with its evidence. */
export interface MemoryExport {
  readonly owner: UserId
  readonly exportedAt: string
  readonly facts: readonly (MemoryFactRow & { readonly evidence: readonly MemoryEvidenceRow[] })[]
}

const SHARED: MemoryScopeKey = { scope: 'user', botId: '' }
const ownScope = (botId: SessionId): MemoryScopeKey => ({ scope: 'agent', botId })

/** `m` and six characters a person can read back without confusing them (no 0/o, 1/l/i). */
const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'
export function newMemoryFactId(): string {
  const bytes = randomBytes(6)
  let id = 'm'
  for (const byte of bytes) id += ID_ALPHABET[byte % ID_ALPHABET.length]
  return id
}

const refuse = (
  kind: MemoryRefusal['kind'],
  message: string,
  profile?: readonly MemoryFactRow[],
): never => {
  throw new MemoryRefusal(kind, message, profile)
}

const isCurrent = (fact: MemoryFactRow): boolean => fact.replacedBy === null
const scopeKeyOf = (fact: MemoryFactRow): MemoryScopeKey => ({
  scope: fact.scope,
  botId: fact.botId,
})
const sameScope = (a: MemoryScopeKey, b: MemoryScopeKey): boolean =>
  a.scope === b.scope && a.botId === b.botId

export class PersonMemoryService {
  private readonly facts: PersonMemoryRepository
  private readonly sessions: PersonMemoryDeps['sessions']
  private readonly now: () => number
  private readonly settingsOf: PersonMemoryDeps['settingsOf']

  constructor(deps: PersonMemoryDeps) {
    this.facts = deps.facts
    this.sessions = deps.sessions
    this.now = deps.now ?? Date.now
    this.settingsOf = deps.settingsOf
  }

  /**
   * The memory a session works with: its owner's, and its own when it is a lasting
   * bot (a Concertmaster). Refused for a session that does not exist or has no owner.
   */
  async writerOf(actor: MemoryActor): Promise<MemoryWriter> {
    if (actor.kind === 'person') {
      return { owner: actor.userId, sessionId: null, botId: null, name: null, messageId: null }
    }
    const session = await this.sessions.loadSession(actor.sessionId)
    if (session === undefined || session.ownerUserId === undefined) {
      return refuse('unauthorized', 'This session works for no person, so it has no memory.')
    }
    const bot = session.concertmaster === true
    return {
      owner: session.ownerUserId,
      sessionId: session.id,
      botId: bot ? session.id : null,
      name: session.name ?? (session.title || null),
      messageId: actor.messageId ?? null,
    }
  }

  /** The scopes `writer` may read and write: the shared memory, and its own as a bot. */
  private visibleScopes(writer: MemoryWriter): MemoryScopeKey[] {
    return writer.botId === null ? [SHARED] : [ownScope(writer.botId), SHARED]
  }

  /** Whether `writer` may reach `fact`: its person's, and in a scope it may read. */
  private reaches(writer: MemoryWriter, fact: MemoryFactRow): boolean {
    if (fact.ownerUserId !== writer.owner) return false
    // The person reaches every fact of theirs, each bot's own included.
    if (writer.sessionId === null) return true
    return this.visibleScopes(writer).some((key) => sameScope(key, scopeKeyOf(fact)))
  }

  /** Text as a fact may hold it, or a refusal that says why not (§5.1, §8.5). */
  private factText(raw: string): string {
    const text = cleanMemoryText(raw)
    if (text === '' || normalizeMemoryText(text) === '') {
      return refuse('invalid', 'A fact needs words: write one self-contained sentence.')
    }
    if (text.length > MEMORY_SETTINGS.factMaxCharacters) {
      return refuse(
        'invalid',
        `A fact is one self-contained sentence of at most about ${MEMORY_SETTINGS.factMaxCharacters} characters; this one has ${text.length}. Shorten it or split it into separate facts.`,
      )
    }
    if (looksLikeCredential(text)) {
      return refuse(
        'invalid',
        'This looks like a credential. Secrets never go into memory: keep them in the credential vault (Settings → Keys), and remember only where they are.',
      )
    }
    return text
  }

  /**
   * SAVE A FACT (design §8.1–§8.5), as `actor`. Returns the fact (new or reinforced),
   * what it replaced, and close matches.
   */
  async write(actor: MemoryActor, input: MemoryWriteInput): Promise<MemoryWriteResult> {
    const writer = await this.writerOf(actor)
    const settings = await this.settingsOf?.(writer.owner)
    if (settings !== undefined && !settings.enabled) {
      return refuse(
        'unauthorized',
        'Your person turned memory off (Memory screen), so nothing was saved. Do not save facts about them, and do not mention memory.',
      )
    }
    const text = this.factText(input.text)
    const tier = input.tier ?? 'log'
    if (!isMemoryTier(tier)) {
      return refuse('invalid', `Unknown tier "${tier}": use profile, log or note.`)
    }
    const scope = input.scope ?? (writer.botId !== null ? 'agent' : 'user')
    if (scope !== 'agent' && scope !== 'user') {
      return refuse('invalid', `Unknown scope "${scope}": use agent or user.`)
    }
    if (scope === 'agent' && writer.botId === null) {
      return refuse(
        'invalid',
        'Only a lasting bot has a memory of its own; this session writes to the shared memory.',
      )
    }
    const key = scope === 'agent' ? ownScope(writer.botId!) : SHARED
    const said = input.said === true
    const nowMs = this.now()
    if (writer.sessionId !== null) {
      const written = await this.facts.writesOfSessionSince(writer.sessionId, nowMs - 86_400_000)
      if (written >= MEMORY_SETTINGS.writesPerSessionPerDay) {
        return refuse(
          'invalid',
          `This session has saved ${written} facts in the last day, the most it may (about ${MEMORY_SETTINGS.writesPerSessionPerDay}). Save only what matters about the person.`,
        )
      }
    }
    const normalized = normalizeMemoryText(text)
    const at = new Date(nowMs).toISOString()
    const evidence = (factId: string, kind: 'write' | 'reinforce' | 'replace') => ({
      id: randomUUID(),
      factId,
      kind,
      at,
      atMs: nowMs,
      sessionId: writer.sessionId,
      messageId: writer.messageId,
      saidByPerson: said,
    })

    const result = await this.facts.write(async () => {
      const replaced =
        input.replaces === undefined ? null : await this.replacedOf(writer, input.replaces, said)
      const alike = await this.facts.factsWithNormalized(writer.owner, normalized)
      const duplicate = alike.find((fact) => isCurrent(fact) && sameScope(scopeKeyOf(fact), key))
      if (replaced !== null && duplicate?.id === replaced.id) {
        return refuse('invalid', `${replaced.id} already says this; nothing to correct.`)
      }

      let fact: MemoryFactRow
      let outcome: MemoryWriteResult['outcome']
      if (duplicate !== undefined) {
        // §6.3: the half-life grows by how far the fact had faded; the clock restarts.
        const retention = retentionAt(nowMs, duplicate.reinforcedAtMs, duplicate.halfLifeMs)
        const halfLifeMs =
          duplicate.halfLifeMs === null
            ? null
            : reinforcedHalfLifeMs(duplicate.halfLifeMs, retention)
        fact =
          (await this.facts.reinforceFact(duplicate.id, {
            halfLifeMs,
            reinforcedAtMs: nowMs,
            fadesAtMs: fadesAtOf(nowMs, halfLifeMs),
            saidByPerson: duplicate.saidByPerson || said,
          })) ?? duplicate
        outcome = 'reinforced'
        await this.facts.addEvidence(evidence(fact.id, 'reinforce'))
      } else {
        if (tier === 'profile') {
          await this.holdProfileBudget(
            writer,
            text,
            replaced,
            input.budgetTokens ?? settings?.budgetTokens,
          )
        }
        const halfLifeMs = initialHalfLifeMs(tier)
        fact = await this.facts.insertFact({
          id: newMemoryFactId(),
          ownerUserId: writer.owner,
          scope: key.scope,
          botId: key.botId,
          tier,
          text,
          normalized,
          saidByPerson: said,
          learnedBySessionId: writer.sessionId,
          learnedByName: writer.name,
          createdAt: at,
          halfLifeMs,
          reinforcedAtMs: nowMs,
          fadesAtMs: fadesAtOf(nowMs, halfLifeMs),
          pinned: false,
        })
        outcome = 'saved'
        await this.facts.addEvidence(evidence(fact.id, replaced === null ? 'write' : 'replace'))
      }
      let history: MemoryFactRow | null = null
      if (replaced !== null) {
        history = (await this.facts.replaceFact(replaced.id, fact.id, at)) ?? null
        if (history === null) {
          return refuse('conflict', `${replaced.id} was corrected already; recall it again.`)
        }
      }
      return { outcome, fact, replaced: history }
    })

    const closeMatches =
      result.outcome === 'saved'
        ? await this.closeMatches(writer, result.fact, result.replaced?.id ?? null, nowMs)
        : []
    return { ...result, closeMatches }
  }

  /** The fact a correction names, by id or exact text, if `writer` may replace it (§8.2). */
  private async replacedOf(
    writer: MemoryWriter,
    target: string,
    said: boolean,
  ): Promise<MemoryFactRow> {
    const old = await this.find(writer, target, { currentOnly: true })
    if (old === undefined) {
      return refuse(
        'target-not-found',
        `No current fact matches "${target}". Find it with podium memory recall, then name its id.`,
      )
    }
    if (old.saidByPerson && !said) {
      return refuse(
        'invalid',
        `${old.id} is what the person said ("${old.text}"); an inferred fact may not replace it. Save your observation without --replaces, and the person settles the pair.`,
      )
    }
    return old
  }

  /**
   * A fact `writer` may reach, by its id or its exact text: the current one first.
   * Exact text is compared as stored, and failing that as normalized.
   */
  private async find(
    writer: MemoryWriter,
    target: string,
    opts: { currentOnly: boolean },
  ): Promise<MemoryFactRow | undefined> {
    const wanted = target.trim()
    if (/^m[a-z0-9]{2,}$/.test(wanted)) {
      const byId = await this.facts.fact(wanted)
      if (byId !== undefined && this.reaches(writer, byId)) {
        return opts.currentOnly && !isCurrent(byId) ? undefined : byId
      }
    }
    const normalized = normalizeMemoryText(wanted)
    if (normalized === '') return undefined
    const candidates = (await this.facts.factsWithNormalized(writer.owner, normalized)).filter(
      (fact) => this.reaches(writer, fact) && (!opts.currentOnly || isCurrent(fact)),
    )
    const ranked = [
      ...candidates.filter((fact) => fact.text === cleanMemoryText(wanted)),
      ...candidates,
    ].sort((a, b) => Number(isCurrent(b)) - Number(isCurrent(a)))
    // A writer outside a bot sees one scope; a bot sees its own and the shared one,
    // its own first, as a bot writes there by default.
    if (writer.botId !== null) {
      const own = ranked.find((fact) => fact.scope === 'agent')
      if (own !== undefined) return own
    }
    return ranked[0]
  }

  /**
   * Refuse a profile write that would pass the budget (§6.2), with the profile facts
   * it would join, so the agent can forget one or write to the log instead.
   */
  private async holdProfileBudget(
    writer: MemoryWriter,
    text: string,
    replaced: MemoryFactRow | null,
    chosen: number | null | undefined,
  ): Promise<void> {
    const budget = memoryBudgetTokens(chosen)
    const scopes = this.visibleScopes(writer)
    const profile = (
      await Promise.all(
        scopes.map((key) => this.facts.profile(writer.owner, key, MEMORY_SETTINGS.sectionRows)),
      )
    )
      .flat()
      .filter((fact) => fact.id !== replaced?.id)
    const used = profile.reduce((sum, fact) => sum + memoryTokensOf(fact.text), 0)
    if (used + memoryTokensOf(text) > budget) {
      return refuse(
        'invalid',
        `The profile would pass its budget of ${budget} tokens (it holds ${used}). Forget a profile fact, or save this one to the log. The profile now:\n${profile.map((fact) => `- ${fact.id} ${fact.text}`).join('\n')}`,
        profile,
      )
    }
  }

  /** Current facts that read like `fact`, at most three (§8.1). */
  private async closeMatches(
    writer: MemoryWriter,
    fact: MemoryFactRow,
    replacedId: string | null,
    nowMs: number,
  ): Promise<MemoryFactRow[]> {
    const words = distinctiveWords(fact.text)
    if (words.length === 0) return []
    const hits = await this.facts.recall({
      owner: writer.owner,
      scopes: this.recallScopes(writer, 'all') as
        | [MemoryScopeKey]
        | [MemoryScopeKey, MemoryScopeKey],
      query: words.join(' '),
      match: 'fts',
      all: false,
      nowMs,
      limit: 5,
    })
    return hits.filter((hit) => hit.id !== fact.id && hit.id !== replacedId).slice(0, 3)
  }

  private recallScopes(writer: MemoryWriter, scope: RecallScope): MemoryScopeKey[] {
    if (scope === 'user') return [SHARED]
    if (scope === 'agent') return writer.botId === null ? [] : [ownScope(writer.botId)]
    return this.visibleScopes(writer)
  }

  /**
   * RECALL (design §7.2, Grok's RecallMemory §4.10): the full-text match ranked first,
   * then the case-insensitive substring match fills up to `limit`. Outside a bot,
   * `agent` is empty. Reinforces nothing.
   */
  async recall(actor: MemoryActor, input: MemoryRecallInput): Promise<MemoryRecallHit[]> {
    const writer = await this.writerOf(actor)
    const scope = input.scope ?? 'all'
    if (scope !== 'agent' && scope !== 'user' && scope !== 'all') {
      return refuse('invalid', `Unknown scope "${scope}": use agent, user or all.`)
    }
    const { default: fallback, max } = MEMORY_SETTINGS.recallLimit
    const limit = Math.min(max, Math.max(1, Math.trunc(input.limit ?? fallback)))
    const query = input.query.trim()
    if (query === '') return refuse('invalid', 'Recall needs words to look for.')
    const scopes = this.recallScopes(writer, scope)
    if (scopes.length === 0) return []
    const nowMs = this.now()
    const all = input.all === true
    const ask = { owner: writer.owner, scopes, query, all, nowMs, limit } as const
    const ranked = await this.facts.recall({
      ...ask,
      scopes: scopes as [MemoryScopeKey] | [MemoryScopeKey, MemoryScopeKey],
      match: 'fts',
    })
    const hits = [...ranked]
    if (hits.length < limit) {
      const seen = new Set(hits.map((fact) => fact.id))
      const contained = await this.facts.recall({
        ...ask,
        scopes: scopes as [MemoryScopeKey] | [MemoryScopeKey, MemoryScopeKey],
        match: 'substring',
      })
      for (const fact of contained) {
        if (hits.length >= limit) break
        if (!seen.has(fact.id)) hits.push(fact)
      }
    }
    return hits.map((fact) => ({
      fact,
      label: !all
        ? null
        : fact.replacedBy !== null
          ? 'history'
          : fact.fadesAtMs !== null && fact.fadesAtMs <= nowMs
            ? 'faded'
            : null,
    }))
  }

  /**
   * THE MEMORY SECTION'S ROWS (design §7.1, §9.1): the bot's own profile, the shared
   * profile and the recent slice of both, by retention. One prepared indexed read per
   * scope, at most 200 rows each; rendering and the budget are the renderer's.
   */
  async section(actor: MemoryActor): Promise<MemorySection> {
    const writer = await this.writerOf(actor)
    const nowMs = this.now()
    const read = async (key: MemoryScopeKey): Promise<MemorySectionRow[]> =>
      await this.facts.section(writer.owner, key, nowMs, MEMORY_SETTINGS.sectionRows)
    const [own, shared] = await Promise.all([
      writer.botId === null ? Promise.resolve([]) : read(ownScope(writer.botId)),
      read(SHARED),
    ])
    const withRetention = (row: MemorySectionRow): MemorySectionFact => {
      const { ageHalfLives, ...fact } = row
      return { ...fact, retention: retentionOfAge(ageHalfLives) }
    }
    const isProfile = (row: MemorySectionRow) => row.tier === 'profile'
    const recent = [...own, ...shared]
      .filter((row) => !isProfile(row))
      .map(withRetention)
      .sort((a, b) => b.retention - a.retention || (a.createdAt < b.createdAt ? 1 : -1))
    return {
      owner: writer.owner,
      botId: writer.botId,
      botProfile: own.filter(isProfile).map(withRetention),
      sharedProfile: shared.filter(isProfile).map(withRetention),
      recent,
    }
  }

  /**
   * FORGET (Grok's forget, design §8.2): by exact text or id, the fact, its evidence
   * and its search entry go in one transaction, and its record leaves the person's
   * devices. A session forgets in the scopes it may reach; the person, any of theirs.
   */
  async forget(actor: MemoryActor, target: string): Promise<MemoryFactRow> {
    const writer = await this.writerOf(actor)
    return await this.facts.write(async () => {
      const fact = await this.find(writer, target, { currentOnly: false })
      if (fact === undefined) {
        return refuse(
          'target-not-found',
          `No fact matches "${target}". Find it with podium memory recall, then name its id or exact text.`,
        )
      }
      await this.facts.deleteFact(fact.id)
      return fact
    })
  }

  /** The person's own fact, or a refusal: the Memory screen's edits act on theirs alone. */
  private async ownFact(userId: UserId, id: string): Promise<MemoryFactRow> {
    const fact = await this.facts.fact(id)
    if (fact === undefined || fact.ownerUserId !== userId) {
      return refuse('target-not-found', `No fact ${id} in your memory.`)
    }
    return fact
  }

  /** THE PERSON EDITS A FACT'S WORDS (§10): their own words from now on. */
  async editText(userId: UserId, id: string, rawText: string): Promise<MemoryFactRow> {
    const text = this.factText(rawText)
    const nowMs = this.now()
    return await this.facts.write(async () => {
      const fact = await this.ownFact(userId, id)
      const edited = await this.facts.rewriteFact(fact.id, text, normalizeMemoryText(text))
      if (edited === undefined) return refuse('target-not-found', `No fact ${id} in your memory.`)
      await this.facts.addEvidence({
        id: randomUUID(),
        factId: fact.id,
        kind: 'edit',
        at: new Date(nowMs).toISOString(),
        atMs: nowMs,
        sessionId: null,
        messageId: null,
        saidByPerson: true,
      })
      return edited
    })
  }

  /**
   * THE PERSON PINS A FACT (§6.2, G6): it moves to the profile and stops fading. An
   * unpin moves it back to the log, fading from now. A pin that would pass the
   * budget is refused with the profile, as a profile write is.
   */
  async pin(
    userId: UserId,
    id: string,
    pinned: boolean,
    budgetTokens?: number | null,
  ): Promise<MemoryFactRow> {
    const nowMs = this.now()
    const chosen = budgetTokens ?? (await this.settingsOf?.(userId))?.budgetTokens
    return await this.facts.write(async () => {
      const fact = await this.ownFact(userId, id)
      if (!isCurrent(fact)) {
        return refuse('invalid', `${id} was replaced; pin the fact that replaced it.`)
      }
      if (pinned && fact.tier !== 'profile') {
        const budget = memoryBudgetTokens(chosen)
        const profile = await this.facts.profile(
          userId,
          scopeKeyOf(fact),
          MEMORY_SETTINGS.sectionRows,
        )
        const shared =
          fact.scope === 'user'
            ? []
            : await this.facts.profile(userId, SHARED, MEMORY_SETTINGS.sectionRows)
        const all = [...profile, ...shared]
        const used = all.reduce((sum, row) => sum + memoryTokensOf(row.text), 0)
        if (used + memoryTokensOf(fact.text) > budget) {
          return refuse(
            'invalid',
            `Pinning ${id} would pass the profile's budget of ${budget} tokens (it holds ${used}). Unpin or forget a profile fact first.`,
            all,
          )
        }
      }
      const tier: MemoryTier = pinned
        ? 'profile'
        : fact.tier === 'profile'
          ? 'log'
          : (fact.tier as MemoryTier)
      const halfLifeMs = initialHalfLifeMs(tier)
      const changed = await this.facts.setTier(fact.id, {
        tier,
        pinned,
        halfLifeMs,
        reinforcedAtMs: nowMs,
        fadesAtMs: fadesAtOf(nowMs, halfLifeMs),
      })
      if (changed === undefined) return refuse('target-not-found', `No fact ${id} in your memory.`)
      await this.facts.addEvidence({
        id: randomUUID(),
        factId: fact.id,
        kind: pinned ? 'pin' : 'unpin',
        at: new Date(nowMs).toISOString(),
        atMs: nowMs,
        sessionId: null,
        messageId: null,
        saidByPerson: true,
      })
      return changed
    })
  }

  /**
   * THE PERSON UNDOES A SAVE (G5, the Undo on a Concertmaster chat's receipt): the
   * saved fact is forgotten and, for a correction, the fact it replaced is current
   * again. One transaction. A fact corrected since is refused, so Undo never leaves
   * two current facts; the Memory screen settles that one. Undoing twice is a no-op.
   */
  async undoWrite(userId: UserId, undo: MemoryWriteUndo): Promise<MemoryUndoResult> {
    return await this.facts.write(async () => {
      const own = await this.facts.fact(undo.factId)
      // Another person's fact answers as a missing one: no existence oracle.
      if (own !== undefined && own.ownerUserId !== userId) {
        return refuse('target-not-found', `No fact ${undo.factId} in your memory.`)
      }
      if (own !== undefined && !isCurrent(own)) {
        return refuse(
          'conflict',
          `"${own.text}" was corrected since; change it from the Memory screen instead.`,
        )
      }
      let restored: MemoryFactRow | null = null
      if (undo.replacedFactId !== null) {
        const old = await this.facts.fact(undo.replacedFactId)
        if (old !== undefined && old.ownerUserId === userId && old.replacedBy === undo.factId) {
          restored = (await this.facts.restoreFact(old.id, undo.factId)) ?? null
        }
      }
      if (own === undefined) return { forgotten: null, restored }
      await this.facts.deleteFact(own.id)
      return { forgotten: own, restored }
    })
  }

  /**
   * THE PERSON CORRECTS A FACT (§10, G3): their words replace it in the same scope and
   * tier, and the old fact is kept as history, never shown to agents. A `--replaces`
   * write by the person, so the new fact is marked as said by them (G4). A profile
   * correction is held to the budget as a profile write is, the old fact left out.
   */
  async correct(
    userId: UserId,
    id: string,
    rawText: string,
    budgetTokens?: number | null,
  ): Promise<MemoryWriteResult> {
    const text = this.factText(rawText)
    const normalized = normalizeMemoryText(text)
    const nowMs = this.now()
    const at = new Date(nowMs).toISOString()
    const chosen = budgetTokens ?? (await this.settingsOf?.(userId))?.budgetTokens
    const result = await this.facts.write(async () => {
      const old = await this.ownFact(userId, id)
      if (!isCurrent(old)) {
        return refuse('invalid', `${id} was replaced already; correct the fact that replaced it.`)
      }
      const key = scopeKeyOf(old)
      const alike = await this.facts.factsWithNormalized(userId, normalized)
      const same = alike.find((fact) => isCurrent(fact) && sameScope(scopeKeyOf(fact), key))
      if (same !== undefined) {
        return refuse('invalid', `${same.id} already says this; nothing to correct.`)
      }
      const tier = isMemoryTier(old.tier) ? old.tier : 'log'
      if (tier === 'profile') {
        await this.holdProfileBudgetOf(userId, key, text, old.id, chosen)
      }
      const halfLifeMs = initialHalfLifeMs(tier)
      const fact = await this.facts.insertFact({
        id: newMemoryFactId(),
        ownerUserId: userId,
        scope: key.scope,
        botId: key.botId,
        tier,
        text,
        normalized,
        saidByPerson: true,
        learnedBySessionId: null,
        learnedByName: null,
        createdAt: at,
        halfLifeMs,
        reinforcedAtMs: nowMs,
        fadesAtMs: fadesAtOf(nowMs, halfLifeMs),
        pinned: old.pinned,
      })
      await this.facts.addEvidence({
        id: randomUUID(),
        factId: fact.id,
        kind: 'replace',
        at,
        atMs: nowMs,
        sessionId: null,
        messageId: null,
        saidByPerson: true,
      })
      const replaced = await this.facts.replaceFact(old.id, fact.id, at)
      if (replaced === undefined) {
        return refuse('conflict', `${old.id} was corrected already; look again.`)
      }
      return { outcome: 'saved' as const, fact, replaced }
    })
    return { ...result, closeMatches: [] }
  }

  /** The budget check of a profile write in `key`'s profile (and the shared one, for a bot's). */
  private async holdProfileBudgetOf(
    owner: UserId,
    key: MemoryScopeKey,
    text: string,
    leaving: string,
    chosen: number | null | undefined,
  ): Promise<void> {
    const budget = memoryBudgetTokens(chosen)
    const scopes = key.scope === 'user' ? [key] : [key, SHARED]
    const profile = (
      await Promise.all(
        scopes.map((scope) => this.facts.profile(owner, scope, MEMORY_SETTINGS.sectionRows)),
      )
    )
      .flat()
      .filter((fact) => fact.id !== leaving)
    const used = profile.reduce((sum, fact) => sum + memoryTokensOf(fact.text), 0)
    if (used + memoryTokensOf(text) > budget) {
      return refuse(
        'invalid',
        `The profile would pass its budget of ${budget} tokens (it holds ${used}). Unpin or forget a profile fact first.`,
        profile,
      )
    }
  }

  /**
   * THE MEMORY SCREEN'S SEARCH (§10): the person's facts in one scope (the shared
   * memory, or one bot's own) that match `query`, faded ones and history included, as
   * recall ranks them. At most the recall maximum. Reinforces nothing.
   */
  async search(
    userId: UserId,
    input: { readonly query: string; readonly scope?: string; readonly botId?: string },
  ): Promise<MemoryFactRow[]> {
    const query = input.query.trim()
    if (query === '') return []
    const scope = input.scope ?? 'user'
    if (scope !== 'user' && scope !== 'agent') {
      return refuse('invalid', `Unknown scope "${scope}": use user or agent.`)
    }
    if (scope === 'agent' && (input.botId === undefined || input.botId === '')) {
      return refuse('invalid', "A bot's own memory needs the bot.")
    }
    const key: MemoryScopeKey = scope === 'user' ? SHARED : { scope, botId: input.botId! }
    const limit = MEMORY_SETTINGS.recallLimit.max
    const ask = { owner: userId, scopes: [key] as [MemoryScopeKey], query, all: true }
    const nowMs = this.now()
    const hits = await this.facts.recall({ ...ask, match: 'fts', nowMs, limit })
    if (hits.length < limit) {
      const seen = new Set(hits.map((fact) => fact.id))
      for (const fact of await this.facts.recall({ ...ask, match: 'substring', nowMs, limit })) {
        if (hits.length >= limit) break
        if (!seen.has(fact.id)) hits.push(fact)
      }
    }
    return hits
  }

  /**
   * THE EXPORT (§10): every fact of the person, history included, each with its
   * evidence (every write, reinforcement, correction, edit and pin), oldest first.
   */
  async exportOf(userId: UserId): Promise<MemoryExport> {
    const [facts, evidence] = await Promise.all([
      this.facts.factsOf(userId),
      this.facts.evidenceOf(userId),
    ])
    const byFact = new Map<string, MemoryEvidenceRow[]>()
    for (const row of evidence) {
      const list = byFact.get(row.factId)
      if (list === undefined) byFact.set(row.factId, [row])
      else list.push(row)
    }
    const ordered = [...facts].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    )
    return {
      owner: userId,
      exportedAt: new Date(this.now()).toISOString(),
      facts: ordered.map((fact) => ({
        ...fact,
        evidence: (byFact.get(fact.id) ?? []).sort(
          (a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id),
        ),
      })),
    }
  }

  /** A removed member's memory goes with them (§11): every fact and its evidence. */
  async removeOwner(userId: UserId): Promise<number> {
    return await this.facts.deleteOwner(userId)
  }
}

export type { MemoryScope }
