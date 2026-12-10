/**
 * The "Set up agents" panel (POD-6858) over fixture machines, rendered by the
 * product's shared view model and real panel component. `?state=` picks the
 * scene, `?theme=light|dark` the appearance. `login-signed-in`, `login-checking`
 * and `login-failed` show Settings after Cursor's sign-in terminal ended (POD-7814).
 */
import type { MachineModel } from '@podium/client-graph'
import { AgentSetupView } from '@podium/client-graph/agent-setup-view'
import { HarnessCommandsFixture } from '@podium/client-graph/harness-commands-fixture'
import { MachineHarness } from '@podium/client-graph/machine-harness'
import {
  type AgentInventory,
  asMachineId,
  asSessionId,
  BUILTIN_HARNESS_KINDS,
  type BuiltinHarnessKind,
  type Inventory,
} from '@podium/model'
import { observable, observableRef, runInAction } from 'mobx'
import { createRoot } from 'react-dom/client'
import { Section } from '@/features/settings/sections/shared'
import { MachineAgentSetupSection } from '@/features/setup-agents/MachineAgentSetup'
import { SetupAgentsPanel } from '@/features/setup-agents/SetupAgentsPanel'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
const scene = params.get('state') ?? 'list'
const theme = params.get('theme') ?? 'light'
const MB = 1024 * 1024
const checkedAt = new Date(Date.now() - 2 * 3600000).toISOString()

const managed = (
  version: string,
  over: Partial<NonNullable<NonNullable<AgentInventory['install']>['managed']>> = {},
) => ({
  active: { path: `/state/harnesses/x/3-${version}/tool`, version, release: 3 },
  previousVersion: undefined as string | undefined,
  paused: false,
  lastCheckAt: checkedAt,
  ...over,
})

function fleet(): AgentInventory[] {
  const claude: AgentInventory = {
    kind: 'claude-code',
    installed: true,
    version: '2.1.323',
    login: { state: 'in', account: 'person@example.com' },
    management: { installable: true, homeVariable: 'CLAUDE_CONFIG_DIR' },
    install: {
      external: { path: '/person/bin/claude', version: '2.1.292' },
      managed: managed('2.1.323', { previousVersion: '2.1.322', latest: '2.1.323' }),
    },
  }
  const cursor: AgentInventory = {
    kind: 'cursor',
    installed: true,
    version: '2026.11.19',
    login: { state: 'out' },
    management: {
      installable: true,
      updateNotice: 'Cursor updates itself. Podium installed it once and leaves updates to it.',
    },
    install: { managed: managed('2026.11.19', { vendorUpdated: true }) },
  }
  const codex: AgentInventory = {
    kind: 'codex',
    installed: false,
    login: { state: 'unknown' },
    management: { installable: true, homeVariable: 'CODEX_HOME' },
  }
  const opencode: AgentInventory = {
    kind: 'opencode',
    installed: false,
    login: { state: 'unknown' },
    management: { installable: true },
  }
  const grok: AgentInventory = {
    kind: 'grok',
    installed: false,
    login: { state: 'unknown' },
    management: {
      installable: false,
      reasonCode: 'platform-unsupported',
      manualInstall: 'curl -fsSL https://x.ai/cli/install.sh | bash',
      manualInstallKind: 'command',
    },
  }
  const pi: AgentInventory = {
    kind: 'pi',
    installed: true,
    version: '0.31.0',
    login: { state: 'unknown' },
    management: { installable: true },
    install: { managed: managed('0.31.0', { previousVersion: '0.30.2' }) },
  }
  const antigravity: AgentInventory = {
    kind: 'antigravity',
    installed: true,
    version: '1.11.3',
    path: '/person/bin/agy',
    login: { state: 'in' },
    management: {
      installable: false,
      reasonCode: 'managed-install-unsupported',
      manualInstall: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    },
  }
  if (scene === 'installing' || scene === 'signin') {
    codex.install = {
      managed: {
        paused: false,
        installing: {
          version: '0.171.0',
          progress: { phase: 'download', receivedBytes: 18 * MB, totalBytes: 41 * MB },
        },
      },
    }
    opencode.install = { managed: { paused: false, installing: { version: '1.14.2' } } }
  }
  if (scene === 'failed') {
    codex.install = {
      managed: {
        paused: false,
        lastError: {
          at: checkedAt,
          message: 'Download stopped at 18 of 41 MB: the connection was reset.',
        },
      },
    }
    opencode.install = { managed: { paused: false, installing: { version: '1.14.2' } } }
  }
  return [claude, antigravity, cursor, pi, codex, opencode, grok]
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
    arch: 'arm64',
    agents: fleet(),
    tools: [],
  }
  readonly harnessInstalls = BUILTIN_HARNESS_KINDS.map(
    (kind) => new MachineHarness(this as unknown as MachineModel, kind),
  )
}
const fixture = new FixtureMachine()
const machine = fixture as unknown as MachineModel
const loginScene = scene.startsWith('login-') ? scene.slice('login-'.length) : undefined
const embedded = scene === 'embedded' || loginScene !== undefined
/** Sign-in terminals that ended, with their exit codes. */
const exits = observable.map<string, number | undefined>()

