import type { ArtifactId, IssueId } from '@podium/model'
import type { PendingUploadsRepository } from '../store/pending-uploads'

/** Seed row-only states for repository, audit and pre-migration recovery fixtures. No bytes move. */
export async function recordUploadClaim(
  repo: PendingUploadsRepository,
  id: string,
  claimed: { issueId: IssueId; artifactId: ArtifactId },
) {
  if (await repo.beginClaim(id, claimed.issueId, claimed.artifactId))
    await repo.finishClaim(id, claimed.issueId, claimed.artifactId)
  return (await repo.get(id))?.claimed
}

export async function recordUploadReturn(
  repo: PendingUploadsRepository,
  id: string,
  issueId: IssueId,
) {
  const row = await repo.get(id)
  if (row?.claimed?.issueId !== issueId) return
  if (await repo.beginRelease(id, issueId, row.claimed.artifactId))
    await repo.finishRelease(id, issueId, row.claimed.artifactId)
}
