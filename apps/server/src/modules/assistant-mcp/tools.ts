/**
 * THE ASSISTANT MCP'S OWN TOOL REGISTRY (POD-6314, design §2.4, §4).
 *
 * The external surface lists exactly the tools in {@link ASSISTANT_TOOLS} and
 * nothing else: it shares no registry with the internal `/mcp` (the superagent
 * tool belt, modules/superagent/tools.ts) or the issue tools (issue-mcp.ts), so
 * adding a tool there can never expose it here. A call naming any other tool is
 * refused by the MCP server ("Tool X not found").
 *
 * The task tools are in task-tools.ts (POD-6315); the steering `reply` is in
 * reply-tool.ts (POD-6316). Each runs as the connection: its context carries the connection's
 * live principal and a helper that dispatches an issue command under it, over
 * the same dispatcher every transport uses, so the connection guard
 * (modules/assistant-connections/guard.ts) scopes every call.
 *
 * Schemas are plain JSON Schema (wrapped with the SDK's `fromJsonSchema`), so
 * this server never imports the SDK's zod 4.
 */

import type { CallToolResult, JsonSchemaType, ToolAnnotations } from '@modelcontextprotocol/server'
import type { SessionId } from '@podium/model'
import type { PendingInteractionWire } from '@podium/protocol'
import type { ConnectionCommandPrincipal } from '../../command-principal'
import type { AssistantConnectionRecord } from '../assistant-connections/service'
import { REPLY_TOOL } from './reply-tool'
import type { AssistantSteering } from './steering'
import { TASK_TOOLS } from './task-tools'

/**
 * The few reads a tool needs that the issue commands do not carry (POD-6315).
 * Each is called only with ids a tool already reached through
 * {@link AssistantToolContext.issueCommand}, so the connection guard has
 * scoped them first; none of them lists anything board-wide by issue.
 */
export interface AssistantReads {
  /** The repos registered in Podium: the repos a member can use. */
  repoPaths(): Promise<readonly string[]>
  /** The open pending interactions of these sessions, as Podium holds them. */
  openInteractions(sessionIds: readonly SessionId[]): Promise<PendingInteractionWire[]>
  /**
   * Who created this issue (`createdByActor`, e.g. `connection:<id>`). The
   * issue reports leave provenance out; start_task's retry check needs it.
   */
  createdBy(issueId: string): Promise<string | null>
  /**
   * One pending interaction by id, open or not (POD-6316): reply checks that
   * the ask belongs to a session seated on the task before answering it.
   */
  interaction(id: string): Promise<PendingInteractionWire | null>
  /**
   * Why nothing can answer this interaction, or `null` when something can
   * (POD-6338): the interaction aggregate's own predicate, the one its answer
   * reads before the claim (`InteractionService.answerRefusal`).
   */
  answerRefusal(
    row: PendingInteractionWire,
  ): Promise<{ reason: 'not-yet-supported'; detail: string } | null>
}

/** What a tool sees of the call it serves. */
export interface AssistantToolContext {
  /** The connection's principal, resolved live for this request. */
  readonly principal: ConnectionCommandPrincipal
  readonly connection: AssistantConnectionRecord
  /**
   * Run one issue command (router `issues`) as this connection. Throws what
   * the dispatcher throws (a guard refusal, a validation error); the MCP server
   * turns a thrown error into an `isError` tool result.
   */
  issueCommand(proc: string, input: unknown): Promise<unknown>
  /** Name the task this call acted on, for the audit line. */
  noteTask(taskId: string): void
  /** Record a steering call's ask and result on the audit line (`reply`). */
  noteSteering(note: { ask?: string; result?: 'delivered' | 'already-answered' | 'refused' }): void
  /** This server's public origin, for links into Podium. */
  readonly origin: string
  readonly reads: AssistantReads
  /**
   * The person's own steering paths (steering.ts), run as the connection's
   * member. Only `reply` uses it, and only after the guard admitted the task.
   */
  readonly steering: AssistantSteering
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
  run(args: Record<string, unknown>, ctx: AssistantToolContext): Promise<CallToolResult>
}

/** The production registry: the task tools (POD-6315) and steering (POD-6316). */
export const ASSISTANT_TOOLS: readonly AssistantTool[] = [...TASK_TOOLS, REPLY_TOOL]
