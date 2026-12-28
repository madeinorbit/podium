import { useRequestClient } from '@podium/client-core/react'
import { RequestAnswer } from '@podium/client-graph/request-answer'
import type { AssistantConnectionId, Attribution } from '@podium/model/browser'
import { useEffect, useMemo } from 'react'
import type { Trpc } from '@/app/trpc'
import { assistantConnectionOf } from './issue-provenance'

/**
 * What the outside assistant that created a task is called (POD-9279), e.g. `ChatGPT`. The stamped
 * pair names it by connection id only, and a connection belongs to one member while every member
 * reads the task, so the name is asked of the server when such a task is open. Undefined for
 * every other creator, and until (or unless) the server answers.
 */
export function useAssistantName(createdBy: Attribution | undefined): string | undefined {
  const trpc = useRequestClient<Trpc>() as Trpc | undefined
  const id = createdBy && assistantConnectionOf(createdBy.actor)
  const request = useMemo(() => new RequestAnswer<AssistantName>(), [])
  useEffect(() => {
    if (!id || !trpc) return
    void request.load(
      async () => ({
        id,
        name: (await trpc.assistantConnections.names.query({ ids: [id] }))[0]?.name,
      }),
      true,
    )
    return () => request.close()
  }, [id, request, trpc])
  return request.answer?.id === id ? request.answer?.name : undefined
}

interface AssistantName {
  readonly id: AssistantConnectionId
  readonly name: string | undefined
}
