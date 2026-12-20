import { basename, isAbsolute } from 'node:path'
import type { TranscriptItem, TranscriptToolBatch } from '@podium/model'
import {
  encodeCursor,
  type OpencodeMessagePartRow,
  type SqliteTranscriptLocator,
} from '../../transcript-types.js'
import { commandExecution, executionOutput } from '../shared/execution.js'
import { opencodeDbPath, opencodeDbPathForSession } from './paths.js'

export type { OpencodeMessagePartRow } from '../../transcript-types.js'

import {
  type Declared,
  type HarnessTranscript,
  supported,
  type TranscriptSourceInput,
  unsupported,
} from '../../manifest.js'
import { toolInputPreview } from '../claude-code/transcript.js'
import { safeToolEditJsonFromInput } from '../shared/tool-edit.js'

/** Normalize one opencode message+part row into Podium chat transcript items. */
export interface OpencodeExecutionBatches {
  steps: Map<string, string>
  parts: Map<string, TranscriptToolBatch>
}

export function opencodePartToItems(
  row: OpencodeMessagePartRow,
  batches?: OpencodeExecutionBatches,
): TranscriptItem[] {
  const messageInfo = parseJsonRecord(row.messageData)
  const part = parseJsonRecord(row.partData)
  if (!messageInfo || !part) return []

  const role = stringField(messageInfo, 'role')
  const partType = stringField(part, 'type')
  if (partType === 'step-start' && batches) {
    batches.steps.set(row.messageId, row.partId)
  }
  // How the assistant turn closed: 'stop' is the terminal, user-facing reply;
  // 'tool-calls' is an intermediate step whose text (if any) narrates the tools
  // it introduces. Present once the turn closes (protocol `finish`).
  // [POD-4809]
  const finish = stringField(messageInfo, 'finish')
  const ts = epochToIso(row.timeUpdated ?? row.timeCreated)
  // Identity excludes mutable payloads and timestamps. The paging cursor keeps
  // timeCreated separately; tool calls/results occupy stable slots 0 and 1.
  const itemId = (sub: number): string =>
    encodeCursor({ fileId: opencodeFileId(row.sessionId), offset: 0, uuid: row.partId, sub })
  const aborted = isOpencodeMessageAborted(messageInfo)
  if (partType === 'interrupt' && aborted) {
    return [
      {
        id: itemId(0),
        role: 'user',
        ...(ts ? { ts } : {}),
        text: '[Request interrupted by user]',
        event: 'interrupt',
        promptEntry: false,
      },
    ]
  }
  // The abort envelope owns the whole assistant message. Text/tool rows can be
  // observed before the synthetic interrupt row and must not survive it as a
  // natural completion beside the provider's durable interruption marker.
  if (aborted) return []

  switch (partType) {
    case 'text': {
      const text = stringField(part, 'text')
      if (!text) return []
      if (role === 'user') {
        return [
          {
            id: itemId(0),
            role: 'user',
            // 1.18.33 records no terminal/HTTP origin or command marker on
            // these rows. command.executed arrives after the reply, is not
            // persisted/replayed, and never fires for a mid-reply crash. Keep
            // the measured display residual (POD-4906); no id/text inference.
            // Receipt matching still requires the submitted text.
            promptEntry: true,
            ...(ts ? { ts } : {}),
            text,
          },
        ]
      }
      if (role === 'assistant') {
        return [
          {
            id: itemId(0),
            role: 'assistant',
            ...(ts ? { ts } : {}),
            text,
            // The same marker Claude (stop_reason), Codex (phase) and Pi
            // (stopReason) carry: without it every OpenCode reply renders as
            // PROCESS while theirs render ANSWER. [POD-4809]
            ...(finish === 'stop' ? { answer: true as const } : {}),
          },
        ]
      }
      return []
    }
    case 'reasoning': {
      // FINISHED REASONING ONLY (POD-9052): a part without `time.end` is still
      // being written. `metadata` carries the provider's encrypted reasoning
      // and signatures and is never copied; OpenAI and Anthropic return a
      // summary, which they mark there, other providers the reasoning itself.
      if (role !== 'assistant') return []
      const time = recordField(part, 'time')
      const endTs = epochToIso(typeof time?.end === 'number' ? time.end : undefined)
      if (!endTs) return []
      const startTs = epochToIso(typeof time?.start === 'number' ? time.start : undefined)
      const text = stringField(part, 'text')?.trim() ?? ''
      const metadata = recordField(part, 'metadata')
      const summarized = metadata !== undefined && ('openai' in metadata || 'anthropic' in metadata)
      return [
        {
          id: itemId(0),
          role: 'thinking',
          ...(startTs ? { ts: startTs } : ts ? { ts } : {}),
          text,
          thinking: { visibility: !text ? 'redacted' : summarized ? 'summary' : 'full', endTs },
        },
      ]
    }
    case 'tool': {
      const toolName = stringField(part, 'tool') ?? 'tool'
      const state = recordField(part, 'state')
      const input = state ? recordField(state, 'input') : undefined
      const output = typeof state?.output === 'string' ? state.output : undefined
      const status = state?.status
      const done = status === 'completed' || status === 'error'
      const command =
        toolName === 'bash' && typeof input?.command === 'string' ? input.command : undefined
      const description = typeof input?.description === 'string' ? input.description : undefined
      const step = batches?.steps.get(row.messageId)
      const batch =
        batches?.parts.get(row.partId) ?? (step ? { id: step, kind: 'step' as const } : undefined)
      if (batch) batches?.parts.set(row.partId, batch)
      const time = state ? recordField(state, 'time') : undefined
      const durationMs =
        typeof time?.start === 'number' && typeof time.end === 'number'
          ? Math.max(0, time.end - time.start)
          : undefined
      const callId = stringField(part, 'callID')
      const toolInputJson = input ? safeToolEditJsonFromInput(toolName, input) : undefined
      const items: TranscriptItem[] = [
        {
          id: itemId(0),
          role: 'tool',
          ...(ts ? { ts } : {}),
          text: toolName,
          toolName,
          ...(command !== undefined
            ? {
                toolExecution: {
                  ...commandExecution(command, description),
                  ...(status === 'running' || status === 'pending'
                    ? { status: 'running' as const }
                    : {}),
                },
              }
            : {}),
          ...(batch ? { toolBatch: batch } : {}),
          ...(input !== undefined ? { toolInput: toolInputPreview(input) } : {}),
          ...(toolInputJson ? { toolInputJson } : {}),
          ...(callId ? { toolUseId: callId } : {}),
        },
      ]
      if (done || output !== undefined) {
        const metadata =
          role === 'assistant' && status === 'completed' && state
            ? recordField(state, 'metadata')
            : undefined
        const saved = metadata && savedToolOutput(metadata, output)
        items.push({
          id: itemId(1),
          role: 'tool',
          ...(ts ? { ts } : {}),
          text: '',
          toolName,
          ...executionOutput(
            saved?.preview ??
              output ??
              (typeof state?.error === 'string' ? state.error : undefined),
            {
              ...(saved
                ? { file: { path: saved.path } }
                : { truncated: metadata?.truncated === true }),
              ...(status === 'running' || status === 'pending'
                ? { status: 'running' as const }
                : status === 'error'
                  ? { status: 'failed' as const }
                  : status === 'completed'
                    ? { status: 'completed' as const }
                    : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            },
          ),
          ...(callId ? { toolUseId: callId } : {}),
        })
      }
      return items
    }
    default:
      return []
  }
}

/**
 * OpenCode writes the whole output to tool-output/tool_<id> before completing the part.
 * Only the structured metadata can name a file. Bash keeps a separate preview in
 * metadata.output even when state.output is a file notice followed by "(no output)".
 * Other tools (e.g. webfetch) put the notice in the preview itself.
 */
function savedToolOutput(
  metadata: Record<string, unknown>,
  output: string | undefined,
): { path: string; preview: string | undefined } | undefined {
  if (metadata.truncated !== true) return undefined
  const path = stringField(metadata, 'outputPath')
  if (!path || !isAbsolute(path) || !/^tool_[a-zA-Z0-9]+$/.test(basename(path))) return undefined
  return {
    path,
    preview: (stringField(metadata, 'output') ?? output)?.replaceAll(path, '[local file]'),
  }
}

export function isOpencodeMessageAborted(message: Record<string, unknown>): boolean {
  const error = recordField(message, 'error')
  const name = error ? stringField(error, 'name') : undefined
  return name === 'MessageAborted' || name === 'MessageAbortedError'
}

export function opencodeRowsToItems(rows: OpencodeMessagePartRow[]): TranscriptItem[] {
  const items: TranscriptItem[] = []
  const batches: OpencodeExecutionBatches = { steps: new Map(), parts: new Map() }
  for (const row of rows) items.push(...opencodePartToItems(row, batches))
  return items
}

/** OpenCode 1.18.33 and opencode2 beta-18866 terminal (POD-4984): CRLF becomes
 *  LF; a paste appends one space, replacing a final LF. Typed tabs disappear,
 *  while pasted tabs and API input stay intact. Compare only these observed
 *  one-way forms; never trim or normalize the native recorded text. */
export function opencodePromptTextMatches(submitted: string, recorded: string): boolean {
  if (!submitted) return false
  if (recorded === submitted) return true
  const lines = submitted.replace(/\r\n/g, '\n')
  const pasted = lines.endsWith('\n') ? lines.slice(0, -1) : lines
  const typed = submitted.replace(/\t/g, '')
  return recorded === lines || recorded === `${pasted} ` || (typed.length > 0 && recorded === typed)
}

export function classifyOpencodeIdleText(text: string | undefined): {
  kind: 'done' | 'question'
  summary?: string
} {
  const summary = text?.trim()
  if (!summary) return { kind: 'done' }
  if (/\?\s*$/.test(summary.slice(-120)))
    return { kind: 'question', summary: summary.slice(0, 140) }
  return { kind: 'done', summary: summary.slice(0, 140) }
}

function parseJsonRecord(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function recordField(v: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const field = v[key]
  return isRecord(field) ? field : undefined
}

function stringField(v: Record<string, unknown>, key: string): string | undefined {
  const field = v[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

function epochToIso(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined
  return new Date(ms).toISOString()
}

/**
 * Stable cursor namespace for an opencode session.
 *
 * Kept next to the part mapper (one definition): the live driver observer and
 * the on-demand SQLite read stamp the EXACT SAME scheme, so live deltas and
 * read pages interoperate (the client can dedup/subscribe-from-cursor).
 */
/** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
export function opencodeFileId(sessionId: string): string {
  return `opencode:${sessionId}`
}

// ---------------------------------------------------------------------------
// Transcript section: sqlite-store grammar (POD-4471), the ONE authoritative
// transcript definition for this harness (spec §4): data plus pure functions,
// never a source. HOST-ONLY READS: the lake serves opencode transcripts live
// off the machine's database until the database itself is mirrored (open
// point) — never from a lake copy; the Store builds that source from the
// locator below (`transcriptSourceFromGrammar`, `store/sources/sqlite.ts`).
// ---------------------------------------------------------------------------

export const opencodeTranscript: Declared<HarnessTranscript> = supported({
  // SQLite-backed — no file chain; the Store's DB source serves the same cursor
  // contract as the chain reader.
  storage: 'sqlite',
  recordToItems: unsupported('opencode maps typed SQLite rows rather than native JSONL records'),
  recordRuntime: unsupported('opencode reports no model, effort or context use in its records'),
  recordColor: unsupported('opencode has no identity-colour record'),
  chainPaths: unsupported('opencode stores transcripts in SQLite — there are no files to chain'),
  sqliteLocator: supported((input: TranscriptSourceInput): SqliteTranscriptLocator | undefined => {
    // No resume value → nothing to read; the Store hands back an inert empty
    // source so the caller need not special-case it.
    if (!input.resumeValue) return undefined
    // A session's own store first; an older session's shared store lives in
    // the account's data root (POD-6534: the account env's XDG_DATA_HOME,
    // through the roots rule) when the caller names the account.
    const databasePath =
      opencodeDbPathForSession({
        homeDir: input.account.home,
        podiumSessionId: input.podiumSessionId,
        resumeValue: input.resumeValue,
      }) ?? opencodeDbPath(input.account.home, input.account.env)
    return {
      sessionKey: input.resumeValue,
      homeDir: input.account.home,
      ...(databasePath ? { databasePath } : {}),
    }
  }),
})
