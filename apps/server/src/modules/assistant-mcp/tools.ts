/**
 * THE ASSISTANT MCP'S OWN TOOL REGISTRY, and what a tool sees of the call it serves (POD-9276).
 *
 * The public endpoint lists exactly the tools in {@link ASSISTANT_TOOLS} and nothing else. It
 * shares no registry with the internal `/mcp` (mcp-route.ts) or the issue tools (issue-mcp.ts),
 * so a tool added there can never appear here. A call naming any other tool is refused by the
 * MCP server ("Tool X not found").
 *
 * THE SEAM. The endpoint (route.ts) makes one {@link AssistantToolContext} per call, after it
 * checked the token, and runs the tool with it. Each tool family is a file of its own and
 * exports its tools; this file only names them.
 *
 * NOTHING OUTLIVES THE CALL. The context is made from the workspace the token names, held for
 * this request, in whichever `api` process serves it. A tool keeps no state of its own and
 * asks for no session object: `services` are the database services every process builds.
 *
 * Schemas are plain JSON Schema (wrapped with the SDK's `fromJsonSchema`), so this server never
 * imports the SDK's zod 4.
 */

import type { CallToolResult, JsonSchemaType, ToolAnnotations } from '@modelcontextprotocol/server'
import type {
  IssueDeckNode,
  IssueId,
  MachineId,
  RepoId,
  SessionId,
  SessionOffer,
} from '@podium/model'
import type { PendingInteractionWire } from '@podium/protocol'
import type { ApiServices } from '../../api-services'
import type { ConnectionCommandPrincipal } from '../../command-principal'
import type { TaskListingKeyset } from '../../store/issue-listings'
import type { FiledIssue } from '../../store/issues'
import type { AssistantConnectionRecord } from '../assistant-connections/service'
import type { Turn } from '../assistant-connections/turn'
import { SET_DEFAULTS_TOOL } from './defaults-tool'
import { LIST_OPTIONS_TOOL } from './list-options'
import { MERGE_TOOL } from './merge-tool'
import { REPLY_TOOL } from './reply-tool'
import { RESULT_TOOLS } from './result-tools'
import type { AssistantRunReads } from './run-control'
import { RUN_TOOLS } from './run-tools'
import { TASK_TOOLS } from './task-tools'
import { UPDATE_TOOL } from './update-tool'
import { WAIT_FOR_TASKS_TOOL } from './wait-tool'

export interface AssistantRepo {
  readonly repoId: RepoId | null
  readonly path: string
  readonly machineId: MachineId
}

/**
 * The few reads a tool needs that the issue commands do not carry. `tasks` and `filedIn` read
 * inside the connection's reach themselves: its repositories, and what it created. THE OTHERS
 * CHECK NO ACCESS: each is called only with ids a tool already reached through
 * {@link AssistantToolContext.issueCommand}, so the connection guard has decided them first.
 */
export interface AssistantReads {
  /**
   * The registered repositories the member may work in. Two machines can hold different ones at
   * one path, so a row names its machine.
   */
  repos(): Promise<readonly AssistantRepo[]>
  /** The open pending interactions of these sessions, as Podium holds them. */
  openInteractions(sessionIds: readonly SessionId[]): Promise<PendingInteractionWire[]>
  /**
   * The person's tasks in these repositories, bounded, the ones that need them first. A
   * repository the connection may not use is left out, and a connection that reaches only what it
   * started gets only that, whatever is asked for.
   */
  tasks(ask: AssistantTaskQuery): Promise<readonly AssistantTask[]>
  /** What this connection asked for in one repository, newest first: start_task's retry check. */
  filedIn(repoId: RepoId): Promise<readonly FiledIssue[]>
  /**
   * One pending interaction by id, open or not: `reply` checks that the ask belongs to a
   * session seated on the task before it answers.
   */
  interaction(id: string): Promise<PendingInteractionWire | null>
}

export interface AssistantTaskQuery {
  readonly repoIds: readonly RepoId[]
  /** Closed tasks instead of open ones, or both. */
  readonly closed: boolean | 'any'
  /** Only the tasks this connection started. */
  readonly mine: boolean
  readonly text?: string
  /** An ISO instant: only tasks on which something happened then or later. */
  readonly updatedSince?: string
  /** {@link AssistantTask.after} of the last task of the page before. */
  readonly after?: TaskListingKeyset
  readonly limit: number
}

