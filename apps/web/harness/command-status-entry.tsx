/**
 * The issue page's machine command strip (POD-8015), in every state a worktree removal shows,
 * and the states of a file save (POD-8060), with the declarations' real words. `?theme=light`
 * draws the light theme.
 */
import {
  type AnyCommandStatus,
  type CommandStatusInput,
  commandStatusText,
  fileWriteStatus,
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

const light = new URLSearchParams(location.search).get('theme') === 'light'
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
]

function Harness() {
  return (
    <div className="mx-auto flex max-w-[54rem] flex-col gap-6 p-8 text-foreground">
      {SCENES.map((scene) => (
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
