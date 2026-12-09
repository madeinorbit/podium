import type { BuiltinHarnessKind } from '@podium/model'
import type { HarnessInstallAction } from '@podium/protocol'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { ControlHandlers, DaemonContext } from '../control/context'
import { registerQueryKind } from '../machine-queries/kinds'

async function run(
  ctx: DaemonContext,
  msg: { requestId: string; harness: BuiltinHarnessKind; confirmedConversations?: string[] },
  action: HarnessInstallAction,
  type:
    | 'harnessHomeRemoveResult'
    | 'harnessInstallResult'
    | 'harnessCheckResult'
    | 'harnessBackResult'
    | 'harnessPauseResult'
    | 'harnessResumeResult'
    | 'harnessTakeSettingsResult'
    | 'harnessRemoveChangesResult'
    | 'harnessRemoveResult'
    | 'harnessCancelInstallResult',
) {
  const result = ctx.harnessInstalls
    ? await ctx.harnessInstalls.run(action, msg.harness, msg.confirmedConversations)
    : { ok: false, error: 'This machine cannot manage harness installs. Update its Podium daemon.' }
  ctx.send({ type, requestId: msg.requestId, ...result })
}

export const installHandlers: Pick<
  ControlHandlers,
  | 'harnessHomeRemoveRequest'
  | 'harnessInstallRequest'
  | 'harnessCheckRequest'
  | 'harnessBackRequest'
  | 'harnessPauseRequest'
  | 'harnessResumeRequest'
  | 'harnessTakeSettingsRequest'
  | 'harnessRemoveChangesRequest'
  | 'harnessRemoveRequest'
  | 'harnessCancelInstallRequest'
> = {
  harnessHomeRemoveRequest: (ctx, msg) => {
    void run(ctx, msg, 'remove-home', 'harnessHomeRemoveResult')
  },
  harnessInstallRequest: (ctx, msg) => {
    void run(ctx, msg, 'install', 'harnessInstallResult')
  },
  harnessCheckRequest: (ctx, msg) => {
    void run(ctx, msg, 'check', 'harnessCheckResult')
  },
  harnessBackRequest: (ctx, msg) => {
    void run(ctx, msg, 'back', 'harnessBackResult')
  },
  harnessPauseRequest: (ctx, msg) => {
    void run(ctx, msg, 'pause', 'harnessPauseResult')
  },
  harnessResumeRequest: (ctx, msg) => {
    void run(ctx, msg, 'resume', 'harnessResumeResult')
  },
  harnessTakeSettingsRequest: (ctx, msg) => {
    void run(ctx, msg, 'take-settings', 'harnessTakeSettingsResult')
  },
  harnessRemoveChangesRequest: (ctx, msg) => {
    void run(ctx, msg, 'remove-changes', 'harnessRemoveChangesResult')
  },
  harnessRemoveRequest: (ctx, msg) => {
    void run(ctx, msg, 'remove', 'harnessRemoveResult')
  },
  harnessCancelInstallRequest: (ctx, msg) => {
    void run(ctx, msg, 'cancel-install', 'harnessCancelInstallResult')
  },
}

registerQueryKind(MACHINE_QUERY_KINDS.harnessHomeInfo, async (request, ctx) =>
  ctx.harnessInstalls
    ? await ctx.harnessInstalls.run('home-info', request.harness)
    : {
        ok: false,
        error: 'This machine cannot manage harness installs. Update its Podium daemon.',
      },
)
registerQueryKind(MACHINE_QUERY_KINDS.harnessChanges, async (request, ctx) =>
  ctx.harnessInstalls
    ? await ctx.harnessInstalls.run('changes', request.harness)
    : {
        ok: false,
        error: 'This machine cannot manage harness installs. Update its Podium daemon.',
      },
)