/** What a task's asks are read from (`asksOf`): get_task has the report, the list its row. */
export interface AskSubject {
  readonly id: IssueId
  readonly stage: string
  readonly closedReason?: string | null
  readonly needsHuman?: boolean
  readonly humanQuestion?: string | null
  readonly humanQuestionOptions?: readonly string[] | null
  readonly humanQuestionAskedBy?: string | null
  readonly humanQuestionAskedAt?: string | null
  readonly sessions?: readonly { sessionId: SessionId; offer?: SessionOffer | null }[]
}

/** One task of the list, with its deck's word. */
export interface AssistantTask {
  readonly node: IssueDeckNode
  readonly repoId: RepoId | null
  readonly parentId: IssueId | null
  readonly closeReason: string | null
  readonly mine: boolean
  readonly draft: boolean
  readonly updatedAt: string
  /** The later of that and what its agents last did (`lastActivityOf`). */
  readonly lastActivityAt: string
  /** The process of its leading agent (`agentStateOf`); null without one. */
  readonly agentState: string | null
  /** What became of its agents' latest turn. */
  readonly turn: Turn | null
  /** Where its agents run, or else where it would: `online` is Podium's link to the machine. */
  readonly machines: readonly { readonly name: string; readonly online: boolean }[]
  readonly asking: AskSubject
  readonly after: TaskListingKeyset
}

/** What a tool sees of the call it serves. */
export interface AssistantToolContext {
  /** The connection's principal, resolved for this request. Never keep it. */
  readonly principal: ConnectionCommandPrincipal
  readonly connection: AssistantConnectionRecord
  /**
   * Run one issue command (router `issues`) as this connection, through the dispatcher every
   * transport uses. Throws what the dispatcher throws (a guard refusal, a validation error);
   * the endpoint turns it into an `isError` tool result (see {@link AssistantTool.run}).
   */
  issueCommand(proc: string, input: unknown): Promise<unknown>
  /** Name the task this call acted on, for the audit line. */
  noteTask(taskId: string): void
  /** Record a steering call's ask and result on the audit line (`reply`). */
  noteSteering(note: { ask?: string; result?: 'delivered' | 'already-answered' | 'refused' }): void
  /**
   * Where the web app shows this workspace (`https://app.example/w/<slug>`), for links: pass
   * it to `formatPodiumLink`.
   */
  readonly origin: string
  readonly reads: AssistantReads
  /** The task's agent as its rows hold it, and the change notices a wait hangs on (POD-9317). */
  readonly runs: AssistantRunReads
  /** Aborted when the caller is gone: a tool that waits ends then. */
  readonly signal: AbortSignal
  /** The longest a tool watches what came of its own act; tests shorten it. */
  readonly patienceMs?: number
  /**
   * The workspace's database services, for the paths `reply` takes as the member. They know
   * nothing of the connection: decide the write on the task with the connection's guard first.
   */
  readonly services: ApiServices
  /** Milliseconds since the epoch (tests move it). */
  now(): number
}

export interface AssistantTool {
  readonly name: string
  readonly title?: string
  readonly description: string
  /** JSON Schema of the arguments (an object schema). */
  readonly inputSchema: JsonSchemaType
  readonly outputSchema?: JsonSchemaType
  readonly annotations?: ToolAnnotations
  /**
   * A THROWN ERROR'S WORDS REACH THE ASSISTANT ONLY WHEN THEY WERE WRITTEN FOR A CALLER: a
   * `TRPCError` below 500, or an error branded with `CLIENT_REFUSAL` (client-refusal.ts), as the
   * issue refusals are. Brand a tool's own refusal the same way. Anything else is a fault: it is
   * logged, and the assistant reads one plain sentence. Repository paths in the words become
   * names, and the words stay on one line.
   */
  run(args: Record<string, unknown>, ctx: AssistantToolContext): Promise<CallToolResult>
}

/** The served registry, in the order `tools/list` shows it. */
export const ASSISTANT_TOOLS: readonly AssistantTool[] = [
  ...TASK_TOOLS,
  LIST_OPTIONS_TOOL,
  SET_DEFAULTS_TOOL,
  REPLY_TOOL,
  ...RUN_TOOLS,
  WAIT_FOR_TASKS_TOOL,
  ...RESULT_TOOLS,
  UPDATE_TOOL,
  MERGE_TOOL,
]
