/** In-memory machine boundary for phone setup component checks and screenshots. */

import type { MachineModel } from '@podium/client-graph'
import { type AgentSetupOptions, AgentSetupView } from '@podium/client-graph/agent-setup-view'
import {
  type HarnessCommandAsk,
  HarnessCommandsFixture,
  type HarnessFixtureAnswer,
} from '@podium/client-graph/harness-commands-fixture'
import { MachineHarness } from '@podium/client-graph/machine-harness'
import {
  type AgentInventory,
  asMachineId,
  BUILTIN_HARNESS_KINDS,
  type BuiltinHarnessKind,
  type Inventory,
  type SessionId,
} from '@podium/model'
import type { HarnessAction, HarnessActionResult } from '@podium/protocol'
import { observable, observableRef, runInAction } from 'mobx'

export class SetupMachine {
  readonly id = asMachineId('setup-machine')
  readonly name = 'Research machine'
  @observable accessor online = true
  use = 'granted' as const
  readonly serviceAssignment = { server: false, agentExecution: true }
  readonly availability = { epoch: 'fixture', daemon: true, server: false, supervisor: true }
  @observableRef accessor inventory: Inventory | undefined
  /** The harness actions asked of this machine, as machine commands (POD-8074). */
  readonly commands: HarnessCommandsFixture
  get commandStatuses() {
    return this.commands.commandStatuses
  }
  readonly harnessInstalls = BUILTIN_HARNESS_KINDS.map(
    (kind) => new MachineHarness(this as unknown as MachineModel, kind),
  )
  constructor(agents = setupAgents(), onAsk?: (ask: HarnessCommandAsk) => void) {
    this.inventory = { os: 'linux', arch: 'x64', tools: [], agents }
    this.commands = new HarnessCommandsFixture({
      online: () => this.online,
      ...(onAsk ? { onAsk } : {}),
    })
  }
  patch(kind: BuiltinHarnessKind, patch: Partial<AgentInventory>) {
    runInAction(() => {
      this.inventory = {
        os: 'linux',
        arch: 'x64',
        tools: [],
        agents: (this.inventory?.agents ?? []).map((agent) =>
          agent.kind === kind ? { ...agent, ...patch } : agent,
        ),
      }
    })
  }
}
export function missing(kind: BuiltinHarnessKind): AgentInventory {
  return {
    kind,
    installed: false,
    login: { state: 'unknown' },
    management: { installable: true, homeVariable: 'AGENT_HOME' },
  }
}
export function installed(
  kind: BuiltinHarnessKind,
  login: 'in' | 'out' | 'unknown' = 'in',
): AgentInventory {
  return {
    ...missing(kind),
    installed: true,
    version: '2.0.0',
    login: { state: login },
    install: {
      external: { path: '/own/agent', version: '1.9.0' },
      managed: {
        paused: false,
        active: { path: '/state/agent', version: '2.0.0', release: 2 },
        previousVersion: '1.9.9',
      },
    },
  }
}
export function setupAgents(): AgentInventory[] {
  return [
    missing('codex'),
    installed('claude-code'),
    {
      ...missing('opencode'),
      install: {
        managed: {
          paused: false,
          installing: {
            version: '1.14.2',
            progress: { phase: 'download', receivedBytes: 31_000_000, totalBytes: 50_000_000 },
          },
        },
      },
    },
    installed('pi', 'out'),
    missing('grok'),
    missing('cursor'),
    {
      ...missing('antigravity'),
      management: {
        installable: false,
        reasonCode: 'managed-install-unsupported',
        manualInstall: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      },
    },
  ]
}
export function setupFixture(
  options: Partial<Pick<AgentSetupOptions, 'origin' | 'focus'>> & {
    agents?: AgentInventory[]
  } = {},
) {
  /** Every ask, read or command, in order; a test answers each as the machine would. */
  const actions: {
    harness: BuiltinHarnessKind
    action: HarnessAction
    resolve: (value: HarnessActionResult & HarnessFixtureAnswer) => void
  }[] = []
  const machine = new SetupMachine(options.agents, (ask) =>
    actions.push({ harness: ask.harness, action: ask.action, resolve: ask.resolve }),
  )
  const logins: { resolve: (value: { sessionId: SessionId }) => void }[] = []
  const saves: Partial<Record<BuiltinHarnessKind, string>>[] = []
  const client: AgentSetupOptions['client'] = {
    machineQueries: {
      ask: {
        query: (input) =>
          new Promise((resolve) =>
            actions.push({
              action: input.kind === 'harness.home-info' ? 'home-info' : 'changes',
              harness: (input.request as { harness: BuiltinHarnessKind }).harness,
              resolve: (answer) => resolve({ ok: true, answer }),
            }),
          ),
      },
    },
    ...machine.commands.transport,
    credentials: { login: { mutate: () => new Promise((resolve) => logins.push({ resolve })) } },
  }
  const view = new AgentSetupView({
    machine: machine as unknown as MachineModel,
    client,
    preferences: {
      credentialDefaults: () => ({}),
      saveCredentialDefaults: (next) => {
        saves.push(next)
      },
      savedCredentials: () => [{ id: 'saved-key', label: 'Work key' }],
    },
    origin: options.origin ?? { kind: 'settings' },
    ...(options.focus ? { focus: options.focus } : {}),
  })
  return { machine, view, actions, logins, saves }
}
