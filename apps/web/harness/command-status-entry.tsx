/**
 * The issue page's machine command strip (POD-8015), in every state a worktree removal shows,
 * the states of a file save (POD-8060) and of a repository clone (POD-8082), with the
 * declarations' real words. `?theme=light` draws the light theme.
 */
import {
  type AnyCommandStatus,
  type CommandStatusInput,
  commandStatusText,
  fileWriteStatus,
  repoCloneStatus,
  sessionParkStatus,
  worktreeFreeStatus,
} from '@podium/protocol/command-status'
import { createRoot } from 'react-dom/client'
import { DensityProvider } from '@/app/density'
import { ThemeProvider } from '@/app/theme'
import { CommandStatusStripView } from '@/features/issues/issue-page/CommandStatusStrip'
import {
  type CommandRecordLike,
  commandStripView,
} from '@/features/issues/issue-page/command-status-strip-view'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
const light = params.get('theme') === 'light'
/** `?only=Clone` draws only the scenes whose label starts with it. */
const only = params.get('only')
localStorage.setItem('podium.theme.mode', light ? 'light' : 'dark')
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.toggle('dark', !light)

const WORKTREE = '/home/dev/src/app/.worktrees/issue-412-search-index'
const CLOSED = {
  closed: true,
  deleted: false,
  worktreePath: WORKTREE,
  repoPath: '/home/dev/src/app',
}

const record = (
  id: string,
  input: Omit<CommandStatusInput, 'kind' | 'formatTime'>,
  flags: { inFlight: boolean; canCancel: boolean; cancelLabel?: string },
  view: AnyCommandStatus = worktreeFreeStatus,
): CommandRecordLike => ({
  id,
  kind: view.kind,
  ...flags,
  cancelling: input.cancelRequested && flags.inFlight,
  statusText: commandStatusText(view, {
    ...input,
    kind: view.kind,
    formatTime: () => '14:30',
  }),
})

