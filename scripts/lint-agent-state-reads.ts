/** Only the state predicates interpret the harness phase. Every remaining reader
 * belongs to a migration task. Delete its entry with the last read (POD-9461). */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

type Inventory = Readonly<
  Record<string, readonly [count: number, owner: 'POD-9450' | 'POD-9453' | 'POD-9454']>
>
export const remaining: Inventory = {
  'apps/mobile/src/components/AgentOutcomeHaptics.tsx': [1, 'POD-9450'],
  'apps/mobile/src/components/InboxSessionRow.tsx': [3, 'POD-9450'],
  'apps/mobile/src/components/SessionConversation.tsx': [1, 'POD-9450'],
  'apps/mobile/src/screens/SessionScreen.tsx': [1, 'POD-9450'],
  'apps/web/harness/ask-anything-entry.tsx': [1, 'POD-9450'],
  'apps/web/src/app/flight-deck-waterfall.ts': [2, 'POD-9450'],
  'apps/web/src/app/waterfall-activity.ts': [1, 'POD-9450'],
  'apps/web/src/app/waterfall-view.ts': [2, 'POD-9450'],
  'apps/web/src/features/chat/TranscriptFeed.tsx': [3, 'POD-9450'],
  'apps/web/src/features/chat/ask-anything-tip.tsx': [2, 'POD-9450'],
  'apps/web/src/features/chat/chat-view-model.ts': [1, 'POD-9450'],
  'apps/web/src/features/terminal/lifecycle-actions.ts': [3, 'POD-9450'],
  'apps/web/src/lib/session-context-menu.ts': [3, 'POD-9450'],
  'packages/client-core/src/conversation/model.ts': [3, 'POD-9450'],
  'packages/client-core/src/conversation/sends.ts': [10, 'POD-9450'],
  'packages/client-core/src/sound/notification-sounds.ts': [3, 'POD-9450'],
  'packages/client-core/src/values/ask-question.ts': [1, 'POD-9450'],
  'packages/client-graph/src/cost-refresh.ts': [2, 'POD-9450'],
  'packages/client-graph/src/models.ts': [3, 'POD-9450'],
  'packages/client-graph/src/pool.ts': [2, 'POD-9450'],
  'apps/cli/src/agent-cli.ts': [4, 'POD-9453'],
  'apps/cli/src/session-cli.ts': [4, 'POD-9453'],
  'apps/server/src/issue-util.ts': [1, 'POD-9453'],
  'apps/server/src/live/relay.ts': [6, 'POD-9453'],
  'apps/server/src/modules/assistant-mcp/reply-tool.ts': [1, 'POD-9453'],
  'apps/server/src/modules/assistant-mcp/run-control.ts': [3, 'POD-9453'],
  'apps/server/src/modules/assistant-mcp/start-options.ts': [1, 'POD-9453'],
  'apps/server/src/modules/cloud/observe.ts': [1, 'POD-9453'],
  'apps/server/src/modules/concertmaster/attention.ts': [2, 'POD-9453'],
  'apps/server/src/modules/credentials/health.ts': [4, 'POD-9453'],
  'apps/server/src/modules/issues/service/assistant.ts': [1, 'POD-9453'],
  'apps/server/src/modules/sessions/activity-history.ts': [6, 'POD-9453'],
  'apps/server/src/modules/sessions/command-ctx-rows.ts': [1, 'POD-9453'],
  'apps/server/src/modules/sessions/daemon-lifecycle.ts': [13, 'POD-9453'],
  'apps/server/src/modules/sessions/inbox.ts': [4, 'POD-9453'],
  'apps/server/src/modules/sessions/read-toolkit.ts': [4, 'POD-9453'],
  'apps/server/src/modules/sessions/session-meta-ops.ts': [1, 'POD-9453'],
  'apps/server/src/modules/sessions/session-teardown.ts': [3, 'POD-9453'],
  'apps/server/src/modules/sessions/settings-refresh.ts': [1, 'POD-9453'],
  'apps/server/src/sync/collection-sql.ts': [2, 'POD-9453'],
  'packages/issue-client/src/commands.ts': [3, 'POD-9453'],
  'packages/model/src/entities/agent-state.ts': [5, 'POD-9453'],
  'packages/model/src/entities/session.ts': [6, 'POD-9453'],
  'packages/model/src/projections/session-read.ts': [1, 'POD-9453'],
  'packages/model/src/records/declarations.ts': [2, 'POD-9453'],
  'apps/server/src/auto-continue.ts': [1, 'POD-9454'],
  'apps/server/src/modules/assistant-connections/notify-event.ts': [1, 'POD-9454'],
  'apps/server/src/modules/assistant-connections/turn.ts': [5, 'POD-9454'],
  'apps/server/src/modules/interactions/answer-delivery.ts': [2, 'POD-9454'],
  'apps/server/src/modules/interactions/native-menu-delivery.ts': [1, 'POD-9454'],
  'apps/server/src/modules/interactions/service.ts': [9, 'POD-9454'],
  'apps/server/src/modules/interactions/synthesis.ts': [3, 'POD-9454'],
  'apps/server/src/modules/messages/handlers/ask.ts': [2, 'POD-9454'],
  'apps/server/src/modules/messages/handlers/await-agent.ts': [10, 'POD-9454'],
  'apps/server/src/modules/notify/attention-push-job.ts': [1, 'POD-9454'],
  'apps/server/src/modules/notify/mail-job.ts': [1, 'POD-9454'],
  'apps/server/src/modules/notify/service.ts': [3, 'POD-9454'],
  'apps/server/src/notify.ts': [7, 'POD-9454'],
  'apps/server/src/steward.ts': [17, 'POD-9454'],
}

