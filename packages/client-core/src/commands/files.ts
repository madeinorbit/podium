import type { FileReadAnswer, GitReadOp } from '@podium/protocol'
import type { PodiumClientApi } from '../api'
import {
  askMachine,
  isMachineQueryError,
  MachineQueryError,
  machineQueryReasonText,
} from '../machine-queries'
import type { FileScope } from '../values'
import type { CommandDeps } from './context'
import { reportCommandFailure } from './failures'
import type { FilesCommands } from './files-types'

export function createFilesCommands<TApi extends PodiumClientApi>(
  rt: CommandDeps<TApi>,
  report: (error: unknown) => void,
): FilesCommands<TApi> {
  const api = rt.api
  const target = (scope: FileScope) => {
    const machine =
      scope.kind === 'worktree'
        ? (scope.machineId ?? rt.fileMachine?.(scope))
        : rt.fileMachine?.(scope)
    if (machine === undefined)
      throw new MachineQueryError(
        'forbidden',
        'The machine for this file is unavailable. Open its session or checkout and try again.',
      )
    return machine
  }
  const askFile = async <T>(
    machine: ReturnType<typeof target>,
    ask: () => Promise<T>,
    tooLarge: string,
  ): Promise<T> => {
    try {
      return await ask()
    } catch (error) {
      if (!isMachineQueryError(error)) throw error
      throw new MachineQueryError(
        error.reason,
        machineQueryReasonText(error, rt.machineName?.(machine) ?? machine, { tooLarge }) ??
          error.message,
      )
    }
  }

  const gitRead = async (
    op: GitReadOp,
    input: {
      machineId?: import('@podium/model').MachineId
      root: string
      path?: string
      sha?: string
    },
  ) => {
    const machine = target({
      kind: 'worktree',
      root: input.root,
      ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
    })
    const { MACHINE_QUERY_KINDS, GIT_READ_TOO_LARGE } = await import('@podium/protocol')
    const args = {
      ...(input.path === undefined ? {} : { path: input.path }),
      ...(input.sha === undefined ? {} : { sha: input.sha }),
    }
    return await askFile(
      machine,
      () =>
        askMachine(api, MACHINE_QUERY_KINDS.gitRead, machine, {
          op,
          cwd: input.root,
          ...(Object.keys(args).length ? { args } : {}),
        }),
      GIT_READ_TOO_LARGE,
    )
  }

  const commands: FilesCommands<TApi> = {
    read: async (scope: FileScope, path: string): Promise<FileReadAnswer> => {
      if (scope.kind === 'artifact')
        return (await api.files.read.query({
          issueId: scope.issueId,
          artifactId: scope.artifactId,
          path,
        })) as FileReadAnswer
      const machine = target(scope)
      // File schemas belong to this request, not the always-loaded client root.
      const { MACHINE_QUERY_KINDS, FILE_READ_TOO_LARGE } = await import('@podium/protocol')
      return await askFile(
        machine,
        () =>
          askMachine(
            api,
            MACHINE_QUERY_KINDS.fileRead,
            machine,
            scope.kind === 'session'
              ? { sessionId: scope.sessionId, path }
              : { root: scope.root, path },
          ),
        FILE_READ_TOO_LARGE,
      )
    },
    list: async (args) => {
      const machine = target({ kind: 'worktree', ...args })
      const { MACHINE_QUERY_KINDS } = await import('@podium/protocol')
      return await askFile(
        machine,
        () =>
          askMachine(api, MACHINE_QUERY_KINDS.fileList, machine, {
            root: args.root,
            ...(args.path !== undefined ? { path: args.path } : {}),
          }),
        'The folder listing is too large to show.',
      )
    },
    status: (args) => gitRead('statusProbe', args),
    log: (args) => gitRead('logPanel', args),
    diff: (args) => gitRead('diffFile', args),
    write: ((args: { scope: FileScope; path: string; content: string; baseHash?: string }) => {
      if (args.scope.kind === 'artifact')
        return Promise.reject(new Error('artifact snapshots are read-only'))
      return args.scope.kind === 'session'
        ? api.files.write.mutate({
            sessionId: args.scope.sessionId,
            path: args.path,
            content: args.content,
            baseHash: args.baseHash,
          })
        : api.files.write.mutate({
            machineId: args.scope.machineId,
            root: args.scope.root,
            path: args.path,
            content: args.content,
            baseHash: args.baseHash,
          })
    }) as FilesCommands<TApi>['write'],
    commitFiles: (args) => gitRead('commitFiles', args),
    commitDiffFile: (args) => gitRead('commitDiffFile', args),
  }
  return {
    read: reportCommandFailure(commands.read, report),
    list: reportCommandFailure(commands.list, report),
    status: reportCommandFailure(commands.status, report),
    log: reportCommandFailure(commands.log, report),
    diff: reportCommandFailure(commands.diff, report),
    write: reportCommandFailure(commands.write, report),
    commitFiles: reportCommandFailure(commands.commitFiles, report),
    commitDiffFile: reportCommandFailure(commands.commitDiffFile, report),
  }
}
