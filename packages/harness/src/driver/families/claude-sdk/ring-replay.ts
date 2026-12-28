/**
 * WHAT AN ENGINE SAID WHILE NO DAEMON WAS ATTACHED (POD-9262).
 *
 * A daemon update leaves the CLI running under podium-host, whose ring keeps
 * its output. The next daemon reads the ring from its start: everything up to
 * the attach is the past, which only answers one question here (has the turn
 * that was open ended meanwhile?), and what follows is the live stream.
 */

import type { EngineAttachment } from '../engine-supervision.js'

interface RingLine {
  text: string
  /** The seq of the byte after the line's newline. */
  end: bigint
}

export interface RingReplay {
  /** The whole lines that ended before `seq`, once all of them were read. */
  past(seq: bigint): Promise<string[]>
  /** Where the live lines go once {@link start} ran. */
  onLine(handler: (line: string) => void): () => void
  /** Deliver `first`, then every line after the past, in order. */
  start(first: readonly string[]): void
}

/** Reads `attachment` from now on. Call it before the attachment connects. */
export function replayRing(attachment: EngineAttachment): RingReplay {
  let partial = Buffer.alloc(0)
  let end: bigint | undefined
  let lines: RingLine[] = []
  let started = false
  let handler: ((line: string) => void) | undefined
  const waiting = new Set<() => void>()

  const flush = (): void => {
    if (!started) return
    for (const line of lines.splice(0)) handler?.(line.text)
  }

  attachment.connection.onData((seq, data) => {
    // Bytes the ring dropped took the rest of this line with them.
    partial = seq === end ? Buffer.concat([partial, data]) : Buffer.from(data)
    end = seq + BigInt(data.length)
    const begin = end - BigInt(partial.length)
    let from = 0
    for (let at = partial.indexOf(10); at >= 0; at = partial.indexOf(10, from)) {
      const text = partial.toString('utf8', from, at)
      from = at + 1
      if (text.trim()) lines.push({ text, end: begin + BigInt(from) })
    }
    partial = partial.subarray(from)
    for (const wake of [...waiting]) wake()
    flush()
  })

  return {
    async past(seq) {
      await new Promise<void>((resolve) => {
        const check = (): void => {
          if (seq > 0n && (end === undefined || end < seq)) return
          waiting.delete(check)
          resolve()
        }
        waiting.add(check)
        check()
      })
      const before = lines.filter((line) => line.end <= seq)
      lines = lines.filter((line) => line.end > seq)
      return before.map((line) => line.text)
    },
    onLine(cb) {
      handler = cb
      return () => {
        if (handler === cb) handler = undefined
      }
    },
    start(first) {
      for (const line of first) handler?.(line)
      started = true
      flush()
    },
  }
}

/** Where a turn stood when the past ended. */
export interface TurnInPast {
  /** The `result` line that ended it, when it had ended. */
  result?: string
  /** User lines the CLI holds and has not started, lower case. */
  queued: string[]
  /** The CLI's requests nobody has answered: it waits for each of them. */
  unanswered: string[]
}

type PastLine = {
  type?: unknown
  command_uuid?: unknown
  state?: unknown
  request_id?: unknown
  request?: { tool_use_id?: unknown }
  response?: { request_id?: unknown }
  message?: { content?: unknown }
}

/**
 * Where the turn that the line `opener` opened stood at the end of `lines`.
 *
 * The CLI runs one turn at a time, and a line it still holds when a `result`
 * arrives becomes its next turn (POD-7707), so only a `result` with nothing
 * held and nothing started after it is the end. The opener is never held
 * behind another turn: it went out because none was running.
 *
 * The CLI does not ask an open question again on a new handshake, but under
 * `--replay-user-messages` it echoes each answer it gets (both measured on
 * 2.1.358). So a request without its echo is one it still waits for. A tool
 * that has returned settles its question too, whatever was echoed.
 */
export function turnInPast(lines: readonly string[], opener: string): TurnInPast {
  const own = opener.toLowerCase()
  const queued = new Set<string>()
  const waiting = new Map<unknown, { text: string; toolUseId: unknown }>()
  let result: string | undefined
  for (const text of lines) {
    if (!/"(command_lifecycle|result|tool_result|control_[a-z_]+)"/.test(text)) continue
    let line: PastLine
    try {
      line = JSON.parse(text)
    } catch {
      continue // the ring began in the middle of this line, or it is not the CLI's
    }
    switch (line.type) {
      case 'result':
        result = queued.size === 0 ? text : undefined
        break
      case 'control_request':
        waiting.set(line.request_id, { text, toolUseId: line.request?.tool_use_id })
        break
      case 'control_cancel_request':
        waiting.delete(line.request_id)
        break
      case 'control_response':
        waiting.delete(line.response?.request_id)
        break
      case 'user':
        for (const block of Array.isArray(line.message?.content) ? line.message.content : []) {
          if (block?.type !== 'tool_result') continue
          for (const [id, asked] of waiting) {
            if (asked.toolUseId === block.tool_use_id) waiting.delete(id)
          }
        }
        break
      case 'command_lifecycle': {
        if (typeof line.command_uuid !== 'string') break
        const uuid = line.command_uuid.toLowerCase()
        if (line.state === 'queued' && uuid !== own) queued.add(uuid)
        else queued.delete(uuid)
        if (line.state === 'started' || (line.state === 'queued' && uuid === own)) {
          result = undefined
        }
        break
      }
    }
  }
  return {
    ...(result !== undefined ? { result } : {}),
    queued: [...queued],
    unanswered: [...waiting.values()].map((asked) => asked.text),
  }
}

/**
 * Whether the CLI is at work although no turn of ours is open (POD-9322).
 *
 * A `result` ends the turn, not the work: a command or subagent started in the background runs
 * on, and when one ends the CLI opens a turn of its own to tell the model (measured on 2.1.358).
 * `background_tasks_changed` always carries the whole list, so the last one is what runs now. A
 * run of the CLI's own begins with an `init` or a message and ends with a `result`; a message
 * that names a parent tool call is a subagent's, whose task is on that list.
 *
 * `output` starts wherever the ring does. A task announced before that and still running is not
 * seen, as a terminal session's background command is not.
 */
export function worksBeyondTurn(output: Buffer): boolean {
  let tasks = 0
  let running = false
  for (const text of output.toString('utf8').split('\n')) {
    if (!/"(background_tasks_changed|init|assistant|stream_event|result)"/.test(text)) continue
    let line: {
      type?: unknown
      subtype?: unknown
      tasks?: unknown
      parent_tool_use_id?: unknown
    }
    try {
      line = JSON.parse(text)
    } catch {
      continue // the ring began in the middle of this line, or it is not the CLI's
    }
    if (line.type === 'system' && line.subtype === 'background_tasks_changed') {
      tasks = Array.isArray(line.tasks) ? line.tasks.length : 0
    } else if (line.parent_tool_use_id) {
      // A subagent's own message.
    } else if (line.type === 'result') {
      running = false
    } else if (
      line.type === 'assistant' ||
      line.type === 'stream_event' ||
      (line.type === 'system' && line.subtype === 'init')
    ) {
      running = true
    }
  }
  return running || tasks > 0
}
