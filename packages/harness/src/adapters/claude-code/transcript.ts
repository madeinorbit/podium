import { isMailNudge } from '@podium/commands/mail-stop-nudge'
import type { TranscriptItem, TranscriptThinking } from '@podium/model'
import { machinePathBasename } from '@podium/model'
import { fileTranscript, supported, type TranscriptSourceInput } from '../../manifest.js'
import type { HarnessRuntimeObservation } from '../../transcript-types.js'
// The cursor codec is shared pure identity infrastructure (spec rule 8):
// grammars mark provisional ids with its prefix, the reader's stampCursors
// replaces them with cursors. The leaf is mechanism-free — importing it is not
// importing the Store. No reader behaviour is imported.
import { SYNTHESIZED_ITEM_ID_PREFIX } from '../../transcript-types.js'
import { commandExecution, executionOutput, executionText } from '../shared/execution.js'
import { ImageTags, isImageBlock } from '../shared/images.js'
import { safeToolCommandJson } from '../shared/tool-command.js'
import { safeToolEditJsonFromInput } from '../shared/tool-edit.js'
import { claudeToolEffects } from '../shared/tool-effects.js'
import { isClaudeNarrationBlock } from './narration.js'
import { locateClaudeSessionFile } from './state-locate.js'

/**
 * Normalize one Claude Code transcript JSONL record into render-oriented
 * TranscriptItems. One record can yield several items: an assistant turn with
 * text + two tool calls becomes one 'assistant' item and two 'tool' items.
 *
 * Skipped on purpose: sidechain records (subagent internals), summary/progress
 * bookkeeping, isMeta records (injected, non-user-authored content), and
 * tool-result-only user records become 'tool' result items rather than user
 * messages. The user records Claude writes for itself — the compaction
 * summary, slash-command records — become 'system' notes (`claudeUserNote`).
 */
/**
 * The agent's `/color` accent if this record is an `agent-color` line, else
 * undefined. Claude appends `{"type":"agent-color","agentColor":"green",…}` on
 * every metadata flush (last one wins), so the tail's last non-undefined result
 * is the current colour. Returns the raw named colour (incl. 'default').
 */
export function claudeRecordColor(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined
  const r = record as Record<string, unknown>
  if (r.type !== 'agent-color') return undefined
  return typeof r.agentColor === 'string' ? r.agentColor : undefined
}

/**
 * The model that actually produced this record, if it is an assistant turn —
 * `message.model` (e.g. "claude-fable-5"). This is the OBSERVED model: it
 * resolves a spawn-time `auto` selection to the concrete id, and follows
 * mid-session `/model` switches. Claude stamps API-error placeholder records
 * with the sentinel `<synthetic>`; those aren't a real model, so they're
 * filtered here rather than at every consumer.
 */
export function claudeRecordModel(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined
  const r = record as Record<string, unknown>
  if (r.type !== 'assistant') return undefined
  const message = r.message
  if (typeof message !== 'object' || message === null) return undefined
  const model = (message as Record<string, unknown>).model
  if (typeof model !== 'string' || model === '' || model.startsWith('<')) return undefined
  return model
}

/**
 * The reasoning-effort tier this assistant record ran at — Claude stamps it
 * top-level on assistant lines (`"effort":"medium"`). The OBSERVED counterpart
 * to the spawn-time effort request: it also covers sessions Podium never
 * spawned (CLI attach) and follows mid-session changes.
 */
export function claudeRecordEffort(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined
  const r = record as Record<string, unknown>
  if (r.type !== 'assistant') return undefined
  return typeof r.effort === 'string' && r.effort !== '' ? r.effort : undefined
}

