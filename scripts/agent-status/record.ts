import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CLAUDE_CODE_HARNESS_KIND } from '@podium/model/browser'
import { oscFields, scenarios } from './scenarios'

export type StatusEntry =
  | { at: number; from: 'osc'; raw: string }
  | { at: number; from: 'hook'; payload: Record<string, unknown> }
  | { at: number; from: 'stream'; line: Record<string, unknown> }
  | { at: number; from: 'key'; text: string }

export interface StatusRecording {
  agent: typeof CLAUDE_CODE_HARNESS_KIND
  version: string
  mode: 'terminal' | 'sdk'
  scenario: string
  entries: StatusEntry[]
}

const fixtures = fileURLToPath(
  new URL('../../packages/harness/src/adapters/claude-code/__fixtures__/status/', import.meta.url),
)
export const fixturePath = (name: string) => join(fixtures, `${name}.json`)

// Never publish the SDK's account details, billing data or signed model output.
// Keep status events and requests, the control verdicts, tool calls and turn results.
function statusLine(line: Record<string, unknown>) {
  const { type, session_id, uuid, parent_tool_use_id } = line
  if (type === 'control_response') {
    const { subtype, request_id } = line.response as Record<string, unknown>
    return { type, response: { subtype, request_id } }
  }
  if (type === 'assistant') {
    const { id, model, role, content } = line.message as Record<string, unknown>
    const tools = Array.isArray(content) ? content.filter((block) => block.type === 'tool_use') : []
    if (!tools.length) return
    return {
      type,
      session_id,
      uuid,
      parent_tool_use_id,
      message: { id, model, role, content: tools },
    }
  }
  if (type === 'result') {
    const { subtype, is_error, terminal_reason, stop_reason, result, errors } = line
    return {
      type,
      session_id,
      uuid,
      parent_tool_use_id,
      subtype,
      is_error,
      terminal_reason,
      stop_reason,
      result,
      errors,
    }
  }
  return line
}

export function redact(recording: StatusRecording, root?: string): StatusRecording {
  // Collect IDs before replacing them. An OSC title or file name can precede
  // the hook that identifies the task, and several channels refer to the same ID.
  const ids = new Map<string, string>()
  function remember(id: string) {
    if (id && !ids.has(id)) ids.set(id, `id-${ids.size + 1}`)
  }
  const entries = recording.entries.flatMap<StatusEntry>((entry) => {
    if (entry.from !== 'stream') return [entry]
    const line = statusLine(entry.line)
    return line ? [{ ...entry, line }] : []
  })
  JSON.stringify(entries, (key, value) => {
    if (typeof value === 'string') {
      if (/(^|_)(id|uuid)$|Id$/.test(key)) remember(value)
      if (key === 'raw') remember(oscFields(value).id ?? '')
    }
    return value
  })
  // Match once so a short ID cannot corrupt another one or its replacement.
  const alternatives = [...ids.keys()]
    .sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = alternatives.length
    ? new RegExp(`(?<![a-zA-Z0-9])(?:${alternatives.join('|')})(?![a-zA-Z0-9])`, 'g')
    : undefined
  function clean(text: string): string {
    if (root) {
      text = text
        .replaceAll(join(root, 'home'), '/home/user')
        .replaceAll(root, '/tmp/agent-status')
        .replaceAll(root.replace(/[^a-zA-Z0-9]/g, '-'), '-tmp-agent-status')
    }
    text = text
      .replaceAll(homedir(), '/home/user')
      .replace(/\/(?:home|Users)\/[^/\s"]+/g, '/home/user')
      .replace(/\/claude-\d+\//g, '/claude-user/')
      .replace(/[\w.+-]+@[\w.-]+\.[a-z]+/gi, '[email]')
    return pattern ? text.replace(pattern, (id) => ids.get(id) ?? '[id]') : text
  }
  return JSON.parse(
    JSON.stringify({ ...recording, entries }, (key, value) => {
      if (key === 'compact_summary' || key === 'last_assistant_message') return undefined
      if (typeof value !== 'string') return value
      if (key !== 'raw') return clean(value)
      return value
        .split(':')
        .map((field) => {
          const match = /^(title|msg)=(.+)$/.exec(field)
          if (!match?.[2]) return clean(field)
          const text = Buffer.from(match[2], 'base64').toString()
          return `${match[1]}=${Buffer.from(clean(text)).toString('base64')}`
        })
        .join(':')
    }),
  )
}

/** Compare what Claude reported, before any daemon interpretation or debouncing. */
export function stateWords({ entries }: StatusRecording): string[] {
  const words: string[] = []
  for (const entry of entries) {
    let word: string | undefined
    if (entry.from === 'osc') {
      const { state, kind, id } = oscFields(entry.raw)
      word = `${id ? 'child ' : ''}${state}${kind ? ` (${kind})` : ''}`
    }
    if (entry.from === 'stream') {
      const { subtype, state, tasks } = entry.line
      if (subtype === 'session_state_changed') word = String(state)
      if (subtype === 'background_tasks_changed' && Array.isArray(tasks)) {
        word = `tasks (${
          tasks
            .map((t) => t.task_type)
            .sort()
            .join(', ') || 'none'
        })`
      }
    }
    if (word && word !== words.at(-1)) words.push(word)
  }
  return words
}

export function stateDifference(
  fixture: StatusRecording,
  current: StatusRecording,
): string | undefined {
  const expected = stateWords(fixture).join(' → ')
  const observed = stateWords(current).join(' → ')
  if (expected !== observed) return `- fixture: ${expected}\n+ ${current.version}: ${observed}`
}

async function main(args: string[]) {
  const update = args.includes('--update')
  const names = args.filter((a) => a !== '--update')
  const selected = names.length
    ? names.map((name) => {
        const spec = scenarios.find((s) => s.name === name)
        if (!spec) throw new Error(`Choose a scenario: ${scenarios.map((s) => s.name).join(', ')}`)
        return spec
      })
    : scenarios
  const { capture } = await import('./capture')
  for (const spec of selected) {
    const path = fixturePath(spec.name)
    const expected = update ? undefined : JSON.parse(readFileSync(path, 'utf8'))
    console.log(`Recording ${spec.name}…`)
    const recording = await capture(spec)
    const words = stateWords(recording)
    if (!words.length) throw new Error('Claude returned no status reports')
    const difference = expected && stateDifference(expected, recording)
    if (difference) {
      console.log(difference)
      process.exitCode = 1
    } else {
      console.log(
        `${update ? 'Recorded' : 'Unchanged'} (${recording.version}): ${words.join(' → ')}`,
      )
    }
    if (update) {
      mkdirSync(fixtures, { recursive: true })
      writeFileSync(path, `${JSON.stringify(recording, null, 2)}\n`)
    }
  }
}

if (import.meta.main) await main(process.argv.slice(2))
