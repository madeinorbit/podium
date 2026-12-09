/**
 * The server's shipping frames. A job runs for up to its validation limit (an hour), so neither
 * a job nor a repair patch is awaited here: the control loop reads its next frame at once
 * (POD-8119). The answer goes out on the link that is current when the work settles; an answer
 * dropped while the link is down is fine, the journal holds the result and the next start reads it.
 */
import { createLogger } from '@podium/logger'
import type { ControlMessage } from '@podium/protocol/daemon'
import type { ControlHandlers } from './context'

const log = createLogger('daemon:shipping')

export const shippingHandlers: Pick<
  ControlHandlers,
  'shippingJobRequest' | 'shippingEvidenceRequest' | 'shippingRepairApplyRequest'
> = {
  shippingJobRequest: (ctx, msg: Extract<ControlMessage, { type: 'shippingJobRequest' }>) => {
    void ctx.shipping.handle(msg).then(
      (result) => ctx.send({ type: 'shippingJobResult', requestId: msg.requestId, ...result }),
      (err) => log.warn('shipping job failed', { err, jobId: msg.jobId, action: msg.action }),
    )
  },
  shippingEvidenceRequest: (
    ctx,
    msg: Extract<ControlMessage, { type: 'shippingEvidenceRequest' }>,
  ) => {
    const content = ctx.shipping.readEvidence(msg.authority, msg.artifactRef, msg.maxBytes)
    ctx.send({
      type: 'shippingEvidenceResult',
      requestId: msg.requestId,
      artifactRef: msg.artifactRef,
      ok: content !== null,
      ...(content !== null
        ? { content }
        : { error: 'shipping evidence authority did not match a retained artifact' }),
    })
  },
  shippingRepairApplyRequest: (
    ctx,
    msg: Extract<ControlMessage, { type: 'shippingRepairApplyRequest' }>,
  ) => {
    void ctx.shipping.applyPatch(msg).then(
      (result) =>
        ctx.send({
          type: 'shippingRepairApplyResult',
          requestId: msg.requestId,
          ...result,
        }),
      (err) => log.warn('shipping repair patch failed', { err, repairRef: msg.repairRef }),
    )
  },
}
