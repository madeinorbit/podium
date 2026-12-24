import {
  type AccountCredentials,
  type HostedMove,
  keepMoveText,
  type MoveText,
  removeServerProfile,
  type ServerProfile,
  type ServerProfiles,
  singleServerProfile,
} from '@podium/client-core/accounts'
import {
  principalKeyPrefix,
  REPLICA_KEY_PREFIX,
  replicaNamespaceKey,
} from '@podium/client-core/replica'
import { openMobileEntityStore } from './mobile-entity-store'
import { mobileMetadataStorage } from './mobile-metadata-storage'
import { MOBILE_REPLICA_DB } from './replica-storage-constants'

export interface PhoneMove {
  profileId: string
  notice: HostedMove
  text: MoveText
}

/** A saved server this phone holds no sign-in for: it has no text to carry and nothing to retire. */
export interface PhoneMoveNotice {
  notice: HostedMove
  text?: undefined
}
export const textKey = (origin: string, workspaceId: string, memberId: string) =>
  'podium.mobile.move.' + JSON.stringify([origin, workspaceId, memberId])

// A phone that slept through the move never opens a runtime on the retired
// profile. Read only the saved composer and its pending sends before erasure.
export async function savedPhoneMove(
  profile: ServerProfile,
  notice: HostedMove,
): Promise<PhoneMove> {
  if (!profile.memberId || !profile.syncBoundaryId) throw new Error('Missing member')
  const principal = replicaNamespaceKey({
    memberId: profile.memberId,
    syncBoundaryId: profile.syncBoundaryId,
  })
  const key = principalKeyPrefix(REPLICA_KEY_PREFIX, principal) + '.uistate.v1'
  const state = JSON.parse((await mobileMetadataStorage().getItem(key)) ?? '{}')
  const drafts = Object.values<{ text: string }>(JSON.parse(state['podium.drafts.v1'] ?? '{}')).map(
    (row) => row.text,
  )
  return {
    profileId: profile.id,
    notice,
    text: keepMoveText(
      profile.memberId,
      notice.workspaceId,
      drafts,
      await readSavedPhoneOutbox(principal),
    ),
  }
}

// The replica port addresses one principal's pending writes directly. No
// workspace entities, sessions or transcripts need to be hydrated or scanned.
async function readSavedPhoneOutbox(principal: string) {
  const replica = await openMobileEntityStore(MOBILE_REPLICA_DB, () => {})
  try {
    if (replica.durability() !== 'durable') throw new Error('Cannot read the saved workspace')
    return await replica.viewFor(principal).outbox.read()
  } finally {
    replica.close()
  }
}

// Retire the entire old profile through the normal cleanup journal. The new
// profile has its own credential handle even if sign-in is interrupted.
export async function switchPhoneToCloud(
  move: PhoneMove,
  ports: {
    profiles: ServerProfiles
    credentials: AccountCredentials
    erasePrincipal: (principal: string) => Promise<void>
    newId: () => string
  },
) {
  const { notice, text } = move
  const state = await ports.profiles.loadServerProfiles()
  const profile = state.profiles.find((row) => row.id === move.profileId)
  if (
    !profile ||
    state.activeProfileId !== profile.id ||
    profile.httpOrigin !== notice.source ||
    profile.signedOut ||
    !profile.syncBoundaryId ||
    profile.memberId !== text.memberId ||
    profile.mode !== 'protected' ||
    !(await ports.credentials.get(profile.id))
  )
    throw new Error('The active sign-in changed.')
  await mobileMetadataStorage().setItem(
    textKey(notice.movedTo, notice.workspaceId, text.memberId),
    JSON.stringify(text),
  )
  const next = await removeServerProfile({ ...ports, profile })
  const target = {
    ...singleServerProfile(notice.movedTo, notice.workspaceId),
    id: ports.newId(),
    name: profile.name,
    pendingMoveFrom: notice.source,
  }
  const moved = { activeProfileId: target.id, profiles: [...next.profiles, target] }
  await ports.profiles.saveServerProfiles(moved)
  return moved
}
