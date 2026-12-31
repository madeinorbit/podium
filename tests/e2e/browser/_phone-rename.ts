import type { Request, Route } from '@playwright/test'

/**
 * A rename as the phone sends it: a record edit with a title, on `sync.submit`.
 * Several commands can share one request, so every reader here takes them all.
 */
export interface SubmittedCommand {
  readonly command: string
  readonly input: { readonly patch?: { readonly title?: string; readonly readAt?: string } }
}

export const SYNC_SUBMIT = /\/trpc\/[^?]*sync\.submit/

export function submittedCommands(request: Request): SubmittedCommand[] {
  if (!SYNC_SUBMIT.test(request.url())) return []
  const input = request.postDataJSON() ?? {}
  return typeof input.command === 'string' ? [input] : Object.values(input)

}

/** Whether every command of this request renames something. */
export const isRename = (request: Request): boolean => {
  const commands = submittedCommands(request)
  return commands.length > 0 && commands.every((command) => command.input?.patch?.title)
}

/** Answers a rename as a server that will never take it. */
export async function refuseRename(
  route: Route,
  kind: 'conflict' | 'unauthorized' = 'conflict',
): Promise<void> {
  const answer = {
    result: {
      data: {
        outcome: 'rejected',
        refusal: { kind, message: 'Synthetic refusal' },
      },
    },
  }
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(submittedCommands(route.request()).map(() => answer)),
  })
}
