/**
 * A NEW SANDBOX HAS THE WORK OF A DELETED ONE (POD-9333): one comment on each of its tasks says
 * from when the work is, and what is not in it. A person who reads "it works again" must not have
 * to guess that a file was left out. The comment is kept up to date, never repeated.
 */
import { isIssueClosed, type MachineId } from '@podium/model'
import { systemPrincipal } from '../../command-principal'
import type { SandboxSaveRow } from '../../store/sandbox-saves'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { commandEndedContext } from '../machine-commands'
import { SANDBOX_RETURN_TOLD } from './return-told-refs'
import { factsOf, saveProblemOf } from './saves'

const AUTHOR = 'cloud-sandbox'

/** What a person reads when the work is back. `undefined`: nothing was saved, nothing to say. */
export function returnText(saves: readonly SandboxSaveRow[]): string | undefined {
  const work = saves.filter((save) => save.kind === 'work')
  if (work.length === 0) return undefined
  const from = new Date(Math.min(...work.map((save) => save.savedAt)))
  const at = `${from.toISOString().slice(0, 16).replace('T', ' ')} UTC`
  const commits = work.reduce((sum, save) => sum + (factsOf(save).commits ?? 0), 0)
  const files = work.reduce((sum, save) => sum + (factsOf(save).files ?? 0), 0)
  const what =
    commits + files === 0
      ? 'Everything was pushed before.'
      : `It has ${commits} commit${commits === 1 ? '' : 's'} that ${commits === 1 ? 'was' : 'were'} not pushed and ${files} file${files === 1 ? '' : 's'} not committed.`
  const problem = saveProblemOf(work)
  return `The sandbox was deleted, so a new one was made with the work saved on ${at}. ${what}${problem ? ` ${problem}` : ''}`
}

export function defineReturnToldJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...SANDBOX_RETURN_TOLD,
    maxItems: 1,
    retry: { limit: 10, baseMs: 5_000, maxMs: 10 * 60_000 },
    run: async (ctx) => {
      const store = ctx.store
      const services = await ctx.services?.()
      if (!store || !services) throw new Error(`${ctx.kind} requires the workspace's api services`)
      const machineId = ctx.key as MachineId
      return await ctx.commit(async () => {
        const text = returnText(await store.sandboxSaves.ofMachine(machineId))
        if (!text) return
        const { writes } = commandEndedContext(store).ledger
        for (const issue of await store.issues.placedOn(machineId)) {
          if (issue.archived || isIssueClosed(issue)) continue
          await services.issues.commentsMail.keepComment(
            writes.system('issues.server'),
            issue.id,
            `cmt_sandbox-return-${issue.id}`,
            `system:${AUTHOR}`,
            text,
            systemPrincipal(store.workspaceId, AUTHOR),
          )
        }
      }, 'done')
    },
  })
}

export const SANDBOX_RETURN_TOLD_JOB = defineReturnToldJob()
