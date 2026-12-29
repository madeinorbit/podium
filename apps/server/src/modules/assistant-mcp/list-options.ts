/**
 * `list_options` (POD-9316): what a task can run with, for a person who asks and for a name the
 * caller is unsure of, and where this connection stands (POD-9405). A read of what `start_task`
 * resolves its names against (start-options.ts).
 *
 * WHAT CAN BE USED NOW, not the catalogue: each agent shows the newest model of every family, and
 * how many more there are. `model` finds the others by a part of their name.
 *
 * SAID ONCE. Machines mostly offer the same models at the same effort levels, so an agent's models
 * are listed once for all machines; a model names its machines, or its levels, only where they
 * differ from the agent's.
 */

import { isAgentFieldSet, type ModelChoiceWire } from '@podium/model'
import { ALERT_STATES } from '../assistant-connections/notify-service'
import { connectionName } from '../assistant-connections/service'
import { REMEMBERED_SCHEMA, rememberedLine } from './defaults-tool'
import { labelNames } from './labels'
import {
  agentName,
  agentNamed,
  type FleetMachine,
  machineNamed,
  modelsLike,
  newestPerFamily,
  pathForMachine,
  plannedStart,
  readFleet,
  rememberedView,
  resolveStartChoice,
  type StartChoice,
  spokenModel,
} from './start-options'
import { allowedRepoNames, isRefusal, READ_ONLY, resolveRepo, textResult } from './task-tools'
import { literal } from './tool-refusal'
import type { AssistantTool, AssistantToolContext } from './tools'

const NULLABLE = { type: ['string', 'null'] } as const
const TEXT = { type: 'string' } as const
const FILTER = { type: 'string', minLength: 1, maxLength: 200 } as const

/** Without a filter an agent shows this many models; some offer hundreds. */
const MODELS_SHOWN = 15
const LABELS_SHOWN = 100

/** One agent and the models it offers on these machines, each said once. */
function agentView(
  kind: string,
  machines: readonly FleetMachine[],
  filter: { readonly model?: string | undefined; readonly all: boolean },
) {
  const lists = machines
    .map((machine) => ({ name: machine.name, models: machine.models[kind] ?? [] }))
    .filter(({ models }) => models.length > 0)
  const offered = new Map<string, { model: ModelChoiceWire; on: string[] }>()
  for (const { name, models } of lists) {
    const shown = filter.model ? modelsLike(models, filter.model) : newestPerFamily(models)
    for (const model of shown) {
      const held = offered.get(model.value)
      if (held) held.on.push(name)
      else offered.set(model.value, { model, on: [name] })
    }
  }
  const shown = [...offered.values()].slice(0, filter.all ? undefined : MODELS_SHOWN)
  const total = new Set(lists.flatMap(({ models }) => models.map((model) => model.value))).size
  // The levels most of its models take.
  const counts = new Map<string, number>()
  for (const { model } of shown) {
    const levels = JSON.stringify(model.efforts ?? [])
    counts.set(levels, (counts.get(levels) ?? 0) + 1)
  }
  const usual = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '[]'
  return {
    agent: kind,
    name: agentName(kind),
    efforts: JSON.parse(usual) as string[],
    models: shown.map(({ model, on }) => ({
      name: spokenModel(model),
      id: model.value,
      ...(JSON.stringify(model.efforts ?? []) === usual ? {} : { efforts: model.efforts ?? [] }),
      ...(on.length === lists.length ? {} : { machines: on }),
    })),
    // With `model` every match is shown, and the others are not what was asked for.
    moreModels: filter.model ? 0 : total - shown.length,
  }
}

/** What a start that names nothing runs with, or why it is refused now. */
async function withNothingNamed(
  ctx: AssistantToolContext,
  repo: Awaited<ReturnType<typeof resolveRepo>> | undefined,
) {
  let choice: StartChoice = { profileId: ctx.principal.agentProfileId }
  let problem: string | null = null
  try {
    choice = await resolveStartChoice(ctx, {}, { repoPath: repo?.path ?? '' })
  } catch (error) {
    if (!isRefusal(error)) throw error
    problem = error.message
  }
  const planned = await plannedStart(
    ctx,
    { repoPath: repo?.path ?? '' },
    { ...(repo?.machineId ? { machineId: repo.machineId } : {}), ...choice },
  )
  return { planned, problem }
}

