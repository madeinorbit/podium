/**
 * Per-harness presentation copy shared by browser-safe clients: maker and
 * sign-in labels, the suggested onboarding set, and session posture copy.
 * Vendor wording lives under adapters/ so clients never restate harness names.
 */
import type { AgentKind, BuiltinHarnessKind } from '@podium/model'

const MAKER: Readonly<Partial<Record<BuiltinHarnessKind, string>>> = {
  'claude-code': 'Anthropic',
  codex: 'OpenAI',
  grok: 'xAI',
  antigravity: 'Google',
}

const SIGN_IN_WITH: Readonly<Partial<Record<BuiltinHarnessKind, string>>> = {
  'claude-code': 'Claude',
  codex: 'ChatGPT',
  grok: 'xAI',
  cursor: 'Cursor',
  antigravity: 'Google',
}

/** General-purpose harnesses onboarding ticks when they can be installed here. */
export const HARNESS_SUGGESTED_KINDS: readonly BuiltinHarnessKind[] = [
  'claude-code',
  'codex',
  'opencode',
]

/** Who makes each harness, for the line beside its name. */
export function harnessMaker(kind: BuiltinHarnessKind): string | undefined {
  return MAKER[kind]
}

/** Whose account a harness's own browser sign-in uses. */
export function harnessSignInWith(kind: BuiltinHarnessKind): string | undefined {
  return SIGN_IN_WITH[kind]
}

/** Explain a session's autonomy requirement when the harness cannot ask first. */
export function harnessAutonomyNotice(agentKind: string, label: string): string {
  return agentKind === 'pi'
    ? 'Pi edits files and runs commands without asking for approval. If you need approval prompts, choose another agent in the new-task box.'
    : `${label}'s permissions could not be set as requested. Check its own permission controls before continuing.`
}

const ASK = 'Asks before file edits and commands unless your rules already allow them.'
const EDITS = 'Edits files without asking; commands may still need your approval.'
const REVIEW = 'Reviews tool requests automatically and may refuse actions it considers unsafe.'
const BYPASS = 'Edits files and runs commands without permission prompts.'
const PLAN = 'Reads and plans without changing your files or running commands that change them.'
const DENY = 'Refuses actions that need approval instead of asking you.'

/** Native mode names are agent-specific: "auto" is not the same promise everywhere. */
const MODE_HELP: Readonly<Partial<Record<AgentKind, Readonly<Record<string, string>>>>> = {
  'claude-code': {
    default: ASK,
    manual: ASK,
    acceptEdits: EDITS,
    auto: REVIEW,
    bypassPermissions: BYPASS,
    plan: PLAN,
    dontAsk: DENY,
  },
  codex: {
    'on-request': 'Can edit within its allowed folders; asks you before running beyond its limits.',
    'auto-review': 'Automatically reviews requests to run beyond its limits and may refuse them.',
    never: 'Never asks for approval; actions outside its allowed access are refused.',
  },
  grok: {
    default: ASK,
    acceptEdits: EDITS,
    auto: REVIEW,
    dontAsk: DENY,
    bypassPermissions: BYPASS,
    plan: PLAN,
  },
  opencode: {
    ask: ASK,
    auto: 'Runs file edits and commands without asking unless your permission rules block them.',
  },
  cursor: {
    allowlist: 'Asks before actions that are not on your allowed list.',
    'auto-review': REVIEW,
    plan: PLAN,
    ask: 'Answers questions without making changes to your files.',
  },
  antigravity: {
    default: ASK,
    auto: 'Reviews actions automatically while keeping them within its restricted environment.',
    'accept-edits': EDITS,
    'always-proceed': BYPASS,
    plan: PLAN,
  },
}

const MODE_ACTION: Readonly<Partial<Record<AgentKind, string>>> = {
  'claude-code': "Use Shift+Tab in Claude Code's terminal to change permissions.",
  codex: "Use /permissions in Codex's terminal to change permissions.",
  grok: "Use Grok's permission controls in the terminal to change permissions.",
  opencode: "Change OpenCode's permission settings before starting a new session.",
  cursor: "Change Cursor's permission settings before starting a new session.",
  antigravity: "Change Antigravity's permission settings before starting a new session.",
}

/** The meaning of a harness-native permission mode, when known. */
export function harnessModeMeaning(agentKind: string, mode: string): string | undefined {
  const modes = Object.hasOwn(MODE_HELP, agentKind) ? MODE_HELP[agentKind as AgentKind] : undefined
  return modes && Object.hasOwn(modes, mode) ? modes[mode] : undefined
}

/** The exact route to a harness's own permission control. */
export function harnessModeAction(agentKind: string): string | undefined {
  return Object.hasOwn(MODE_ACTION, agentKind) ? MODE_ACTION[agentKind as AgentKind] : undefined
}

const AGENT_HELP: Readonly<Record<AgentKind, string>> = {
  'claude-code':
    'Claude Code handles the conversation, file changes and command approvals for this task.',
  codex: 'Codex runs the task with file access limited by its permission settings.',
  grok: 'Grok handles the conversation, file changes and command approvals for this task.',
  opencode: 'OpenCode runs the task with models from the provider you select.',
  cursor: 'Cursor runs the task using its own tools and permission rules.',
  pi: 'Pi runs the task without asking before file edits or commands.',
  antigravity: 'Antigravity runs the task using its own tools and permission rules.',
  shell: 'A terminal lets you run commands yourself, without an AI agent.',
}

/** One line on what an agent does, before the session starts. */
export function harnessAgentHelp(agentKind: string): string | undefined {
  return Object.hasOwn(AGENT_HELP, agentKind) ? AGENT_HELP[agentKind as AgentKind] : undefined
}
