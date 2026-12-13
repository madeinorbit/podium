import { describe, expect, it } from 'vitest'
import {
  ALL_ISSUE_STAGES,
  type IssueStage,
  isIssueStage,
  isReadyIssueStage,
} from './issue-vocabulary'

type Exact<T, U> = [T] extends [U] ? ([U] extends [T] ? true : never) : never

const _readyStaysNarrow: Exact<Parameters<typeof isReadyIssueStage>[0], IssueStage> = true
void _readyStaysNarrow

describe('issue stage vocabulary', () => {
  it('narrows stored strings onto the durable stage union', () => {
    expect(ALL_ISSUE_STAGES.every(isIssueStage)).toBe(true)
    expect(isIssueStage('review')).toBe(true)
    expect(isIssueStage('bogus')).toBe(false)
    expect(isIssueStage(undefined)).toBe(false)
  })

  it('keeps proposals out of ready queues', () => {
    expect(isReadyIssueStage('proposed')).toBe(false)
    expect(isReadyIssueStage('review')).toBe(true)
    expect(isReadyIssueStage('in_progress')).toBe(true)
  })
})
