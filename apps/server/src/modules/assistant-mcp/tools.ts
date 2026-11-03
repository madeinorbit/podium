/**
 * THE ASSISTANT MCP'S OWN TOOL REGISTRY (POD-6314, design §2.4, §4).
 *
 * The external surface lists exactly the tools in {@link ASSISTANT_TOOLS} and
 * nothing else: it shares no registry with the internal `/mcp` (the superagent
 * tool belt, modules/superagent/tools.ts) or the issue tools (issue-mcp.ts), so
 * adding a tool there can never expose it here. A call naming any other tool is
 * refused by the MCP server ("Tool X not found").
 *
 * The tools themselves arrive with POD-6315 (task tools) and POD-6316 (steering
 * reply). Each runs as the connection: its context carries the connection's
 * live principal and a helper that dispatches an issue command under it, over
 * the same dispatcher every transport uses, so the connection guard
 * (modules/assistant-connections/guard.ts) scopes every call.
 *
 * Schemas are plain JSON Schema (wrapped with the SDK's `fromJsonSchema`), so
 * this server never imports the SDK's zod 4.
 */

import type { CallToolResult, JsonSchemaType, ToolAnnotations } from '@modelcontextprotocol/server'
import type { ConnectionCommandPrincipal } from '../../command-principal'
import type { AssistantConnectionRecord } from '../assistant-connections/service'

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

/** The production registry. Empty until POD-6315/POD-6316 add the V1 tools. */
export const ASSISTANT_TOOLS: readonly AssistantTool[] = []
