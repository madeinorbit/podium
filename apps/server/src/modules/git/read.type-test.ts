import type { DaemonRpcService } from '../machines/rpc'

/** Compile-time witness: no read may use the repository-changing RPC. */
export function gitReadsAreQueries(rpc: DaemonRpcService): void {
  // @ts-expect-error status is a machine query
  void rpc.repoOp('status', '/repo')
  // @ts-expect-error lsFiles is a machine query
  void rpc.rootRepoOp('lsFiles', '/repo')
  // @ts-expect-error git panel history is a machine query
  void rpc.rootRepoOp('logPanel', '/repo')
}
