/** Real picker, sandbox controls, progress and power readings on fixed local records.
 * No cloud service, worktree or agent is started by the harness. */
import { cloudPicker } from '@podium/client-core/cloud-place'
import '@podium/client-graph/synced-models'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { liveFixture } from '@podium/client-graph/live-fixture'
import { requireHere } from '@podium/client-graph/lookup'
import { MobxPool } from '@podium/client-graph/pool'
import { sandboxes } from '@podium/client-graph/sandbox-view'
import type { CloudMachinePowerObserved, CloudPlace, MachineFacts } from '@podium/model/browser'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { CloudChoices } from '@/features/machines/CloudChoices'
import type { CloudPicker } from '@/features/machines/cloud-place'
import { ProjectLog } from '@/features/machines/ProjectLog'
import { type SandboxActions, SandboxControls } from '@/features/machines/SandboxControls'
import { type SubtaskPlace, SubtaskSandboxField } from '@/features/machines/SubtaskSandboxField'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.toggle('dark', params.get('theme') !== 'light')
const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: Date.now() }))
const live = liveFixture(pool)
const tasks = ['Export invoices', 'Test the PDF layout']
const agents = ['Add the export action', 'Check page breaks']
const createdAt = new Date(Date.now() - 12000).toISOString()
const cases: [string, CloudMachinePowerObserved, boolean, string?][] = [
  ['Shared sandbox', 'awake', true],
  ['Starting sandbox', 'provisioning', false],
  ['Connecting', 'awake', false],
  ['Getting the code', 'awake', true, 'cloning'],
  ['Setting up', 'awake', true, 'setup'],
  ['Signing in', 'awake', true, 'signing-in'],
  ['Starting an agent', 'awake', true],
  ['Sleeping', 'asleep', false],
  ['Waking', 'waking', false],
  ['Failed', 'failed', false],
]
const rows = cases.map(([label, observed, online, wait], n) => {
  const id = 'box-' + n
  const machine = {
    id,
    name: n === 0 ? 'Invoices' : label,
    owned: n === 0,
    sandbox: true,
    use: 'granted',
    loggedOutHarnesses: [],
    cloud: {
      machineId: id,
      size: 'medium',
      purpose: 'sandbox',
      powerDesired: observed === 'asleep' ? 'asleep' : 'awake',
      powerObserved: observed,
      failureCode: observed === 'failed' ? 'limit' : null,
      failureReason: null,
      createdAt,
      observedAt: createdAt,
    },
  }
  const sessionId = 'agent-' + n
  const session = {
    sessionId,
    machineId: id,
    name: agents[0],
    issueId: 'parent',
    createdAt,
    agentKind: 'codex',
    status: n === 0 ? 'live' : 'starting',
    agentState: n === 0 ? { phase: 'working', since: createdAt } : undefined,
    startWait: wait,
    startCloneId: wait === 'cloning' ? 'clone' : undefined,
  }
  pool.apply({
    type: 'update',
    rows: [
      { kind: 'machine', id, value: machine as never },
      { kind: 'session', id: sessionId, value: session as never },
      ...(wait === 'cloning'
        ? [
            {
              kind: 'effect' as const,
              id: 'clone',
              value: {
                id: 'clone',
                kind: 'repo.clone',
                target: { kind: 'machine', id },
                machineId: id,
                input: {},
                cancelRequested: false,
                effect: { status: 'running', stage: 'receiving', attempts: 1 },
                result: { percent: 64 },
                createdAt,
                updatedAt: createdAt,
                revision: 1,
              },
            },
          ]
        : []),
      ...(n === 0
        ? [
            ...tasks.map((title, index) => ({
              kind: 'issue' as const,
              id: index ? 'child' : 'parent',
              value: {
                id: index ? 'child' : 'parent',
                title,
                stage: 'in_progress',
                machineId: id,
              } as never,
            })),
            {
              kind: 'session' as const,
              id: 'second',
              value: {
                ...session,
                issueId: 'child',
                name: agents[1],
                agentState: { phase: 'idle', since: createdAt, idle: { kind: 'done' } },
                sessionId: 'second',
              } as never,
            },
          ]
        : []),
    ],
  })
  live.condition(id, {
    online,
    since: null,
    lastSeenAt: createdAt,
    availability: { epoch: 'fixture', daemon: online, supervisor: true, server: false },
  })
  const box = sandboxes(pool).at(id)
  if (!box) throw new Error('No sandbox in the fixture')
  return { label, box, session: requireHere(pool.model('session', sessionId)) }
})
const actions: SandboxActions = {
  power: async (action) => {
    if (action === 'delete') {
      const root = document.documentElement
      root.dataset.deletes = String(Number(root.dataset.deletes ?? 0) + 1)
    }
  },
  terminal: () => {},
  move: () => {},
  machines: [
    {
      id: 'desk',
      online: true,
      name: 'Laptop',
      availability: { epoch: 'fixture', daemon: true, supervisor: true, server: false },
      use: 'granted',
      serviceAssignment: { agentExecution: true, server: false },
      inventory: { agents: [{ kind: 'codex', installed: true }] },
    } as unknown as MachineFacts,
  ],
  preview: async () => {
    if (params.get('preview') === 'missing') throw new Error('No preview available')
    return {
      tasks,
      agents,
      work: ['2 commits on invoice-export', '1 changed file in the PDF layout'],
      saved: true,
    }
  },
}
function Picker({
  name,
  adding,
  parentId,
  disabled,
}: {
  name: string
  adding?: boolean
  parentId?: string
  disabled?: boolean
}) {
  const [place, select] = useState<CloudPlace>({ size: 'medium' })
  const picker: CloudPicker = {
    ...cloudPicker(
      {
        enabled: !disabled,
        reason: disabled ? 'Upgrade to use Cloud' : undefined,
        sizes: ['small', 'medium', 'large'],
        sandboxChoices: ['task', 'own', 'named', 'parent'],
        providers: [
          {
            id: 'cloudkin',
            name: 'Cloudkin',
            sizes: ['small', 'medium', 'large'],
            state: 'connected',
          },
          { id: 'boat', name: 'boat.dev', sizes: ['small', 'medium'], state: 'at-capacity' },
          { id: 'example', name: 'Example provider', sizes: ['large'], state: 'connected' },
        ],
      },
      {},
      place,
    ),
    pool,
    start: undefined,
    select,
    machine: () => {},
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger render={<Button size="sm" variant="outline" />}>
        {name}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        <CloudChoices picker={picker} onSelect={select} adding={adding} parentId={parentId} />
        <DropdownMenuItem>Laptop</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
function Fixture() {
  const [shared, change] = useState<SubtaskPlace>('parent')
  return (
    <main className="mx-auto max-w-3xl p-4 text-foreground sm:p-8">
      <h1 className="mb-3 text-lg font-semibold">Export invoices</h1>
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <Picker name="New task" />
        <Picker name="Add agent" adding />
        <Picker name="Sub-task" parentId="parent" />
        <Picker name="Plan" disabled />
        <SubtaskSandboxField value={shared} onSelect={change} />
      </div>
      <section className="divide-y divide-border rounded-lg border border-border bg-card px-3">
        {rows.map(({ label, box, session }) => (
          <div key={label} data-state={label} className="min-w-0 py-3">
            <SandboxControls box={box} session={session} line actions={actions} />
            {label === 'Shared sandbox' && params.has('setup') && (
              <ProjectLog
                setup={{
                  ran: true,
                  failed: true,
                  log: 'Installing dependencies…\nMissing package lockfile\nExit code 1',
                }}
              />
            )}
          </div>
        ))}
      </section>
    </main>
  )
}
const root = document.getElementById('root')
if (root) createRoot(root).render(<Fixture />)