const SCENES: { label: string; records: CommandRecordLike[]; closed?: boolean }[] = [
  {
    label: 'Park: the machine could not end the session’s process',
    closed: false,
    records: [
      record(
        'park-failed',
        {
          status: 'failed',
          cancelRequested: false,
          machineName: 'build-box',
          error: {
            code: 'failed',
            message: sessionParkStatus.failed!('its end was not confirmed').replace(
              '{machine}',
              'build-box',
            ),
          },
        },
        { inFlight: false, canCancel: false },
        sessionParkStatus,
      ),
    ],
  },
  {
    label: 'Park: the machine lost track of ending the process',
    closed: false,
    records: [
      record(
        'park-unknown',
        {
          status: 'unknown',
          cancelRequested: false,
          machineName: 'build-box',
          error: {
            code: 'daemon-history-replaced',
            message: sessionParkStatus.unknown!.replace('{machine}', 'build-box'),
          },
        },
        { inFlight: false, canCancel: false },
        sessionParkStatus,
      ),
    ],
  },
  {
    label: 'Waiting: the machine is offline',
    records: [
      record(
        'w',
        {
          status: 'pending',
          cancelRequested: false,
          machineOnline: false,
          machineName: 'build-box',
          deadline: '2026-12-09T14:30:00.000Z',
        },
        { inFlight: true, canCancel: true },
      ),
    ],
  },
  {
    label: 'Running on the machine',
    records: [
      record(
        'r',
        {
          status: 'running',
          cancelRequested: false,
          machineOnline: true,
          machineName: 'build-box',
        },
        { inFlight: true, canCancel: false },
      ),
    ],
  },
  {
    label: 'Failed: the worktree has changes',
    records: [
      record(
        'f',
        {
          status: 'failed',
          cancelRequested: false,
          error: { code: 'kept-dirty', message: '' },
          result: { outcome: 'kept-dirty', changes: [' M src/search/index.ts', '?? notes.md'] },
          machineName: 'build-box',
        },
        { inFlight: false, canCancel: false },
      ),
    ],
  },
  {
    label: 'Done',
    records: [
      record(
        'd',
        {
          status: 'succeeded',
          cancelRequested: false,
          result: { outcome: 'freed', branch: 'issue/412-search-index' },
          machineName: 'build-box',
        },
        { inFlight: false, canCancel: false },
      ),
    ],
    closed: false,
  },
  { label: 'Closed issue with a worktree, nothing asked yet', records: [] },
  {
    label: 'Save: saving on the machine',
    records: [
      record(
        'fs',
        {
          status: 'running',
          cancelRequested: false,
          machineOnline: true,
          machineName: 'build-box',
        },
        { inFlight: true, canCancel: false },
        fileWriteStatus,
      ),
    ],
    closed: false,
  },
  {
    label: 'Save: the machine is offline',
    records: [
      record(
        'fw',
        {
          status: 'pending',
          cancelRequested: false,
          machineOnline: false,
          machineName: 'build-box',
          deadline: '2026-12-09T14:30:00.000Z',
        },
        { inFlight: true, canCancel: true },
        fileWriteStatus,
      ),
    ],
    closed: false,
  },
  {
    label: 'Save: the machine went offline after it took the save',
    records: [
      record(
        'fa',
        {
          status: 'running',
          cancelRequested: false,
          machineOnline: false,
          machineName: 'build-box',
        },
        { inFlight: true, canCancel: true, cancelLabel: 'Stop waiting' },
        fileWriteStatus,
      ),
    ],
    closed: false,
  },
  {
    label: 'Save: the file changed on the machine',
    records: [
      record(
        'fc',
        {
          status: 'failed',
          cancelRequested: false,
          error: { code: 'conflict', message: '' },
          result: { baseHash: '1765290000000:2048' },
          machineName: 'build-box',
        },
        { inFlight: false, canCancel: false },
        fileWriteStatus,
      ),
    ],
    closed: false,
  },
  {
    label: 'Save: stopped waiting',
    records: [
      record(
        'fx',
        {
          status: 'unknown',
          cancelRequested: true,
          error: { code: 'abandoned', message: '' },
          machineName: 'build-box',
        },
        { inFlight: false, canCancel: false },
        fileWriteStatus,
      ),
    ],
    closed: false,
  },
  ...(
    [
      ['Clone: waiting for the machine (offline)', 'cw', 'pending', { machineOnline: false }, true],
      ['Clone: cloning on the machine', 'cr', 'running', { machineOnline: true }, true],
      [
        'Clone: done',
        'cd',
        'succeeded',
        { result: { path: '/home/dev/src/project', existed: false } },
        false,
      ],
      [
        'Clone: the GitHub CLI is not signed in',
        'cn',
        'failed',
        { error: { code: 'not-signed-in', message: '' } },
        false,
      ],
      [
        'Clone: git could not clone',
        'cg',
        'failed',
        {
          error: { code: 'clone', message: '' },
          result: {
            path: '/home/dev/src/project',
            output:
              "Cloning into '/home/dev/src/project'...\nfatal: repository 'https://example.test/acme/project.git/' not found",
          },
        },
        false,
      ],
      [
        'Clone: the folder holds something else',
        'ce',
        'failed',
        { error: { code: 'exists', message: '' }, result: { path: '/home/dev/src/project' } },
        false,
      ],
      [
        'Clone: past 30 minutes',
        'ct',
        'failed',
        { error: { code: 'timed-out', message: '' } },
        false,
      ],
      [
        'Clone: the machine restarted during the clone',
        'ci',
        'failed',
        { error: { code: 'interrupted', message: '' } },
        false,
      ],
      [
        'Clone: the machine restarted before it began',
        'cs',
        'failed',
        { error: { code: 'not-started', message: '' } },
        false,
      ],
      [
        'Clone: the folder was busy',
        'cb',
        'failed',
        { error: { code: 'repo-busy', message: '' } },
        false,
      ],
      [
        'Clone: the machine may not hold it',
        'ca',
        'failed',
        {
          error: { code: 'not-allowed-here', message: '' },
          result: {
            path: '/home/dev/src/project',
            detail: 'build-box runs no Podium daemon, so it cannot host repositories.',
          },
        },
        false,
      ],
      ['Clone: cancelled', 'cc', 'cancelled', {}, false],
    ] as const
  ).map(([label, id, status, extra, inFlight]) => ({
    label,
    closed: false as const,
    records: [
      record(
        id,
        { status, cancelRequested: false, machineName: 'build-box', ...extra },
        { inFlight, canCancel: inFlight },
        repoCloneStatus,
      ),
    ],
  })),
]

function Harness() {
  return (
    <div className="mx-auto flex max-w-[54rem] flex-col gap-6 p-8 text-foreground">
      {SCENES.filter((scene) => only === null || scene.label.startsWith(only)).map((scene) => (
        <div key={scene.label}>
          <p className="mb-2 text-[12px] text-muted-foreground">{scene.label}</p>
          <CommandStatusStripView
            view={commandStripView(
              scene.closed === false ? { ...CLOSED, worktreePath: null } : CLOSED,
              scene.records,
            )}
            worktreePath={WORKTREE}
            asking={false}
            onCancel={() => {}}
            onDismiss={() => {}}
            onRemove={() => {}}
          />
        </div>
      ))}
    </div>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('no root')
createRoot(root).render(
  <ThemeProvider>
    <DensityProvider>
      <div className="min-h-screen bg-background">
        <Harness />
      </div>
    </DensityProvider>
  </ThemeProvider>,
)