const rawWords = new Set([
  'working',
  'idle',
  'unknown',
  'ended',
  'needs_user',
  'errored',
  'compacting',
])
const distinctive = new Set(['needs_user', 'errored', 'compacting'])
const outside =
  /^(?:packages\/model\/src\/predicates|apps\/daemon|packages\/harness)\/|(?:^|\/)(?:__tests__|tests?|test-support)\/|\.(?:test|spec)\./

function nameOf(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node)) return nameOf(node.argumentExpression)
  if (ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isParenthesizedExpression(node))
    return nameOf(node.expression)
  return undefined
}

/** Count a direct comparison once, at its operand. A subsequent comparison
 * through a local variable is another place that has to migrate. */
export function phaseReads(path: string, source: string): number[] {
  if (outside.test(path) || !/\b(?:phase|agentPhase)\b/.test(source)) return []
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const positions = new Set<number>()
  const mark = (node: ts.Node) => positions.add(node.getStart(file))
  const states = new Set(['agentState', 'compactingFrom'])
  const phases = new Set(['agentPhase'])
  const sessionSnapshot = /\bsnapshot\??\.(?:status|sessionId)\b/.test(source)
  const agentSource =
    /\b(?:AgentRuntimeState|AgentPhase|agentState|agentPhase|compacting|needs_user|errored|seatOf)\b/.test(
      source,
    )
  // Motion and UI transitions also use "working" and "idle". Their phase is
  // a display value. An explicit agentState access is always checked below.
  const presentation =
    /\b(?:MotionPhase|motionPhase|motionTiming|rowMotionPhase|useState<(?:Handoff)?Phase)\b/.test(
      source,
    )
  function isState(node: ts.Node): boolean {
    const name = nameOf(node)
    return (
      (name !== undefined && states.has(name)) ||
      (ts.isBinaryExpression(node) && (isState(node.left) || isState(node.right)))
    )
  }
  function isPhase(node: ts.Node) {
    const name = nameOf(node)
    return name === 'phase' || (name !== undefined && phases.has(name))
  }
  function compare(value: ts.Node, literal: ts.Node) {
    if (!ts.isStringLiteralLike(literal) || !rawWords.has(literal.text)) return
    if (distinctive.has(literal.text) && isPhase(value)) mark(value)
    else if (
      isPhase(value) &&
      (phases.has(nameOf(value)!) ||
        (ts.isIdentifier(value) && !presentation) ||
        ((ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) &&
          /^(?:agent|state|prev|next|runtime)$/.test(nameOf(value.expression) ?? '')) ||
        (agentSource && !presentation))
    )
      mark(value)
  }
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      const init = node.initializer
      if (ts.isIdentifier(node.name)) {
        if ((init && isState(init)) || /\bAgentRuntimeState\b/.test(node.type?.getText(file) ?? ''))
          states.add(node.name.text)
        if (
          (init && isPhase(init) && (!presentation || nameOf(init) === 'agentPhase')) ||
          /\bAgentPhase\b/.test(node.type?.getText(file) ?? '')
        )
          phases.add(node.name.text)
      }
    }
    if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      ts.isIdentifier(node.name)
    ) {
      const name = nameOf(node.propertyName ?? node.name)
      if (name === 'agentState') states.add(node.name.text)
      const owner = node.parent.parent
      if (
        name === 'agentPhase' ||
        (name === 'phase' &&
          ((ts.isVariableDeclaration(owner) && owner.initializer && isState(owner.initializer)) ||
            (ts.isBindingElement(owner) &&
              nameOf(owner.propertyName ?? owner.name) === 'agentState') ||
            (ts.isParameter(owner) && /AgentRuntimeState/.test(owner.type?.getText(file) ?? ''))))
      ) {
        mark(node)
        phases.add(node.name.text)
      }
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = nameOf(node)
      const receiver = nameOf(node.expression) ?? ''
      if (
        name === 'agentPhase' ||
        (name === 'phase' &&
          (isState(node.expression) ||
            /^(?:session|child|sample)$/.test(receiver) ||
            (sessionSnapshot && (receiver === 'snapshot' || receiver === 's')) ||
            (agentSource &&
              /^(?:agent|state|prev|next|previous|runtime|was|now|from|p|payload|s)$/.test(
                receiver,
              )) ||
            (agentSource &&
              !receiver &&
              node.expression.kind !== ts.SyntaxKind.ThisKeyword &&
              !presentation)))
      )
        mark(node)
    }
    if (ts.isStringLiteralLike(node) && /^agentState\.phase$/.test(node.text)) mark(node)
    if (
      ts.isBinaryExpression(node) &&
      [
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ].includes(node.operatorToken.kind)
    ) {
      compare(node.left, node.right)
      compare(node.right, node.left)
    }
    if (ts.isSwitchStatement(node)) {
      for (const clause of node.caseBlock.clauses)
        if (ts.isCaseClause(clause)) compare(node.expression, clause.expression)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return [...positions]
    .sort((a, b) => a - b)
    .map((pos) => file.getLineAndCharacterOfPosition(pos).line + 1)
}

