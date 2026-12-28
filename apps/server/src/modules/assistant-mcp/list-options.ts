/**
 * `list_options` (POD-9316): what a task can run with, for a person who asks and for a name the
 * caller is unsure of. A read of what `start_task` resolves its names against (start-options.ts).
 *
 * WHAT CAN BE USED NOW, not the catalogue: each agent shows the newest model of every family,
 * and how many more it has. start_task takes those by name too.
 */

import { isAgentFieldSet } from '@podium/model'
import {
  agentName,
  type FleetMachine,
  newestPerFamily,
  pathForMachine,
  plannedStart,
  readFleet,
  spokenModel,
} from './start-options'
import { READ_ONLY, resolveRepo, textResult } from './task-tools'
import { literal } from './tool-refusal'
import type { AssistantTool } from './tools'

const NULLABLE = { type: ['string', 'null'] } as const
const TEXT = { type: 'string' } as const

const agentView = (machine: FleetMachine, agent: FleetMachine['agents'][number]) => {
  const all = machine.models[agent.kind] ?? []
  const shown = newestPerFamily(all)
  return {
    agent: agent.kind,
    name: agentName(agent.kind),
    signedIn: agent.signedIn,
    models: shown.map((model) => ({
      name: spokenModel(model),
      id: model.value,
      efforts: model.efforts ?? [],
    })),
    moreModels: all.length - shown.length,
  }
}

export const LIST_OPTIONS_TOOL: AssistantTool = {
  name: 'list_options',
  title: 'List agents, models and machines',
  description:
    'What the person can run a task with: their machines and which are online, the coding agents on each, the models each agent offers with their effort levels, and their agent profiles; and what Podium picks when nothing is named. Not needed before start_task, which takes the names a person says ("Opus", "my Mac") directly. Call it when the person asks what there is, when you are unsure what they meant, or when start_task refused a name.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: {
        type: 'string',
        minLength: 1,
        description: 'Repository name (list_repos): shows which machines have it, and its default.',
      },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      default: {
        type: 'object',
        description: 'What a task runs with when nothing is named.',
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
              items: {
                type: 'object',
                properties: {
                  agent: { ...TEXT, description: 'The agent’s id.' },
                  name: TEXT,
                  signedIn: {
                    type: 'boolean',
                    description: 'False: the person must sign it in on that machine first.',
                  },
                  models: {
                    type: 'array',
                    description: 'The newest of each kind. Empty: that machine reported none.',
                    items: {
                      type: 'object',
                      properties: {
                        name: TEXT,
                        id: TEXT,
                        efforts: { type: 'array', items: TEXT },
                      },
                      required: ['name', 'id', 'efforts'],
                    },
                  },
                  moreModels: {
                    type: 'integer',
                    description: 'Older versions not shown; start_task takes them by name.',
                  },
                },
                required: ['agent', 'name', 'signedIn', 'models', 'moreModels'],
              },
            },
          },
          required: ['name', 'os', 'online', 'isDefault', 'agents'],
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
    },
    required: ['default', 'machines', 'profiles'],
  },
  annotations: { title: 'List agents, models and machines', ...READ_ONLY },
  async run(args, ctx) {
    const repo = typeof args.repo === 'string' ? await resolveRepo(ctx, args.repo) : undefined
    const [fleet, rows, saved, planned] = await Promise.all([
      readFleet(ctx),
      repo ? ctx.reads.repos() : [],
      ctx.services.agentProfiles.list(),
      plannedStart(
        ctx,
        { repoPath: repo?.path ?? '' },
        {
          ...(repo?.machineId ? { machineId: repo.machineId } : {}),
          profileId: ctx.principal.agentProfileId,
        },
      ),
    ])
    const holds = new Set(rows.filter((row) => row.repoId === repo?.id).map((row) => row.machineId))
    const machines = fleet.machines
      // One that holds another repository in this one's place cannot take it.
      .filter((machine) => !repo || pathForMachine(rows, repo.id, machine.id) !== undefined)
      .map((machine) => ({
        name: machine.name,
        os: machine.os,
        online: machine.online,
        isDefault: machine.id === planned.machineId,
        ...(repo ? { hasRepo: holds.has(machine.id) } : {}),
        agents: machine.agents.map((agent) => agentView(machine, agent)),
      }))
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
    const structured = {
      default: {
        agent: agentName(planned.agent),
        model: model ? spokenModel(model) : isAgentFieldSet(planned.model) ? planned.model : null,
        effort: isAgentFieldSet(planned.effort) ? planned.effort : null,
        machine: picked?.name ?? null,
        profile: saved.find((profile) => profile.id === ctx.principal.agentProfileId)?.name ?? null,
      },
      machines,
      profiles,
    }
    const { default: d } = structured
    const lines = [
      `Default: ${d.agent}, ${d.model ? literal(d.model) : 'its default model'}${d.effort ? `, effort ${literal(d.effort)}` : ''}${d.machine ? `, on ${literal(d.machine)}` : ', no machine is online'}${d.profile ? ` (profile ${literal(d.profile)})` : ''}`,
      ...machines.flatMap((machine) => [
        `${literal(machine.name)}${machine.os ? ` (${literal(machine.os)})` : ''}: ${machine.online ? 'online' : 'offline'}${machine.agents.length === 0 ? ', no agents reported' : ''}`,
        ...machine.agents.map(
          (agent) =>
            `  ${agent.name}${agent.signedIn ? '' : ' (not signed in)'}: ${agent.models.map((entry) => literal(entry.name)).join(', ') || 'its default model'}${agent.moreModels > 0 ? ` and ${agent.moreModels} older` : ''}`,
        ),
      ]),
      ...(profiles.length > 0
        ? [`Profiles: ${profiles.map((profile) => literal(profile.name)).join(', ')}`]
        : []),
    ]
    return textResult(
      machines.length === 0
        ? 'This Podium member has no machine that can run a task. They can add one in Podium.'
        : lines.join('\n'),
      structured,
    )
  },
}
