import type { IssueReport, SessionId } from '@podium/model'
import { issueDisplayRef } from '@podium/protocol'
import { TRPCError } from '@trpc/server'

const KNOWN_COMMANDS = new Set([
  'help',
  'issues',
  'stop',
  'sessions',
  'attach',
  'detach',
  'status',
  'wake',
])
const ISSUES_LIST_CAP = 15

export interface SlashCommand {
  command: string
  args: string[]
  /** The arguments as typed. `args` is lowercased, which a session ref
   *  (`POD-12-A`) does not survive. */
  rawArgs: string[]
}

/** Parse a Telegram slash command. Returns null for plain text or unknown `/foo`. */
export function parseSlashCommand(text: string): SlashCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const m = /^\/([a-zA-Z0-9_]+)(?:@\S*)?(?:\s+(.*))?$/s.exec(trimmed)
  if (!m) return null
  const command = m[1]!.toLowerCase()
  if (!KNOWN_COMMANDS.has(command)) return null
  const rest = m[2]?.trim()
  const rawArgs = rest ? rest.split(/\s+/) : []
  return { command, args: rawArgs.map((a) => a.toLowerCase()), rawArgs }
}

function boardVisible(issue: IssueReport): boolean {
  return !issue.draft && !issue.archived && !issue.deletedAt && issue.audience !== 'agent'
}

function isOpen(issue: IssueReport): boolean {
  return issue.stage !== 'done' && !issue.closedReason
}

function formatIssueLine(issue: IssueReport): string {
  const ref = issueDisplayRef(issue)
  const stage = issue.stage.replace(/_/g, ' ')
  return `• ${ref} ${issue.title} (${stage})`
}

/** Active board issues: open, human-facing, grouped by stage priority. */
export function formatActiveIssues(issues: IssueReport[]): string {
  const open = issues.filter((i) => boardVisible(i) && isOpen(i))
  const stageRank: Record<string, number> = {
    in_progress: 0,
    review: 1,
    planning: 2,
    backlog: 3,
    proposed: 4, // unapproved proposals sort below real work
    done: 5,
  }
  open.sort((a, b) => {
    const sa = stageRank[a.stage] ?? 9
    const sb = stageRank[b.stage] ?? 9
    if (sa !== sb) return sa - sb
    return b.updatedAt.localeCompare(a.updatedAt)
  })
  const lines = open.slice(0, ISSUES_LIST_CAP).map(formatIssueLine)
  if (lines.length === 0) return 'No active issues.'
  const more = open.length > ISSUES_LIST_CAP ? `\n…and ${open.length - ISSUES_LIST_CAP} more` : ''
  return `Active issues:\n${lines.join('\n')}${more}`
}

/** Recently updated board issues (any stage). */
export function formatRecentIssues(issues: IssueReport[]): string {
  const recent = issues
    .filter(boardVisible)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, ISSUES_LIST_CAP)
  const lines = recent.map(formatIssueLine)
  if (lines.length === 0) return 'No recent issues.'
  return `Recent issues:\n${lines.join('\n')}`
}

/** Ready-to-start issues (unblocked, not deferred). */
export function formatReadyIssues(issues: IssueReport[]): string {
  const ready = issues
    .filter((i) => boardVisible(i) && isOpen(i) && i.ready)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, ISSUES_LIST_CAP)
  const lines = ready.map(formatIssueLine)
  if (lines.length === 0) return 'No ready issues.'
  return `Ready issues:\n${lines.join('\n')}`
}

export function formatIssues(issues: IssueReport[], mode: string | undefined): string {
  switch (mode) {
    case 'recent':
      return formatRecentIssues(issues)
    case 'ready':
      return formatReadyIssues(issues)
    case 'active':
    case undefined:
      return formatActiveIssues(issues)
    default:
      return 'Usage: /issues [active|recent|ready]'
  }
}

/** Telegram `callback_data` for an issue open button (≤64 bytes). */

/** Parse `issueCallbackData` — returns the issue id or undefined. */

/** Telegram `callback_data` for a session attach button (≤64 bytes: a uuid fits). */
export function sessionCallbackData(sessionId: SessionId): string {
  return `s:${sessionId}`
}

/** Parse `sessionCallbackData` — returns the session id or undefined. */
export function parseSessionCallbackData(data: string): string | undefined {
  const m = /^s:([a-zA-Z0-9_-]+)$/.exec(data)
  return m?.[1]
}

/** Active/recent/ready issue list with one inline open button per row. */

/** Pick the agent session whose btw thread should back an issue topic. */

export const TELEGRAM_COMMANDS = [
  { command: 'help', description: 'List available commands' },
  { command: 'issues', description: 'Active or recent issues' },
  { command: 'sessions', description: 'Your running sessions, to attach this chat' },
  { command: 'attach', description: 'Attach this chat to one of your sessions' },
  { command: 'detach', description: 'Disconnect this chat from its session' },
  { command: 'status', description: 'Where messages in this chat go' },
  { command: 'wake', description: 'Resume the attached session when parked' },
  { command: 'stop', description: 'Interrupt the running turn' },
] as const

/** Register the bot command menu via Telegram setMyCommands. */
export async function registerTelegramCommands(botToken: string): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${botToken.trim()}/setMyCommands`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commands: TELEGRAM_COMMANDS }),
  })
  const parsed = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string }
  if (res.ok && parsed.ok === true) return
  const description =
    typeof parsed.description === 'string' ? parsed.description : `HTTP ${res.status}`
  throw new TRPCError({ code: 'BAD_REQUEST', message: description })
}

export const HELP_TEXT = `Podium Telegram commands:
/help — this message
/issues [active|recent|ready] — issue list (default: active)
/sessions — your running sessions, with buttons to attach this chat
/attach <session> — attach this chat to one of your sessions (id, short id or ref like POD-12-A)
/detach — disconnect this chat from its session
/status — where messages in this chat go
/wake — resume the attached session when it is parked
/stop — interrupt the attached session's running turn

Messages go to the attached session. Use /attach or /sessions to choose one.
Each chat and each forum topic has its own attachment.`
