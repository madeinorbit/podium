/** Seven section 8 states, rendered by the product's shared model and the Set up agents harness page. */
import type { MachineModel } from '@podium/client-graph'
import { AgentSetupView } from '@podium/client-graph/agent-setup-view'
import { HarnessCommandsFixture } from '@podium/client-graph/harness-commands-fixture'
import { MachineHarness } from '@podium/client-graph/machine-harness'
import { type AgentInventory, asMachineId, asSessionId, type Inventory } from '@podium/model'
import { observableRef } from 'mobx'
import { createRoot } from 'react-dom/client'
import { SetupAgentsPanel } from '@/features/setup-agents/SetupAgentsPanel'
import '@/index.css'
import '@/styles.css'

const scene = new URLSearchParams(location.search).get('state') ?? 'managed'
const kind =
  scene === 'vendor-updated'
    ? 'cursor'
    : scene === 'shared'
      ? 'opencode'
      : scene === 'prerequisite'
        ? 'claude-code'
        : 'codex'
const managed = [
  'managed',
  'both',
  'shared',
  'installing',
  'prerequisite',
  'vendor-updated',
].includes(scene)
const own = ['own', 'own-too-old', 'both', 'shared'].includes(scene)
const current = {
  codex: '0.171.0',
  opencode: '1.19.6',
  'claude-code': '2.1.311',
  cursor: '2026.11.19-f005e9d',
}[kind]
const homeVariable = {
  codex: 'CODEX_HOME',
  opencode: undefined,
  'claude-code': 'CLAUDE_CONFIG_DIR',
  cursor: undefined,
}[kind]
const agent: AgentInventory = {
  kind,
  installed: managed || own,
  login: { state: 'out' },
  ...(scene === 'prerequisite'
    ? {
        missingPrerequisites: [
          {
            executable: 'bwrap',
            package: 'bubblewrap',
            neededFor: 'passed-in-credential' as const,
            message:
              'Claude Code needs bubblewrap (bwrap) on Linux to run on a credential Podium passes in. It was not found on PATH. Install the bubblewrap package (for example: sudo apt-get install bubblewrap), then start the session again.',
          },
        ],
      }
    : {}),
  ...(own
    ? {
        path: `/person/bin/${kind}`,
        version: scene === 'own-too-old' ? '0.100.0' : kind === 'codex' ? '0.170.0' : '1.19.5',
      }
    : {}),
  management: {
    installable: scene !== 'shared',
    ...(homeVariable ? { homeVariable } : {}),
    ...(kind === 'codex' && managed
      ? { updateNotice: 'Codex updates its own server; a session may move to that newer server.' }
      : {}),
    ...(scene === 'vendor-updated'
      ? {
          updateNotice:
            'Cursor updates itself. Podium installed it once and leaves updates to the vendor.',
        }
      : {}),
  },
  ...(managed
    ? {
        install: {
          ...(own
            ? {
                external: {
                  path: `/person/bin/${kind}`,
                  version: kind === 'codex' ? '0.170.0' : '1.19.5',
                },
              }
            : {}),
          managed: {
            active: {
              path: `/state/harnesses/${kind}/3-${current}/tool`,
              version: current,
              release: 3,
            },
            previousVersion: {
              codex: '0.169.0',
              opencode: '1.19.4',
              'claude-code': '2.1.305',
              cursor: undefined,
            }[kind],
            paused: false,
            ...(scene === 'vendor-updated' ? { vendorUpdated: true } : {}),
            lastCheckAt: new Date(Date.now() - 2 * 3600000).toISOString(),
            ...(scene === 'installing' ? { installing: { version: '0.172.0' } } : {}),
          },
        },
      }
    : {}),
}
const commands = new HarnessCommandsFixture({
  onAsk: (ask) => ask.resolve({ ok: true, outcome: 'done' }),
})
class FixtureMachine {
  readonly id = asMachineId('fixture-machine')
  readonly name = 'Research machine'
  readonly online = true
  readonly use = 'granted' as const
  get commandStatuses() {
    return commands.commandStatuses
  }
  @observableRef accessor inventory: Inventory = {
    os: 'linux',
    arch: 'x64',
    agents: [agent],
    tools: [],
  }
  readonly harnessInstalls = [new MachineHarness(this as unknown as MachineModel, kind)]
}
const machine = new FixtureMachine() as unknown as MachineModel
const view = new AgentSetupView({
  machine,
  client: {
    machineQueries: {
      ask: {
        query: async () => ({
          ok: true as const,
          answer: { ok: true, homeExists: false, conversations: [], changes: [] },
        }),
      },
    },
    // Harness actions are machine commands (POD-8074): this page's machine answers each at once.
    ...commands.transport,
    credentials: { login: { mutate: async () => ({ sessionId: asSessionId('login') }) } },
  },
  preferences: {
    credentialDefaults: () => ({}),
    saveCredentialDefaults: () => {},
    savedCredentials: () => [],
  },
  origin: { kind: 'settings' },
})
view.openDetail(kind)
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.add('dark')
createRoot(document.getElementById('root')!).render(
  <main className="min-h-screen bg-background p-6 text-foreground sm:p-10">
    <div className="mx-auto max-w-4xl">
      <p className="text-xs text-muted-foreground">Settings / Machines</p>
      <div className="mt-6 flex items-center justify-between">
        <h1 className="text-xl font-medium">Research machine</h1>
        <span className="text-xs text-muted-foreground">● Online</span>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">Linux · x86-64</p>
      <section aria-label="Harnesses" className="mt-6">
        <SetupAgentsPanel view={view} variant="embedded" />
      </section>
    </div>
  </main>,
)
