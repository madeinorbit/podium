import { asMachineId } from '@podium/model'
import { buildCorpus, type CorpusScale } from './corpus'

/** Screen fixtures run the corpus agents on a connected machine. The synthetic
 * corpus otherwise has no session-to-machine assignments. */
export function connectedCorpus(scale: CorpusScale) {
  const corpus = buildCorpus(scale)
  const host = asMachineId(corpus.machines[0]!.id)
  for (const session of corpus.sessions)
    if (session.status === 'live' || session.status === 'starting') session.machineId ??= host
  return corpus
}
