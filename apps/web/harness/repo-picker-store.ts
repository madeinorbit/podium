/**
 * THE ADD-REPOSITORY PICKER, WITH NO SERVER (POD-6869).
 *
 * `vite.repo-picker-harness.config.ts` points the picker's settings access and
 * settings readers here. `machineQueries.ask` answers `dir.browse` with one fixed folder listing and
 * `github.list` one signed-in GitHub CLI, so both sources render as a
 * connected machine shows them. `?refuse=<reason>` makes the listing a refusal instead.
 */
import type { Dispatch, SetStateAction } from 'react'
import { useState } from 'react'

const home = '/home/ada'

/** `?refuse=<reason>` answers every listing with that refusal, so the picker shows its sentence. */
const REFUSALS: Record<string, string> = {
  'machine-offline': 'laptop has no daemon connected.',
  timeout: 'laptop did not answer in 20 s.',
  failed: "ENOENT: no such file or directory, scandir '/home/ada/src'",
  forbidden: "you do not have access to browse directories on machine 'laptop'",
}
const refuse = new URLSearchParams(location.search).get('refuse')

const browse = async ({ request }: { request: { path?: string } }) =>
  refuse !== null && refuse in REFUSALS
    ? { ok: false as const, reason: refuse, message: REFUSALS[refuse] }
    : listing(request)

const listing = (request: { path?: string }) => ({
  ok: true as const,
  answer: {
    path: request.path ?? `${home}/src`,
    homePath: home,
    parentPath: home,
    entries: [
      { name: 'atlas', path: `${home}/src/atlas`, isRepo: true },
      { name: 'notes', path: `${home}/src/notes` },
      { name: 'podium', path: `${home}/src/podium`, isRepo: true },
    ],
  },
})

const githubList = async () => ({
  status: { state: 'ready', login: 'ada' },
  repositories: [
    {
      nameWithOwner: 'ada/atlas',
      description: 'Maps and routing',
      isPrivate: false,
      url: 'https://github.com/ada/atlas',
      pushedAt: '2026-11-10T09:00:00.000Z',
    },
  ],
})

const trpc = {
  machineQueries: {
    ask: {
      query: async (input: { kind: string; request: { path?: string } }) =>
        input.kind === 'github.list'
          ? refuse !== null && refuse in REFUSALS
            ? { ok: false as const, reason: refuse, message: REFUSALS[refuse] }
            : { ok: true as const, answer: await githubList() }
          : browse(input),
    },
  },
}

export const useSettingsTrpc = () => trpc as never
export const useSettingsClient = () => ({ trpc, uiState: null }) as never

export function useSettingsDraft<T>(
  _key: string,
  parse: (raw: string | null) => T,
): [T, Dispatch<SetStateAction<T>>] {
  return useState(() => parse(null))
}
