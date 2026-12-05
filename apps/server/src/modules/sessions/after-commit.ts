import { createLogger, describeError } from '@podium/logger'
import { afterCommit, spanOpen } from '../../store/executor/executor'
import { outsideWriteProvenance } from '../../write-provenance'

const log = createLogger('server:headless')

export type AfterCommitStep = () => void | Promise<void>

export async function afterCommitOrNow(step: AfterCommitStep, label: string): Promise<void> {
  if (!spanOpen()) {
    await step()
    return
  }
  afterCommit(async () => {
    try {
      await outsideWriteProvenance(step)
    } catch (error) {
      log.warn('headless: after-commit work failed', { label, error: describeError(error) })
    }
  }, label)
}