export const LIST_OPTIONS_TOOL: AssistantTool = {
  name: 'list_options',
  title: 'List agents, models and machines',
  description:
    'What the person can run a task with: their machines and which are online, the coding agents and their models with effort levels, their agent profiles and labels; what Podium picks when nothing is named; and, as connection, what you may reach and what you were told to remember. Not needed before start_task, which takes the names a person says ("Opus", "my Mac") directly. Call it when the person asks what there is, when you are unsure what they meant, or when start_task refused a name. Pass agent, machine or model to see only those.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: {
        type: 'string',
        minLength: 1,
        description: 'Repository name (list_repos): shows which machines have it, and its default.',
      },
      agent: { ...FILTER, description: 'Only this coding agent, with all kinds of its models.' },
      machine: { ...FILTER, description: 'Only this machine.' },
      model: {
        ...FILTER,
        description: 'Only models with this in their name, older versions too, e.g. "opus".',
      },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      connection: {
        type: 'object',
        description: 'This connection as the person set it up (Podium Settings › Connections).',
        properties: {
          name: { ...TEXT, description: 'What the person calls you in Podium.' },
          tasks: {
            type: 'string',
            enum: ['all', 'own'],
            description: 'all: every task of the person. own: only the ones you started.',
          },
          repos: {
            type: ['array', 'null'],
            items: TEXT,
            description: 'The repositories you may use; null: every one.',
          },
          remembered: REMEMBERED_SCHEMA,
          problem: {
            ...NULLABLE,
            description: 'Why start_task refuses what is remembered now, and what to do.',
          },
          profile: { ...NULLABLE, description: 'The agent profile chosen for you in Settings.' },
          alerts: {
            type: 'string',
            enum: [...ALERT_STATES],
            description:
              'Whether Podium calls your webhook when a task you started finishes a step, needs an answer or fails; there is no other kind of alert. off: never promise one; only the person can switch it on, in Podium: Settings › Connections › this assistant › Tell it when something happens. stopped: Podium switched it off because its calls failed; the person sees why there. unavailable: this Podium sends none.',
          },
        },
        required: ['name', 'tasks', 'repos', 'remembered', 'problem', 'profile', 'alerts'],
      },
      default: {
        type: 'object',
        description:
          'What a task runs with when nothing is named, with what is remembered. When connection.problem is set, without it.',
        properties: {
          agent: { ...TEXT, description: 'The agent’s name.' },
          model: { ...NULLABLE, description: 'Null: the agent’s own default.' },
          effort: { ...NULLABLE, description: 'Null: the agent decides.' },
          machine: { ...NULLABLE, description: 'Null: no machine is online.' },
          profile: { ...NULLABLE, description: 'The agent profile set for this assistant.' },
        },
        required: ['agent', 'model', 'effort', 'machine', 'profile'],
      },
      machines: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { ...TEXT, description: 'Pass it as start_task’s machine.' },
            os: { ...NULLABLE, description: 'macOS, Windows or Linux.' },
            online: {
              type: 'boolean',
              description: 'False: a task for it waits until it is back.',
            },
            isDefault: { type: 'boolean', description: 'Podium picks it when none is named.' },
            hasRepo: {
              type: 'boolean',
              description:
                'Only with repo. False: Podium brings the repository there first, which takes longer.',
            },
            agents: {
              type: 'array',
              description: 'The agents installed there; their models are under agents below.',
              items: {
                type: 'object',
                properties: {
                  agent: { ...TEXT, description: 'The agent’s id.' },
                  signedIn: {
                    type: 'boolean',
                    description: 'False: the person must sign it in on that machine first.',
                  },
                },
                required: ['agent', 'signedIn'],
              },
            },
          },
          required: ['name', 'os', 'online', 'isDefault', 'agents'],
        },
      },
      agents: {
        type: 'array',
        description: 'Each coding agent once, for all the machines above.',
        items: {
          type: 'object',
          properties: {
            agent: { ...TEXT, description: 'The agent’s id.' },
            name: TEXT,
            efforts: {
              type: 'array',
              items: TEXT,
              description: 'The effort levels of its models, unless a model has its own.',
            },
            models: {
              type: 'array',
              description: 'The newest of each kind. Empty: no machine reported any.',
              items: {
                type: 'object',
                properties: {
                  name: TEXT,
                  id: TEXT,
                  efforts: {
                    type: 'array',
                    items: TEXT,
                    description: 'Only when they differ from the agent’s. Empty: it has none.',
                  },
                  machines: {
                    type: 'array',
                    items: TEXT,
                    description: 'Only when not every machine with this agent offers it.',
                  },
                },
                required: ['name', 'id'],
              },
            },
            moreModels: {
              type: 'integer',
              description:
                'Older or further models not shown; pass model with a part of their name to see them. Always 0 with model: every match is shown. start_task takes them by name.',
            },
          },
          required: ['agent', 'name', 'efforts', 'models', 'moreModels'],
        },
      },
      profiles: {
        type: 'array',
        description: 'Saved setups; pass a name as start_task’s profile.',
        items: {
          type: 'object',
          properties: {
            name: TEXT,
            description: TEXT,
            agent: NULLABLE,
            model: NULLABLE,
            effort: NULLABLE,
          },
          required: ['name', 'description', 'agent', 'model', 'effort'],
        },
      },
      labels: {
        type: 'array',
        items: TEXT,
        description: `The labels a task can carry (the first ${LABELS_SHOWN}). The person makes new ones in Podium.`,
      },
    },
    required: ['connection', 'default', 'machines', 'agents', 'profiles', 'labels'],
  },
  annotations: { title: 'List agents, models and machines', ...READ_ONLY },
  async run(args, ctx) {
    const wordOf = (name: string): string | undefined => {
      const value = args[name]
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    }
    const { connection, principal } = ctx
    const { defaults } = connection
    const repo = typeof args.repo === 'string' ? await resolveRepo(ctx, args.repo) : undefined
    const [fleet, rows, saved, { planned, problem }, labels, repos, names, alerts] =
      await Promise.all([
        readFleet(ctx),
        repo ? ctx.reads.repos() : [],
        ctx.services.agentProfiles.list(),
        withNothingNamed(ctx, repo),
        labelNames(ctx),
        principal.repos === null ? null : allowedRepoNames(ctx),
        ctx.services.machines.machineNames(defaults.machineId ? [defaults.machineId] : []),
        ctx.services.assistantAlerts.state(connection.id),
      ])
    const only = {
      agent: args.agent === undefined ? undefined : agentNamed(String(args.agent)),
      machine: args.machine === undefined ? undefined : machineNamed(fleet, String(args.machine)),
      model: wordOf('model'),
    }
    const offers = (machine: FleetMachine, agent: string): boolean =>
      (only.agent === undefined || agent === only.agent) &&
      (only.model === undefined || modelsLike(machine.models[agent] ?? [], only.model).length > 0)
    const holds = new Set(rows.filter((row) => row.repoId === repo?.id).map((row) => row.machineId))
    const listed = fleet.machines
      .filter((machine) => only.machine === undefined || machine.id === only.machine.id)
      // One that holds another repository in this one's place cannot take it.
      .filter((machine) => !repo || pathForMachine(rows, repo.id, machine.id) !== undefined)
      .map((machine) => ({
        ...machine,
        agents: machine.agents.filter((agent) => offers(machine, agent.kind)),
      }))
      .filter((machine) => machine.agents.length > 0 || (only.agent ?? only.model) === undefined)
    const machines = listed.map((machine) => ({
      name: machine.name,
      os: machine.os,
      online: machine.online,
      isDefault: machine.id === planned.machineId,
      ...(repo ? { hasRepo: holds.has(machine.id) } : {}),
      agents: machine.agents.map(({ kind, signedIn }) => ({ agent: kind, signedIn })),
    }))
    const kinds = new Set(listed.flatMap((machine) => machine.agents.map((agent) => agent.kind)))
    const agents = [...kinds].map((kind) =>
      agentView(
        kind,
        listed.filter((machine) => machine.agents.some((agent) => agent.kind === kind)),
        { model: only.model, all: (only.agent ?? only.model) !== undefined },
      ),
    )
    const picked = fleet.machines.find((machine) => machine.id === planned.machineId)
    const model = picked?.models[planned.agent]?.find((entry) => entry.value === planned.model)
    const profiles = saved.map((profile) => {
      const [first] = profile.candidates
      return {
        name: profile.name,
        description: profile.description,
        agent: first ? agentName(first.harness) : null,
        model: first && isAgentFieldSet(first.model) ? first.model : null,
        effort: first && isAgentFieldSet(first.effort) ? first.effort : null,
      }
    })
    const profile = saved.find((each) => each.id === principal.agentProfileId)?.name ?? null
    const structured = {
      connection: {
        name: connectionName(connection),
        tasks: principal.allTasks ? 'all' : 'own',
        repos,
        remembered: rememberedView(defaults, fleet, names),
        problem,
        profile,
        alerts,
      },
      default: {
        agent: agentName(planned.agent),
        model: model ? spokenModel(model) : isAgentFieldSet(planned.model) ? planned.model : null,
        effort: isAgentFieldSet(planned.effort) ? planned.effort : null,
        machine: picked?.name ?? null,
        profile,
      },
      machines,
      agents,
      profiles,
      labels: labels.slice(0, LABELS_SHOWN),
    }
    const { default: d, connection: c } = structured
    const nothing =
      fleet.machines.length === 0
        ? 'This Podium member has no machine that can run a task. They can add one in Podium.'
        : machines.length === 0
          ? 'Nothing fits that. Call it without agent, machine and model to see what there is.'
          : undefined
    const lines = [
      `You are ${literal(c.name)}. You may use ${c.tasks === 'all' ? 'all of the person’s tasks' : 'only the tasks you started'} in ${c.repos === null ? 'every repository' : `these repositories: ${c.repos.map(literal).join(', ') || 'none'}`}.`,
      `Remembered for every task: ${rememberedLine(c.remembered) ?? 'nothing'}`,
      `Alerts to your webhook: ${c.alerts}`,
      ...(problem ? [`start_task without a name is refused now: ${problem}`] : []),
      `Default: ${d.agent}, ${d.model ? literal(d.model) : 'its default model'}${d.effort ? `, effort ${literal(d.effort)}` : ''}${d.machine ? `, on ${literal(d.machine)}` : ', no machine is online'}${d.profile ? ` (profile ${literal(d.profile)})` : ''}`,
      ...(nothing ? [nothing] : []),
      ...machines.map(
        (machine) =>
          `${literal(machine.name)}${machine.os ? ` (${literal(machine.os)})` : ''}, ${machine.online ? 'online' : 'offline'}: ${machine.agents.map((agent) => `${agentName(agent.agent)}${agent.signedIn ? '' : ' (not signed in)'}`).join(', ') || 'no agents reported'}`,
      ),
      ...agents.map(
        (agent) =>
          `${agent.name}: ${agent.models.map((entry) => `${literal(entry.name)}${entry.machines ? ` (only on ${entry.machines.map(literal).join(', ')})` : ''}`).join(', ') || 'its default model'}${agent.moreModels > 0 ? ` and ${agent.moreModels} more` : ''}`,
      ),
      ...(profiles.length > 0
        ? [`Profiles: ${profiles.map((each) => literal(each.name)).join(', ')}`]
        : []),
      ...(structured.labels.length > 0
        ? [`Labels: ${structured.labels.map(literal).join(', ')}`]
        : []),
    ]
    return textResult(lines.join('\n'), structured)
  },
}
