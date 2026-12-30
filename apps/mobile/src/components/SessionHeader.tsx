import type { MobxPool } from '@podium/client-graph'
import type { SessionId } from '@podium/model'
import { type ComponentProps, useCallback } from 'react'
import { useMobilePoolProjection } from '../client/mobile-pool'
import { Screen } from './Screen'

/** Only the visible session holds the detail key. Fall back to provenance between calls. */
export function SessionHeader({
  sessionId,
  ...props
}: ComponentProps<typeof Screen> & { sessionId: SessionId }) {
  const detail = useMobilePoolProjection(
    useCallback((pool: MobxPool) => pool.sessionObject(sessionId).agentDetailText, [sessionId]),
    undefined,
  )
  return <Screen {...props} subtitle={detail ?? props.subtitle} />
}
