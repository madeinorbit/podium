/** Enroll through the machine fixture; the API keeps no live registry. */
import type { startCoreTestCluster } from './core-test-cluster'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

export async function enrollCoreTestMachine(cluster: Cluster, index: number) {
  const { code } = (await cluster.session(index, { op: 'pairingCode' })) as { code: string }
  return await cluster.pairDaemon(index, code)
}