const defaults = observable.object<Partial<Record<BuiltinHarnessKind, string>>>({})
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
    credentialDefaults: () => defaults,
    saveCredentialDefaults: (next) => runInAction(() => Object.assign(defaults, next)),
    savedCredentials: (harness) =>
      harness === 'codex'
        ? [{ id: 'cred_work', label: 'OpenAI API key “work”', hint: 'OpenAI API key' }]
        : [],
  },
  origin: embedded ? { kind: 'settings' } : { kind: 'menu', onStart: () => {} },
  ...(embedded ? {} : { focus: 'codex' as const }),
  sessions: { ended: (id) => (exits.has(id) ? { exitCode: exits.get(id) } : undefined) },
})
if (scene === 'detail') view.openDetail('claude-code')
if (scene === 'detail-pi') view.openDetail('pi')
if (scene === 'list') view.toggle('opencode')

// Cursor's sign-in terminal opened from Settings, then its login command ended.
if (loginScene)
  void view
    .itemFor('cursor')
    ?.signIn.signInWithBrowser()
    .then(() =>
      runInAction(() => {
        if (loginScene === 'signed-in')
          fixture.inventory = {
            ...fixture.inventory,
            agents: fixture.inventory.agents.map((agent) =>
              agent.kind === 'cursor'
                ? { ...agent, login: { state: 'in', account: 'person@example.com' } }
                : agent,
            ),
          }
        exits.set('login', loginScene === 'failed' ? 1 : 0)
      }),
    )

// The sign-in page follows a finished install of the focused harness.
if (scene === 'signin')
  setTimeout(
    () =>
      runInAction(() => {
        fixture.inventory = {
          ...fixture.inventory,
          agents: fixture.inventory.agents.map((agent) =>
            agent.kind === 'codex'
              ? {
                  ...agent,
                  installed: true,
                  version: '0.171.0',
                  login: { state: 'out' },
                  install: { managed: managed('0.171.0') },
                }
              : agent.kind === 'opencode'
                ? {
                    ...agent,
                    install: {
                      managed: {
                        paused: false,
                        installing: {
                          version: '1.14.2',
                          progress: {
                            phase: 'download',
                            receivedBytes: 29 * MB,
                            totalBytes: 50 * MB,
                          },
                        },
                      },
                    },
                  }
                : agent,
          ),
        }
      }),
    250,
  )

document.documentElement.setAttribute('data-theme', 'podium')
if (theme === 'dark') document.documentElement.classList.add('dark')

createRoot(document.getElementById('root')!).render(
  embedded ? (
    <main className="min-h-screen bg-background p-4 text-foreground sm:p-10">
      <div className="settings-page-section mx-auto max-w-4xl">
        <p className="text-xs text-muted-foreground">Settings / Machines</p>
        <h1 className="mt-6 text-xl font-medium">Research machine</h1>
        <p className="mt-1 text-xs text-muted-foreground">Linux · arm64</p>
        <Section title="Machine" list={false}>
          <p className="settings-prose">Online · Looked after by you</p>
        </Section>
        <MachineAgentSetupSection view={view} />
        <Section
          title="Who else can run agents here"
          hint="People here share this machine’s operating-system account with whoever looks after it: their agents can read each other’s files."
          list
        >
          <p className="settings-list-note settings-prose">Only the person who looks after it.</p>
        </Section>
      </div>
    </main>
  ) : (
    <main className="flex min-h-screen items-start justify-center bg-background/60 px-2 py-4 text-foreground sm:py-8">
      <div className="flex w-full max-w-[680px] flex-col overflow-hidden rounded-xl shadow-2xl ring-1 ring-foreground/10">
        <SetupAgentsPanel
          view={view}
          variant="dialog"
          handBackKind={params.get('handBack') === 'select' ? 'select' : undefined}
          onClose={() => {}}
        />
      </div>
    </main>
  ),
)