export function findings(
  files: Iterable<[string, string]>,
  inventory: Inventory = remaining,
): string[] {
  const missing = new Set(Object.keys(inventory))
  const errors: string[] = []
  for (const [path, source] of files) {
    missing.delete(path)
    const lines = phaseReads(path, source)
    const [count, owner] = inventory[path] ?? [0, undefined]
    if (lines.length === count) continue
    const location = lines.length > count ? lines[count] : 1
    errors.push(
      `${path}:${location}: found ${lines.length} agent phase reads, expected ${count}${owner ? ' (' + owner + ')' : ''}. ${lines.length < count ? 'Shrink the inventory.' : 'Read the standing instead.'}`,
    )
  }
  for (const path of missing)
    errors.push(`${path}:1: missing file, remove the entry for ${inventory[path]?.[1]}`)
  return errors
}

function* sources(): IterableIterator<[string, string]> {
  const root = fileURLToPath(new URL('../', import.meta.url))
  // Application sources and tooling. The archived browser test drivers in
  // docs/evidence and vendored editor skills are not repository runtime code.
  const paths = execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      'apps',
      'packages',
      'scripts',
      'tools',
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
  for (const path of paths.split('\0')) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || outside.test(path) || !existsSync(join(root, path)))
      continue
    yield [path, readFileSync(join(root, path), 'utf8')]
  }
}

export const checkTree = () => findings(sources())
if (import.meta.main) {
  const errors = checkTree()
  for (const error of errors) console.error(error)
  if (errors.length) process.exitCode = 1
}
