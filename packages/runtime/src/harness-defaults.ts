import type { HarnessAgent } from '@podium/model'

/** Harnesses used by the bounded shipping router's evaluation corpus. */
export const SHIPWRIGHT_EVAL_SUPPORTED_HARNESS: HarnessAgent = 'claude-code'
export const SHIPWRIGHT_EVAL_UNSUPPORTED_HARNESS: HarnessAgent = 'grok'
