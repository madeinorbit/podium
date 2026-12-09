import { createLogger } from '@podium/logger'
import { asUserId } from '@podium/model'
import { composedLedgerOf } from '../../composed-ledger'
import { pushTelegramText } from '../../notify'
import type { SessionStore } from '../../store'
import { saveSystemIssueNotice } from '../../system-notices'
import { readIssue } from '../issues/issue-reader'
import { issueCreator } from '../issues/service/creation'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { NotificationDelivery, type NotificationPushers } from '../notify/delivery'
import { DEFAULT_NOTIFICATION_PUSHERS } from '../notify/service'
import { MACHINE_DIAGNOSTIC_JOB } from './diagnostic-job-ref'
import { type MachineDiagnosticRouterDeps, routeMachineDiagnostic } from './diagnostics'

const log = createLogger('server:machine-diagnostics')

/** The relay's diagnostic dependencies, built from rows alone in the background worker. */
export function machineDiagnosticRouterDeps(
  store: SessionStore,
  pushers: NotificationPushers = DEFAULT_NOTIFICATION_PUSHERS,
): MachineDiagnosticRouterDeps {
  const ledger = composedLedgerOf(store)
  if (!ledger) throw new Error('machine diagnostics require the workspace ledger')
  const creator = issueCreator(store)
  return {
    recipients: async (machineId) => {
      const owner = await store.machines.custodian(machineId)
      return [
        ...(owner ? [asUserId(owner)] : []),
        ...(await store.users.list())
          .filter((user) => user.role === 'admin')
          .map((user) => asUserId(user.id)),
      ]
    },
    repoPath: async (machineId) =>
      (await store.repos.listRepoPaths(machineId))[0] ?? (await store.repos.listRepoPaths())[0],
    issueExists: async (id) => (await readIssue(store.issues, id)) !== null,
    createIssue: async (input) =>
      await creator.create(ledger.writes.system('issues.server'), input),
    sendMail: async (issueId, body) =>
      await saveSystemIssueNotice(
        store,
        ledger.writes.system('messages.server'),
        'machine-diagnostic',
        issueId,
        body,
      ),
    notify: async (ownerUserId, notice) => {
      const settings = await store.settings.getSettingsFor(ownerUserId)
      const botToken = await store.secrets.getOrEmpty('notifications.telegramBotToken')
      const bindings = botToken.trim() ? await store.telegramBindings.listForUser(ownerUserId) : []
      const chatId = bindings.length === 1 ? bindings[0]?.chatId : undefined
      const delivery = new NotificationDelivery(
        {
          getSettings: () => settings,
          telegramBotToken: () => botToken,
          telegramRouteAvailable: () => chatId !== undefined,
          requestTelegram: async (input) => {
            if (chatId) await pushTelegramText({ botToken, chatId }, input.text)
          },
        },
        pushers,
      )
      await delivery.notifyExternal(notice, ownerUserId)
    },
    warn: (message) => log.warn(message),
  }
}

export function defineMachineDiagnosticJob(
  registry: JobKinds,
  options: {
    readonly deps?: (store: SessionStore) => MachineDiagnosticRouterDeps
    readonly holdMs?: number
  } = {},
) {
  return registry.define({
    ...MACHINE_DIAGNOSTIC_JOB,
    maxItems: 1,
    ...(options.holdMs === undefined ? {} : { holdMs: options.holdMs }),
    run: async (ctx) => {
      if (!ctx.store) throw new Error('a machine diagnostic requires a workspace')
      await routeMachineDiagnostic(
        { machineId: ctx.payload.machineId, ...ctx.payload.diagnostic },
        (options.deps ?? machineDiagnosticRouterDeps)(ctx.store),
      )
      // All effects precede the finish. A second run finds each deterministic issue and skips it.
      return await ctx.commit(async () => {}, 'done')
    },
  })
}

export const machineDiagnosticJob = defineMachineDiagnosticJob(jobKinds)