const IMAGE_SOURCE_MARKER_RE = /\[Image(?: #\d+)?: source: ([^\]\n]+)\]/g

/**
 * A pasted/uploaded image's file path arrives as a SEPARATE isMeta user record
 * — `[Image: source: /abs/path.png]` — following the user turn that carries
 * the image block. isMeta records are otherwise dropped (injected content),
 * but a marker-ONLY record is surfaced as a text-less user item carrying the
 * paths: the chat folds it into the preceding user block as an inline
 * thumbnail, and the server's file-relay policy allow-lists exactly the paths
 * a transcript references. Any other isMeta content stays dropped.
 *
 * NOT A PROMPT ENTRY (POD-5923). Measured on 2.1.283, 2.1.286 and 2.1.295, it
 * is the companion of the prompt record just before it (same `promptId`): the
 * images of that prompt, written apart. Counted as an entry it was a second,
 * unexplained prompt after every image send.
 */
function metaImageSourceItems(
  uuid: string | undefined,
  ts: string | undefined,
  r: Record<string, unknown>,
): TranscriptItem[] {
  if (r.type !== 'user') return []
  const message = (r.message ?? {}) as Record<string, unknown>
  const content = message.content
  let text: string
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      const b = block as Record<string, unknown> | null
      if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
      else return [] // any non-text block → not a pure marker record
    }
    text = parts.join('\n')
  } else return []
  if (!/^\s*(?:\[Image(?: #\d+)?: source: [^\]\n]+\]\s*)+$/.test(text)) return []
  const paths = [...text.matchAll(IMAGE_SOURCE_MARKER_RE)].map((m) => (m[1] ?? '').trim())
  if (paths.length === 0) return []
  return [
    {
      id: uuid ?? '',
      role: 'user',
      ts,
      text: '',
      promptEntry: false,
      toolPaths: paths,
      tags: paths.map((p) => ({
        kind: 'image' as const,
        ...(machinePathBasename(p) ? { label: machinePathBasename(p) as string } : {}),
      })),
    },
  ]
}

export function claudeRecordToItems(record: unknown, previousRecord?: unknown): TranscriptItem[] {
  const promptId =
    typeof record === 'object' &&
    record !== null &&
    'promptId' in record &&
    typeof record.promptId === 'string' &&
    record.promptId
      ? record.promptId
      : undefined
  const items = mapClaudeRecord(record, previousRecord).map(
    (item): TranscriptItem =>
      promptId && item.role === 'user' && item.promptEntry !== false && !item.event
        ? { ...item, harnessRef: [{ kind: 'claude-prompt', id: promptId }] }
        : item,
  )
  if (items.every((item) => item.id !== '')) return items
  // Pure fallback for direct mapper consumers. File readers replace these with
  // cursor identity, which also distinguishes identical records at two offsets.
  const bytes = JSON.stringify(record)
  let hash = 2166136261
  for (let i = 0; i < bytes.length; i++) {
    hash = Math.imul(hash ^ bytes.charCodeAt(i), 16777619)
  }
  return items.map((item, sub) =>
    item.id === ''
      ? { ...item, id: `${SYNTHESIZED_ITEM_ID_PREFIX}${(hash >>> 0).toString(16)}:${sub}` }
      : item,
  )
}

function mapClaudeRecord(record: unknown, previousRecord?: unknown): TranscriptItem[] {
  if (typeof record !== 'object' || record === null) return []
  const r = record as Record<string, unknown>
  if (r.isSidechain === true) return []
  // Claude Code tags synthetic/injected turns with isMeta:true — skill-body
  // expansions ("Base directory for this skill: …"), slash-command expansions,
  // the auto "Continue from where you left off." prompt, SessionStart context.
  // Its own UI hides them; rendering them as user messages dumps what looks like
  // the system prompt into the chat view.
  if (r.isMeta === true)
    return metaImageSourceItems(
      typeof r.uuid === 'string' ? r.uuid : undefined,
      typeof r.timestamp === 'string' ? r.timestamp : undefined,
      r,
    )
  const uuid = typeof r.uuid === 'string' ? r.uuid : undefined
  const ts = typeof r.timestamp === 'string' ? r.timestamp : undefined
  const message = (r.message ?? {}) as Record<string, unknown>
  // How the user turn originated. Real prompts are 'typed' (also paste/voice); the
  // harness injects task-notifications, system-reminders and slash-command output
  // as type:'user' turns tagged promptSource:'system' — not user-authored. Absent
  // on older transcripts (then undefined → treated as a real turn, no regression).
  const promptSource = typeof r.promptSource === 'string' ? r.promptSource : undefined

  if (r.type === 'user') {
    const note = claudeUserNote(r, message)
    if (note !== undefined)
      return note
        ? [
            {
              id: uuid ?? '',
              role: 'system',
              ts,
              text: note,
              ...(r.isCompactSummary === true ? { systemKind: 'compaction' as const } : {}),
            },
          ]
        : []
    const items = userItems(uuid, ts, message, promptSource)
    const results = items.filter((item) => item.toolResult !== undefined)
    // One sibling envelope cannot be attributed to several parallel results.
    // Keep ambiguous envelopes visible as an orphan rather than guessing a call.
    const effects = claudeToolEffects(r.toolUseResult)
    if (effects.length) {
      if (results.length === 1 && results[0]) results[0].toolEffects = effects
      else
        items.push({
          id: uuid ? `${uuid}-effects` : '',
          role: 'tool',
          ts,
          text: '',
          toolName: 'Tool effects',
          toolResult: 'Recorded effects; call attribution unavailable',
          toolEffects: effects,
        })
    }
    return items
  }
  if (r.type === 'assistant') return assistantItems(uuid, ts, message)
  if (r.type === 'system') {
    const subtype = typeof r.subtype === 'string' ? r.subtype : undefined
    // turn_duration carries the turn's churn time (durationMs) and no content —
    // surface it as a 'duration' item ("Churned for Xm Ys") instead of dropping it.
    if (subtype === 'turn_duration' && typeof r.durationMs === 'number') {
      return [
        {
          id: uuid ?? '',
          role: 'system',
          ts,
          text: '',
          systemKind: 'duration',
          durationMs: r.durationMs,
        },
      ]
    }
    // A clean stop-hook run tells the user nothing. hookErrors holds both hook
    // failures and a blocking hook's reason, with nothing to tell them apart;
    // Podium's own mail nudges are for the agent, the human sees the mail itself.
    if (subtype === 'stop_hook_summary') {
      const errors = Array.isArray(r.hookErrors)
        ? r.hookErrors.filter(
            (e): e is string => typeof e === 'string' && e.trim() !== '' && !isMailNudge(e),
          )
        : []
      const lines = errors.map((e) => `Stop hook reported: ${e}`)
      if (r.preventedContinuation === true) {
        const reason = typeof r.stopReason === 'string' ? r.stopReason.trim() : ''
        lines.push(`A stop hook halted the agent${reason ? `: ${reason}` : ''}`)
      }
      return lines.length ? [{ id: uuid ?? '', role: 'system', ts, text: lines.join('\n') }] : []
    }
    // A compaction writes three records: this boundary, the summary (a `user`
    // record) and, when it ran while idle, an informational notice. The boundary
    // and notice carry no prose of their own; the chat folds them into the
    // summary's note, so they arrive as text-less compaction items.
    if (subtype === 'compact_boundary') {
      const meta = (r.compactMetadata ?? {}) as Record<string, unknown>
      return [
        {
          id: uuid ?? '',
          role: 'system',
          ts,
          text: '',
          systemKind: 'compaction',
          compaction: {
            trigger: typeof meta.trigger === 'string' ? meta.trigger : 'auto',
            ...(typeof meta.preTokens === 'number' ? { preTokens: meta.preTokens } : {}),
            ...(typeof meta.postTokens === 'number' ? { postTokens: meta.postTokens } : {}),
          },
        },
      ]
    }
    const text = typeof r.content === 'string' ? r.content : ''
    if (!text.trim()) return []
    if (subtype === 'informational' && text.startsWith(IDLE_COMPACTION_NOTICE)) {
      return [
        {
          id: uuid ?? '',
          role: 'system',
          ts,
          text: '',
          systemKind: 'compaction',
          compaction: { idle: true, notice: text },
        },
      ]
    }
    // away_summary is Claude Code's while-you-were-gone recap — tag it so the chat
    // renders a distinct "Recap" block rather than a generic "System" line.
    if (subtype === 'away_summary') {
      return [{ id: uuid ?? '', role: 'system', ts, text, systemKind: 'recap' }]
    }
    return [{ id: uuid ?? '', role: 'system', ts, text }]
  }
  if (r.type === 'attachment') {
    const att = (r as { attachment?: Record<string, unknown> }).attachment
    // A prompt the human sent MID-TURN is here and nowhere else (POD-1468).
    if (att?.type === 'queued_command') return queuedCommandItems(uuid, ts, att)
    if (att?.type === 'edited_text_file' && typeof att.filename === 'string') {
      // Claude Code's notice that a file it had read changed on disk. Straight
      // after a tool call it is nearly always the agent's own work echoing back
      // (a formatter hook, a shell edit) and tells the reader nothing; anywhere
      // else someone else touched the file, which is worth a quiet line.
      if (followsToolCall(previousRecord)) return []
      return [
        {
          id: uuid ?? '',
          role: 'system',
          ts,
          text: `File changed: ${att.filename}`,
          toolPaths: [att.filename],
          systemKind: 'file-changed',
        },
      ]
    }
    if (att?.type === 'file' && typeof att.filename === 'string') {
      const filename = att.filename
      return [
        {
          id: uuid ?? '',
          role: 'user',
          ts,
          text: '',
          toolPaths: [filename],
          tags: [{ kind: 'file', label: machinePathBasename(filename) ?? filename }],
        },
      ]
    }
    return []
  }
  return []
}

/** Whether a record closes a tool call: its result, or a PostToolUse hook
 *  reporting on it. Measured on 2.1.x transcripts (POD-2179): about 60% of
 *  `edited_text_file` notices sit directly behind one of these; the rest open
 *  a turn or follow another notice, after something outside the turn. */
function followsToolCall(record: unknown): boolean {
  if (typeof record !== 'object' || record === null) return false
  const r = record as Record<string, unknown>
  if (r.type === 'attachment') {
    const att = r.attachment as Record<string, unknown> | undefined
    return att?.hookEvent === 'PostToolUse'
  }
  if (r.type !== 'user') return false
  const content = (r.message as { content?: unknown } | undefined)?.content
  return (
    Array.isArray(content) &&
    content.some((b) => (b as { type?: unknown } | null)?.type === 'tool_result')
  )
}

/**
 * `user` RECORDS CLAUDE WRITES FOR ITSELF (POD-4877). Measured on 2.1.284
 * (POD-4862): a compaction writes its summary as a `user` record marked
 * `isCompactSummary`, and a slash command writes `<command-name>` and
 * `<local-command-stdout>` records — none carries a `promptSource`. Read as
 * user items they showed in the chat as the person's words and counted as
 * prompt entries for the send proof. They are notes: the summary as written,
 * a command as the person typed it (`/cmdx arg`), a command's output without
 * its terminal colour codes.
 *
 * Returns the note's text ('' when there is nothing to show), or undefined
 * when the record is none of these.
 */
function claudeUserNote(
  r: Record<string, unknown>,
  message: Record<string, unknown>,
): string | undefined {
  const content = message.content
  const blocks = Array.isArray(content) ? (content as { type?: unknown; text?: unknown }[]) : []
  const text =
    typeof content === 'string'
      ? content
      : blocks
          .flatMap((b) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
          .join('\n')
  if (r.isCompactSummary === true) return text.trim()
  if (COMMAND_RECORD_RE.test(text)) {
    const tag = (name: string) =>
      new RegExp(`<command-${name}>([\\s\\S]*?)</command-${name}>`).exec(text)?.[1]?.trim() ?? ''
    return [tag('name'), tag('args')].filter(Boolean).join(' ')
  }
  const output = COMMAND_OUTPUT_RE.exec(text)
  if (output) return (output[2] ?? '').replace(ANSI_ESCAPE_RE, '').trim()
  return undefined
}

const COMMAND_RECORD_RE = /^\s*(?:<command-(name|message|args)>[\s\S]*?<\/command-\1>\s*)+$/
const COMMAND_OUTPUT_RE = /^\s*<local-command-(stdout|stderr)>([\s\S]*)<\/local-command-\1>\s*$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape codes are the point
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g

/** Claude's compaction summary is transcript context, never a new model prompt. */
export function isClaudeCompactSummaryRecord(record: Record<string, unknown>): boolean {
  return (
    record.type === 'user' &&
    (record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true)
  )
}

// The user stopping the agent mid-run is written as a normal user turn whose only
// text is this marker. It IS a user action (role stays 'user'), but it isn't a
// chat message — flag it so the UI shows it inline and a state detector can read
// it as an interrupt rather than a typed prompt.
//
// Claude Code writes more than one wording. A plain stop is
// "[Request interrupted by user]"; stopping while a tool call is in flight is
// "[Request interrupted by user for tool use]", and that second turn arrives as
// ARRAY content (a lone text block) rather than a string, so it reaches this
// module by a different path. An exact-equality check matched only the first
// wording, which left the tool-use interrupt rendering as an ordinary "You"
// bubble and left the agent-state classifier reading the session as still
// working (POD-605). Match the stable prefix and let the suffix vary, so a
// future qualifier does not silently reopen the same hole.
const INTERRUPT_MARKER_RE = /^\[Request interrupted by user\b[^\]]*\]$/

/** True for every wording of Claude Code's stop marker. Exported because the
 *  harness classifier must agree with the parser about what an interrupt is —
 *  when the two disagreed, the feed and the state badge told different stories. */
export function isClaudeInterruptMarker(text: string): boolean {
  return INTERRUPT_MARKER_RE.test(text.trim())
}

// Claude 2.1.283/285 records large or multiline pastes in this envelope when
// its paste-tag gate is on (docs/measurements/pod-4982-claude-pasted-content).
// The id is shared across a session's pastes, not an item id. Decode only the
// complete measured byte form, including the inserted separator LFs, so typed
// words around one or several pastes remain where the person put them.
//
// A QUEUED paste (typed while busy, POD-5269, measured on 2.1.283/2.1.285) is
// recorded TRIMMED: `<pasted_content id="x">\n<body>\n</pasted_content id="x">`
// with no leading "\n\n" and no trailing "\n". Accept the wrapper at the
// start/end of the prompt as well as between separators: start of string or
// after "\n\n"; end of string or followed by "\n"/"\n\n".
//
// TWO PASTES IN ONE PROMPT (POD-9033): a send whose Enter was swallowed stays
// in the box, and the next paste is submitted with it. Live (2.1.x, 2026-12-14)
// the second envelope follows the first closer after "\n\n\n"; the first match
// takes two of them, so the opener also counts right after a closer and the
// one LF left. It is decoded as its own line: the two texts were two sends.
const PASTED_CONTENT_RE =
  /(?:^|\n\n|(?<=<\/pasted_content id="[0-9a-f]{4}">\n\n)\n)<pasted_content id="([0-9a-f]{4})">\n([\s\S]*?)\n<\/pasted_content id="\1">(?:\n\n?|$)/g

// Claude Code injects <system-reminder> blocks INTO user turns (timestamps,
// context nudges) — sometimes prepended/appended to a real prompt, sometimes a
// turn is nothing but a reminder. They aren't user-authored, so strip them: the
// chat shows only what the user wrote, a turn that was wholly a reminder drops
// out, and the cleaned text matches the optimistic-bubble draft for reconciliation.
function recordedPromptText(text: string): string {
  const unwrapped = text.replace(PASTED_CONTENT_RE, (wrapper, _id: string, body: string) =>
    // A generated body escapes literal paste tags. An unescaped nested tag is
    // an incomplete/foreign form; never join across it to find a later closer.
    /<\/?pasted_content\b/.test(body) ? wrapper : wrapper.startsWith('\n<') ? `\n${body}` : body,
  )
  return (
    unwrapped
      // Restore Claude's escape of literal tags only AFTER decoding envelopes:
      // an example pasted by the person must not be unwrapped a second time.
      .replace(/<\\(\/?pasted_content)(?=[\s>])/g, '<$1')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
      .trim()
  )
}

// Pasted/uploaded images ride in as an image block plus a text marker
// `[Image: source: /abs/path.png]` (numbered `[Image #N: …]` when several).
// Harvest the paths into toolPaths — the web renders them as inline thumbnails
// and the server's file-relay policy allow-lists exactly the paths a transcript
// references — and strip the raw markers from the shown text.
//
// Claude Code writes a SECOND marker for the same image: a bare `[Image #N]`
// placeholder sitting inline at the paste position, ahead of the prompt the
// human typed. It carries no path, so harvesting never touched it — and because
// only the `: source:` form was stripped, every pasted screenshot left a literal
// "[Image #1]" glued to the front of the message the feed showed (POD-1605).
// Strip it after the source form, which also matches `[Image #N: source: …]`
// and must get first refusal on the numbered spelling.
//
// ONLY THE MARKERS (POD-5923). Measured on 2.1.283, 2.1.286 and 2.1.295
// (docs/measurements/pod-5923-image-attachments), a typed image path line
// becomes `[Image #N]` in front of the rest of the prompt, several joined by
// one space, and the rest is kept byte for byte — trailing spaces included. So
// a marker goes with the one space after a placeholder, the whitespace before
// a source marker, and a line that held nothing else; every other byte stays.
// This text is also what the send proof compares with what was typed: a
// cleanup that removed a person's trailing spaces made it unmatchable.
// `placeholders` counts the bare `[Image #N]` markers, which name an image the
// record carries no block for (a queue record, POD-4905).
function harvestImageMarkers(raw: string): { text: string; paths: string[]; placeholders: number } {
  const paths: string[] = []
  let placeholders = 0
  const lines = recordedPromptText(raw)
    .split('\n')
    .flatMap((line) => {
      if (!/\[Image(?: #\d+)?(?:: source: [^\]\n]+)?\]/.test(line)) return [line]
      const rest = line
        .replace(/[ \t]*\[Image(?: #\d+)?: source: ([^\]\n]+)\]/g, (_, p: string) => {
          paths.push(p.trim())
          return ''
        })
        .replace(/\[Image #\d+\] ?/g, () => {
          placeholders += 1
          return ''
        })
      return rest.trim() === '' ? [] : [rest]
    })
  return { text: lines.join('\n').trim(), paths, placeholders }
}

function userItems(
  uuid: string | undefined,
  ts: string | undefined,
  message: Record<string, unknown>,
  promptSource: string | undefined,
): TranscriptItem[] {
  const content = message.content
  // Plain string content: the common typed prompt. But the harness also injects
  // task-notifications / system-reminders / slash-command output as string-content
  // type:'user' turns tagged promptSource:'system' — Claude Code's own UI hides
  // those, so drop them rather than render a misleading "You" bubble. (Array
  // content — tool_results — is never an injected turn, so it falls through.)
  if (typeof content === 'string') {
    if (promptSource === 'system') return []
    const text = recordedPromptText(content)
    if (!text) return []
    return [
      {
        id: uuid ?? '',
        role: 'user',
        ts,
        text,
        ...(isClaudeInterruptMarker(text) ? { event: 'interrupt' as const } : {}),
      },
    ]
  }
  if (!Array.isArray(content)) return []

  const items: TranscriptItem[] = []
  const textParts: string[] = []
  // Inline images keep their bytes in the record (POD-9064): the daemon stores them.
  const collected = new ImageTags()
  const tags = collected.tags
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string') {
      textParts.push(b.text)
    } else if (b.type === 'image') {
      collected.image(b)
    } else if (b.type === 'document') {
      const src = b.source as Record<string, unknown> | undefined
      collected.push({
        kind: 'file',
        ...(typeof src?.title === 'string' ? { label: src.title } : {}),
      })
    } else if (b.type === 'tool_result') {
      const toolUseId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined
      items.push(
        claudeToolResultItem({
          // Parallel tool calls put several tool_result blocks in one record; key
          // off the tool_use_id (unique per call) so the items don't collide as
          // React keys when their originating calls scrolled out of the buffer.
          id: toolUseId ? `${uuid ?? 'r'}-result-${toolUseId}` : '',
          output: b.content,
          ...(typeof b.is_error === 'boolean' ? { isError: b.is_error } : {}),
          ...(ts ? { ts } : {}),
          ...(toolUseId ? { toolUseId } : {}),
        }),
      )
    }
  }
  // Paths label the image tags in order (uploads and markers are emitted
  // pairwise).
  const { text, paths: imagePaths } = harvestImageMarkers(textParts.join('\n'))
  const imageTags = tags.filter((t) => t.kind === 'image')
  imagePaths.forEach((p, i) => {
    const tag = imageTags[i]
    const label = machinePathBasename(p)
    if (tag && label && tag.label === undefined) tag.label = label
  })
  if (text || tags.length > 0) {
    items.unshift({
      id: uuid ?? '',
      role: 'user',
      ts,
      text,
      ...collected.carrier(),
      ...(imagePaths.length > 0 ? { toolPaths: imagePaths } : {}),
      ...(isClaudeInterruptMarker(text) ? { event: 'interrupt' as const } : {}),
    })
  }
  return items
}

/**
 * THE PROMPT SENT WHILE THE AGENT WAS BUSY (POD-1468). Claude Code takes a
 * prompt typed mid-turn as QUEUED INPUT and folds it into the turn already in
 * flight, so it never becomes a `type:'user'` record. It is written once, at the
 * moment the turn swallows it, as `attachment: { type: 'queued_command' }` —
 * and this parser dropped every attachment subtype but 'file', so the message
 * had no row in the feed at all.
 *
 * Two things went wrong downstream, and both are this record. The reader saw an
 * answer with no question above it. And the chat's optimistic bubble, which
 * retires only when a matching user item lands, never retired — it sat in the
 * feed's tail slot, BELOW the answers it had prompted, for as long as the turn
 * ran. A 38-minute turn left the question 38 minutes out of place.
 *
 * Only a real prompt qualifies:
 *   commandMode  'prompt' is the human's. The same record carries the harness's
 *                own background-task wakeups ('task-notification' — nine in ten
 *                of them), the queued-input twin of the `promptSource:'system'`
 *                turns `userItems` already drops for exactly this reason.
 *   origin       'human' is the operator (podium types their bytes into the PTY,
 *                so their mail arrives this way too). A 'peer' origin is another
 *                session's cross-session message: real, but not the operator, and
 *                a "You" bubble would claim it was. Absent origin is treated as
 *                human — older transcripts wrote none, and commandMode has
 *                already excluded the injected kinds by then.
 *
 * The item takes the attachment's own timestamp: the ENQUEUE moment, when the
 * human pressed send, not the later moment the turn consumed it. That is what
 * sorts the prompt back above the reply it caused.
 */
function queuedCommandItems(
  uuid: string | undefined,
  ts: string | undefined,
  att: Record<string, unknown>,
): TranscriptItem[] {
  if (att.commandMode !== 'prompt' || att.isMeta === true) return []
  const origin = att.origin as Record<string, unknown> | undefined
  if (origin?.kind !== undefined && origin.kind !== 'human') return []
  // The SDK stores queued prompts as content blocks; the terminal stores text.
  const prompt =
    typeof att.prompt === 'string'
      ? att.prompt
      : Array.isArray(att.prompt)
        ? att.prompt
            .map((block) =>
              block?.type === 'text' && typeof block.text === 'string' ? block.text : '',
            )
            .join('')
        : ''
  const { text, paths } = harvestImageMarkers(prompt)
  if (!text && paths.length === 0) return []
  return [
    {
      id: uuid ?? '',
      role: 'user',
      ts: typeof att.timestamp === 'string' ? att.timestamp : ts,
      text,
      ...(paths.length > 0
        ? {
            toolPaths: paths,
            tags: paths.map((path) => ({
              kind: 'image' as const,
              ...(machinePathBasename(path) ? { label: machinePathBasename(path) as string } : {}),
            })),
          }
        : {}),
    },
  ]
}

/**
 * The stream identity of a message's thought (POD-9068): what the SDK driver
 * names the thinking it streams, and what the record of that thought carries
 * as `streamId`, so the finished thought retires its live row. Claude writes
 * each block as its own record, and a message rarely holds two thoughts; a
 * second one streams under this name too and is shown when its record lands.
 */
export function claudeThinkingStreamId(messageId: string): string {
  return `${messageId}:thinking`
}

function assistantItems(
  uuid: string | undefined,
  ts: string | undefined,
  message: Record<string, unknown>,
): TranscriptItem[] {
  const content = message.content
  if (!Array.isArray(content)) return []
  const items: TranscriptItem[] = []
  /** The message's thinking blocks in order. One without `thinking` is a
   *  progress update for the reader, not a thought (POD-9321). */
  const thoughts: { text: string; thinking?: TranscriptThinking }[] = []
  const textParts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as Record<string, unknown>
    if (b.type === 'thinking' || b.type === 'redacted_thinking') {
      // Only readable text is kept; `signature` and `data` never are
      // (POD-9052). Claude 4+ models return a SUMMARY of their thinking;
      // with display omitted the block holds a signature and no text.
      const text = b.type === 'thinking' && typeof b.thinking === 'string' ? b.thinking.trim() : ''
      thoughts.push(
        text && isClaudeNarrationBlock(b)
          ? { text }
          : { text, thinking: { visibility: text ? 'summary' : 'redacted' } },
      )
    } else if (b.type === 'text' && typeof b.text === 'string') {
      textParts.push(b.text)
    } else if (b.type === 'tool_use' && typeof b.name === 'string') {
      const toolUseId = typeof b.id === 'string' ? b.id : undefined
      items.push(
        claudeToolCallItem({
          id: toolUseId ?? '',
          toolName: b.name,
          input: b.input,
          ...(typeof message.id === 'string' && message.id
            ? { batchId: message.id }
            : uuid
              ? { batchId: uuid }
              : {}),
          ...(ts ? { ts } : {}),
          ...(toolUseId ? { toolUseId } : {}),
        }),
      )
    }
  }
  const text = textParts.join('\n').trim()
  if (text) {
    // stop_reason 'end_turn'/'stop_sequence' marks the message that ended the turn
    // — its text is the final, user-facing answer (vs. the intermediate narration
    // in 'tool_use' records). Claude Code splits blocks across records but repeats
    // the parent message's stop_reason on each, so this is reliable per text block.
    const sr = message.stop_reason
    const isAnswer = sr === 'end_turn' || sr === 'stop_sequence'
    // The API message id: what the live stream of this text was keyed by
    // (POD-6280), so the record retires its own preview.
    const streamId = typeof message.id === 'string' && message.id ? message.id : undefined
    items.unshift({
      id: uuid ?? '',
      role: 'assistant',
      ts,
      text,
      ...(streamId ? { streamId } : {}),
      ...(isAnswer ? { answer: true as const } : {}),
    })
  }
  // Claude Code writes each block as its own record, so a thinking item takes
  // the record's uuid like a text item does. A record holding more than one
  // item-producing block (the SDK can) gives each thought a slot of its own.
  const shareRecord = thoughts.length > 1 || text !== ''
  // The API message id names the thought's live stream (POD-9068), as it names
  // the text's: the first thought of a message streams under it.
  const thoughtStream =
    typeof message.id === 'string' && message.id ? claudeThinkingStreamId(message.id) : undefined
  items.unshift(
    ...thoughts.map(
      ({ text: blockText, thinking }, slot): TranscriptItem => ({
        id: uuid ? (shareRecord ? `${uuid}:thinking:${slot}` : uuid) : '',
        ...(thoughtStream
          ? { streamId: slot === 0 ? thoughtStream : `${thoughtStream}:${slot}` }
          : {}),
        // A progress update reads like any text between two steps: a message,
        // never the answer. It keeps the thought's stream identity, because
        // that is what its live row was drawn under.
        role: thinking ? 'thinking' : 'assistant',
        ts,
        text: blockText,
        ...(thinking ? { thinking } : {}),
      }),
    ),
  )
  return items
}

/**
 * ONE TOOL CALL AS A TRANSCRIPT ITEM — the shape, in one place (POD-3050).
 *
 * Two paths produce this item and they must agree byte for byte: the JSONL
 * parser above, replaying a Claude Code session from disk, and the Claude SDK
 * driver, publishing the call live as the model issues it. When they disagreed
 * the same conversation rendered one way live and another way after a reload,
 * which is the failure this function exists to make impossible — there is no
 * second copy of the field list to drift.
 *
 * `id` is the caller's, not derived here: the parser has a provider `tool_use.id`
 * (and a synthesized fallback when a record omits it), and only the caller knows
 * which it holds.
 */
export function claudeToolCallItem(input: {
  id: string
  toolName: string
  input: unknown
  ts?: string
  toolUseId?: string
  batchId?: string
}): TranscriptItem {
  // AskUserQuestion is the agent asking the human — carry the full structured
  // input so the chat renders an interactive question card instead of a
  // collapsed tool row, and preview the question text rather than a JSON blob.
  const isAsk = input.toolName === 'AskUserQuestion'
  const paths = toolPathsFromInput(input.input)
  const title = isAsk ? undefined : toolTitleFromInput(input.input)
  const command =
    input.toolName === 'Bash' &&
    input.input &&
    typeof input.input === 'object' &&
    'command' in input.input &&
    typeof input.input.command === 'string'
      ? input.input.command
      : undefined
  const toolInputJson = isAsk
    ? safeAskQuestionInputJson(input.input)
    : (safeToolCommandJson(input.toolName, input.input) ??
      safeToolEditJsonFromInput(input.toolName, input.input))
  return {
    id: input.id,
    role: 'tool',
    ...(input.ts ? { ts: input.ts } : {}),
    text: '',
    toolName: input.toolName,
    ...(command !== undefined ? { toolExecution: commandExecution(command, title) } : {}),
    ...(input.batchId ? { toolBatch: { id: input.batchId, kind: 'message' as const } } : {}),
    toolInput: isAsk ? askQuestionPreview(input.input) : toolInputPreview(input.input),
    ...(title ? { toolTitle: title } : {}),
    ...(toolInputJson ? { toolInputJson } : {}),
    ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
    ...(paths.length ? { toolPaths: paths } : {}),
  }
}

/**
 * ONE TOOL RESULT AS A TRANSCRIPT ITEM. The counterpart to `claudeToolCallItem`,
 * shared by the same two paths for the same reason.
 *
 * `toolResult` is ALWAYS set, empty string included. A tool that printed nothing
 * still returned, and the renderer reads the presence of this item — not its
 * length — as "the call returned". Capture metadata distinguishes empty text
 * from absent or non-text content.
 */
export function claudeToolResultItem(input: {
  id: string
  output: unknown
  isError?: boolean
  ts?: string
  toolUseId?: string
}): TranscriptItem {
  const text = executionText(input.output)
  const persisted = text === undefined ? undefined : claudePersistedOutput(text)
  // An image a tool returned (a Read of a picture, a screenshot tool): its bytes are in the
  // record, and the daemon stores them (POD-9064).
  const images = new ImageTags()
  if (Array.isArray(input.output))
    for (const block of input.output) if (isImageBlock(block)) images.image(block)
  return {
    id: input.id,
    role: 'tool',
    ...(input.ts ? { ts: input.ts } : {}),
    text: '',
    ...images.carrier(),
    ...executionOutput(persisted ? persisted.preview : text, {
      ...(input.isError !== undefined ? { status: input.isError ? 'failed' : 'completed' } : {}),
      ...(persisted
        ? {
            file: { path: persisted.path },
            ...(persisted.path.endsWith('.json') ? { mediaType: 'application/json' } : {}),
          }
        : {}),
    }),
    ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
  }
}

/**
 * CLAUDE CODE'S SIDE FILE (POD-9059). An output too large for its record is written to
 * `<session>/tool-results/<id>.txt` (or `.json`), and the record keeps only a notice with the
 * file's path and a preview of about 2 kB:
 *
 *     <persisted-output>
 *     Output too large (33.8KB). Full output saved to: /…/<session>/tool-results/b1qekeurp.txt
 *
 *     Preview (first 2KB):
 *     …
 *     </persisted-output>
 *
 * The path is only where the whole output is: this reader never opens it. The daemon reads
 * the file, and only inside the session's own tool-results folder.
 */
export function claudePersistedOutput(text: string): { path: string; preview: string } | undefined {
  const head =
    /^<persisted-output>\r?\nOutput too large \([^)\r\n]*\)\. Full output saved to: ([^\r\n]+)\r?\n/.exec(
      text,
    )
  if (!head?.[1]) return undefined
  const path = head[1].trim()
  if (!path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path)) return undefined
  let rest = text.slice(head[0].length)
  const label = /^\r?\nPreview \([^)\r\n]*\):\r?\n/.exec(rest)
  rest = label ? rest.slice(label[0].length) : ''
  rest = rest.replace(/(?:\r?\n\.\.\.)?\r?\n?<\/persisted-output>\s*$/, '')
  return { path, preview: rest }
}

const FILE_PATH_KEYS = [
  'file_path',
  'target_file',
  'path',
  'target_directory',
  'notebook_path',
] as const

function toolPathsFromInput(input: unknown): string[] {
  if (!input || typeof input !== 'object') return []
  const rec = input as Record<string, unknown>
  const out: string[] = []
  for (const k of FILE_PATH_KEYS) if (typeof rec[k] === 'string') out.push(rec[k] as string)
  // SendUserFile (and similar) surface files via a `files` array of paths — carry
  // them so the chat can render the images/files the agent sent to the user.
  if (Array.isArray(rec.files)) for (const f of rec.files) if (typeof f === 'string') out.push(f)
  return out
}

/** The agent's own one-line intent for the call — the Bash `description`, or the
 *  SendUserFile `caption`. The chat shows it instead of the raw input (a
 *  lone-command batch summary, or the caption above shared files). */
function toolTitleFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const rec = input as Record<string, unknown>
  const d = typeof rec.description === 'string' ? rec.description : rec.caption
  return typeof d === 'string' && d.trim() ? d.trim() : undefined
}

/** One-line, human-scannable summary of a tool input, biased to the fields that matter. */
export function toolInputPreview(input: unknown): string {
  if (typeof input !== 'object' || input === null) return ''
  const i = input as Record<string, unknown>
  for (const key of [
    'command',
    'cmd',
    'file_path',
    'target_file',
    'path',
    'target_directory',
    'pattern',
    'query',
    'url',
    'description',
  ]) {
    if (typeof i[key] === 'string' && i[key]) return truncate(i[key] as string, 160)
  }
  try {
    return truncate(JSON.stringify(i), 160)
  } catch {
    return ''
  }
}

/** Preview for an AskUserQuestion tool: the first question's text (collapsed-row
 *  fallback when the card can't render). */
export function askQuestionPreview(input: unknown): string {
  if (typeof input !== 'object' || input === null) return 'AskUserQuestion'
  const qs = (input as Record<string, unknown>).questions
  const first = Array.isArray(qs) ? (qs[0] as Record<string, unknown> | undefined) : undefined
  const q = first && typeof first.question === 'string' ? first.question : undefined
  return q ? truncate(q, 160) : 'AskUserQuestion'
}

/** How much stored JSON one AskUserQuestion may spend. Generous, because option
 *  previews are legitimately large — a mockup runs to a few kB on its own. */
const ASK_INPUT_MAX = 32_000
/** Preview budgets tried in turn once a payload is over the cap, shortest last.
 *  0 removes the field. */
const PREVIEW_BUDGETS = [4000, 1200, 300, 0]

/**
 * JSON-stringify an AskUserQuestion input, capped so a pathological payload
 * can't bloat the transcript.
 *
 * The cap sheds content rather than dropping the payload, because the payload IS
 * the card: `toolInputJson` is what makes chat render an answerable question
 * instead of a collapsed tool row, so returning undefined costs the operator the
 * ability to answer at all — a far worse outcome than a shortened mockup. Option
 * previews are the heavy part and the least load-bearing, so they are trimmed
 * (then removed) first, and only a payload whose questions alone overflow gives
 * up. Returns undefined on failure.
 */
export function safeAskQuestionInputJson(input: unknown): string | undefined {
  try {
    const s = JSON.stringify(input)
    if (s === undefined) return undefined
    if (s.length <= ASK_INPUT_MAX) return s
  } catch {
    return undefined
  }
  for (const budget of PREVIEW_BUDGETS) {
    try {
      const s = JSON.stringify(withPreviewBudget(input, budget))
      if (s !== undefined && s.length <= ASK_INPUT_MAX) return s
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Copy an ask input with every option preview cut to `budget` characters (0
 *  drops the field). Anything not shaped like questions/options is passed
 *  through untouched — this is a size valve, not a validator. */
function withPreviewBudget(input: unknown, budget: number): unknown {
  if (typeof input !== 'object' || input === null) return input
  const root = input as Record<string, unknown>
  if (!Array.isArray(root.questions)) return input
  const questions = root.questions.map((q) => {
    if (typeof q !== 'object' || q === null) return q
    const question = q as Record<string, unknown>
    if (!Array.isArray(question.options)) return q
    const options = question.options.map((o) => {
      if (typeof o !== 'object' || o === null) return o
      const option = o as Record<string, unknown>
      if (typeof option.preview !== 'string') return o
      const { preview, ...rest } = option
      if (budget <= 0) return rest
      return preview.length <= budget
        ? option
        : { ...rest, preview: `${preview.slice(0, budget)}\n…` }
    })
    return { ...question, options }
  })
  return { ...root, questions }
}

function blockContentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (typeof part === 'object' && part !== null) {
        const p = part as Record<string, unknown>
        if (typeof p.text === 'string') return p.text
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/**
 * Claude Code: model and effort ride the assistant record; the permission
 * mode in force is its own `permission-mode` record, written when a session
 * starts and whenever the mode changes. Declared as this harness's
 * `recordRuntime` in its transcript section.
 */
export function claudeRuntime(record: unknown): HarnessRuntimeObservation {
  const model = claudeRecordModel(record)
  const effort = claudeRecordEffort(record)
  const mode = claudeRecordPermissionMode(record)
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(mode ? { mode } : {}),
  }
}

/** `{"type":"permission-mode","permissionMode":"auto"}`: the mode Claude Code
 *  reports it is in (POD-6858 Task 11). */
function claudeRecordPermissionMode(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined
  const r = record as { type?: unknown; permissionMode?: unknown }
  if (r.type !== 'permission-mode' || typeof r.permissionMode !== 'string') return undefined
  return r.permissionMode.trim() || undefined
}

// The ONE authoritative transcript definition for this harness (spec §4):
// the Store reader takes this section as a narrow typed parameter and never
// the whole adapter. The parse functions above are the grammar; chainPaths is
// the layout; together with the runtime/color readers they are everything the
// live tail, the on-demand slice, the mirror lake and the search indexer read.

// The claude session_id (resume value) IS the JSONL basename. The locator
// tries the current-cwd bucket first, then sweeps all buckets — session.cwd is
// mutable (worktree moves restamp it) while the file stays in the bucket of
// the cwd it was CREATED under (docs/spec/conversation-registry.md §3.3).
export async function claudeChainPaths(input: TranscriptSourceInput): Promise<string[]> {
  if (!input.resumeValue) return []
  const path = await locateClaudeSessionFile({
    cwd: input.cwd,
    resumeValue: input.resumeValue,
    ...(input.pathHint ? { pathHint: input.pathHint } : {}),
    homeDir: input.account.home,
    env: input.account.env,
  })
  return path ? [path] : []
}

/**
 * A PROMPT CLAUDE HOLDS IN ITS QUEUE (POD-4905, spec §7), OR DROPPED (POD-4887). Typed while a turn
 * runs, the prompt is written first as `queue-operation` `enqueue` carrying
 * its text and no id (measured on 2.1.284, POD-4862: +112–243 ms after the
 * Enter); it reaches the conversation later as a `queued_command` attachment
 * or a `user` record with `promptSource: "queued"`, or is dropped (`remove`
 * with `reason: "dropped_by_hook"`, or lost with the process). So an
 * `enqueue` is a held receipt — `accepted`, in memory — never a delivery.
 * Proof-only: the item is marked `queued`, and the daemon never shows it.
 */
export function claudeRecordReceipts(record: unknown): TranscriptItem[] {
  if (typeof record !== 'object' || record === null) return []
  const r = record as Record<string, unknown>
  const ts = typeof r.timestamp === 'string' ? r.timestamp : undefined
  const receipt = (text: string, kind: 'queued' | 'dropped', images = 0): TranscriptItem[] => [
    {
      id: '',
      role: 'system',
      ...(ts ? { ts } : {}),
      text,
      promptEntry: false,
      ...(images > 0
        ? { tags: Array.from({ length: images }, () => ({ kind: 'image' as const })) }
        : {}),
      ...(kind === 'queued' ? { queued: true } : { dropped: true }),
    },
  ]
  // Queue-operation content carries the prompt as typed, which may itself be
  // a pasted-content envelope -- including the TRIMMED queued form (POD-5269).
  // Unwrap with the same reader so the held text matches the send. A typed
  // image path is already an `[Image #N]` placeholder here (measured on
  // 2.1.295, POD-5923): read like a prompt record's, it is one image.
  const unwrappedReceipt = (content: string, kind: 'queued' | 'dropped'): TranscriptItem[] => {
    const { text, placeholders } = harvestImageMarkers(content)
    return text || placeholders > 0 ? receipt(text, kind, placeholders) : []
  }
  if (r.type === 'queue-operation' && typeof r.content === 'string' && r.content.trim()) {
    if (r.operation === 'enqueue') return unwrappedReceipt(r.content, 'queued')
    // A QUEUED PROMPT A HOOK DROPPED (POD-4887, spec §6.1 N2b): measured on
    // 2.1.284 (POD-4862, point 6), a blocking UserPromptSubmit hook writes
    // `remove` with `reason: "dropped_by_hook"` 25–32 ms after the `enqueue`,
    // and no user record ever follows.
    if (r.operation === 'remove' && r.reason === 'dropped_by_hook')
      return unwrappedReceipt(r.content, 'dropped')
    return []
  }
  // AN IDLE PROMPT A HOOK BLOCKED (POD-4887): no `enqueue`, no `user` record;
  // a `system`/`informational` record ending in the prompt as typed.
  if (r.type === 'system' && r.subtype === 'informational' && typeof r.content === 'string') {
    const prompt = blockedPrompt(r.content)
    if (prompt === undefined) return []
    return unwrappedReceipt(prompt, 'dropped')
  }
  return []
}

/** Opens the notice Claude writes after an idle compaction, as measured on
 *  2.1.x: "Compacted while idle, before the prompt cache expired", later with
 *  " · turn off with "idleCompaction": false in settings.json" appended. */
const IDLE_COMPACTION_NOTICE = 'Compacted while idle'

const BLOCKED_BY_HOOK = 'UserPromptSubmit operation blocked by hook:'
const ORIGINAL_PROMPT = '\n\nOriginal prompt: '

/** The prompt a "blocked by hook" record names, as measured on 2.1.284:
 *  `UserPromptSubmit operation blocked by hook:\n<hook's reason>\n\nOriginal
 *  prompt: <prompt>`. Split at the first marker; a hook reason that holds the
 *  marker itself yields text that matches no send, so nothing is claimed. */
function blockedPrompt(content: string): string | undefined {
  if (!content.startsWith(BLOCKED_BY_HOOK)) return undefined
  const at = content.indexOf(ORIGINAL_PROMPT)
  return at < 0 ? undefined : content.slice(at + ORIGINAL_PROMPT.length)
}

export const claudeCodeTranscript = supported({
  ...fileTranscript(claudeChainPaths, claudeRecordToItems, claudeRuntime, claudeRecordColor),
  recordReceipts: claudeRecordReceipts,
})
