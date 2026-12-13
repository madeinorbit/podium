import { searchMachineFiles } from '@podium/client-core/file-search'
import { RequestAnswer } from '@podium/client-graph/request-answer'
import { lazy } from '@podium/mobx-helpers'
import type { MachineId } from '@podium/model'
import { action, compareShallow, runInAction } from 'mobx'
import type { Trpc } from '@/app/trpc'
import { fileMentions } from './at-mention/mention-sources'

export class FileMentionView extends RequestAnswer<string[]> {
  constructor(private readonly trpc: Pick<Trpc, 'machineQueries'>) {
    super()
  }
  @action async search(input: {
    root: string
    query: string
    limit: number
    machineId?: MachineId
  }): Promise<void> {
    await this.load(async () => (await searchMachineFiles(this.trpc, input)).paths)
    runInAction(() => {
      if (this.error) this.answer = []
    })
  }
  @lazy({ equals: compareShallow }) get options() {
    return fileMentions(this.answer ?? [])
  }
}
