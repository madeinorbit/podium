/** The tools that show what an agent did (POD-9318), in the order tools/list shows them. */

import { READ_ARTIFACT_TOOL } from './artifact-tool'
import { GET_CHANGES_TOOL } from './changes-tool'
import { READ_MESSAGES_TOOL } from './messages-tool'
import type { AssistantTool } from './tools'

export const RESULT_TOOLS: readonly AssistantTool[] = [
  READ_MESSAGES_TOOL,
  GET_CHANGES_TOOL,
  READ_ARTIFACT_TOOL,
]
