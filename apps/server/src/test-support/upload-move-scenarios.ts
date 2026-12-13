/** Row-only API triggers: no session, residency or machine link is used by a move request. */
import { asArtifactId, asIssueId, asUserId } from '@podium/model'
import type { SessionRegistry } from '../live/relay'
import { IssueRefusal } from '../modules/issues/service/refusal'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { recordUploadClaim } from './upload-row'

const ISSUE = asIssueId('iss_upload_move_process')
const NAME = 'upload-move.txt'

async function upload(registry: SessionRegistry) {
  const row = (await registry.sessionStore.pendingUploads.page('', 20)).find(
    (row) => row.filename === NAME,
  )
  if (!row) throw new Error('upload move fixture is missing')
  return row
}

function scenario(race: boolean): EffectOnceScenario {
  return {
    seed: async (registry, { machineId }) => {
      const owner = await registry.sessionStore.users.earliestAdmin()
      if (!owner) throw new Error('upload move needs an administrator')
      await registry.sessionStore.repos.addRepo('/upload-move', machineId)
      await registry.services.issues.crud.create(
        registry.services.issues.reports.store.serverWriter,
        {
          id: ISSUE,
          repoPath: '/upload-move',
          title: 'Upload move',
          startNow: false,
          draft: true,
        },
      )
      const row = await registry.services.pendingUploads.put({
        ownerUserId: asUserId(owner.id),
        filename: NAME,
        mediaType: 'text/plain',
        bytes: new Uint8Array([1, 2, 3]),
      })
      // An old interrupted claim is at rest in the row, without a panel entry. Either direction
      // can be requested first; the job, never either API process, performs its storage work.
      if (race)
        await recordUploadClaim(registry.sessionStore.pendingUploads, row.id, {
          issueId: ISSUE,
          artifactId: asArtifactId('upload-process'),
        })
    },
    trigger: async (registry) => {
      const row = await upload(registry)
      const started = performance.now()
      if (race && process.env.PODIUM_TEST_UPLOAD_RELEASE === '1')
        return {
          released: await registry.services.issues.crud.panelChatUploadRelease(ISSUE),
          elapsedMs: performance.now() - started,
        }
      try {
        await registry.services.issues.crud.panelChatUploadsClaim(
          registry.services.issues.reports.store.serverWriter,
          ISSUE,
          [{ uploadId: row.id, ownerUserId: row.ownerUserId }],
        )
        return { claimed: true, elapsedMs: performance.now() - started }
      } catch (error) {
        if (!(error instanceof IssueRefusal)) throw error
        return { refused: error.message, elapsedMs: performance.now() - started }
      }
    },
    count: async (registry) => {
      const row = await upload(registry)
      if (row.move) return 0
      const panel = await registry.sessionStore.issues.panel.read(ISSUE)
      const entry = panel.artifacts.find((entry) => entry.chatUploadId === row.id)
      const pending = await registry.services.pendingUploads.bytes(row)
      if (!row.claimed) return race && !entry && pending?.length === 3 ? 1 : 0
      if (
        !entry?.artifactId ||
        entry.artifactId !== row.claimed.artifactId ||
        panel.artifacts.length !== 1 ||
        pending
      )
        return 0
      const stored = await registry.services.issueArtifacts.readStream(
        ISSUE,
        entry.artifactId,
        row.entry,
      )
      if (!stored) return 0
      const bytes = new Uint8Array(await new Response(stored.body).arrayBuffer())
      return bytes.length === 3 ? 1 : 0
    },
  }
}

export const UPLOAD_MOVE_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  'files.upload-move-two-claims': scenario(false),
  'files.upload-move-race': scenario(true),
}
