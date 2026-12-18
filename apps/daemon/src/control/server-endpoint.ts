import { asMachineId } from '@podium/model'
import { DAEMON_WIRE_VERSION } from '@podium/protocol'
import type { ControlHandlers, DaemonContext } from './context'

async function probe(
  ctx: DaemonContext,
  msg: Parameters<ControlHandlers['serverEndpointProbeRequest']>[1],
): Promise<void> {
  try {
    // A move to Podium Cloud names the oldest daemon it serves (POD-9041): one below it
    // refuses here, before anything is held, with a plain reason.
    if (msg.minDaemonWireVersion !== undefined && DAEMON_WIRE_VERSION < msg.minDaemonWireVersion) {
      throw new Error(
        `this machine's Podium speaks daemon wire version ${DAEMON_WIRE_VERSION}; the new server needs ${msg.minDaemonWireVersion} or later. Update this machine first.`,
      )
    }
    await ctx.probeServerTransferCandidate({
      transferId: msg.transferId,
      ...(msg.manifestDigest ? { manifestDigest: msg.manifestDigest } : {}),
      publicUrl: msg.publicUrl,
      reachabilityToken: msg.reachabilityToken,
      ...(msg.targetMachineId ? { targetMachineId: asMachineId(msg.targetMachineId) } : {}),
      ...(msg.workspaceId ? { workspaceId: msg.workspaceId } : {}),
    })
    ctx.send({
      type: 'serverEndpointResult',
      requestId: msg.requestId,
      transferId: msg.transferId,
      operation: 'probe',
      ok: true,
      publicUrl: msg.publicUrl,
    })
    // The acknowledgement is already on the old authenticated socket. Everything
    // produced after it is held until either abort resumes this authority or commit
    // authenticates and switches to the promoted authority.
    ctx.quiesceServerEndpoint(msg.transferId)
  } catch (error) {
    ctx.send({
      type: 'serverEndpointResult',
      requestId: msg.requestId,
      transferId: msg.transferId,
      operation: 'probe',
      ok: false,
      publicUrl: msg.publicUrl,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function commit(
  ctx: DaemonContext,
  msg: Parameters<ControlHandlers['serverEndpointCommitRequest']>[1],
): Promise<void> {
  try {
    await ctx.prepareServerEndpointCommit(msg.transferId, msg.publicUrl, msg.workspaceId)
    ctx.send({
      type: 'serverEndpointResult',
      requestId: msg.requestId,
      transferId: msg.transferId,
      operation: 'commit',
      ok: true,
      publicUrl: msg.publicUrl,
    })
    setTimeout(() => ctx.activateServerEndpoint(msg.transferId), 0)
  } catch (error) {
    ctx.send({
      type: 'serverEndpointResult',
      requestId: msg.requestId,
      transferId: msg.transferId,
      operation: 'commit',
      ok: false,
      publicUrl: msg.publicUrl,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Release the hold and go on with the old server. Never after a commit (POD-8122): a daemon
 * that wrote the new server's URL and has not yet left this link answers "already committed",
 * naming the URL, and stays committed. The old server reads that answer as "this machine left".
 */
function resume(
  ctx: DaemonContext,
  msg: Parameters<ControlHandlers['serverEndpointResumeRequest']>[1],
): void {
  const committed = ctx.committedServerEndpoint()
  if (committed) {
    ctx.send({
      type: 'serverEndpointResult',
      requestId: msg.requestId,
      transferId: msg.transferId,
      operation: 'resume',
      ok: false,
      publicUrl: committed,
      error: `already committed to ${committed}; not resumed`,
    })
    return
  }
  ctx.send({
    type: 'serverEndpointResult',
    requestId: msg.requestId,
    transferId: msg.transferId,
    operation: 'resume',
    ok: true,
  })
  ctx.resumeServerEndpoint(msg.transferId)
}

export const serverEndpointHandlers: Pick<
  ControlHandlers,
  'serverEndpointProbeRequest' | 'serverEndpointCommitRequest' | 'serverEndpointResumeRequest'
> = {
  serverEndpointProbeRequest: (ctx, msg) => void probe(ctx, msg),
  serverEndpointCommitRequest: (ctx, msg) => void commit(ctx, msg),
  serverEndpointResumeRequest: resume,
}
