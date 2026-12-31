/**
 * WHICH AGENT, MODEL AND MACHINE (POD-9316): what a member can run a task with, and how the words
 * a person says ("Opus", "my Mac", "Codex") become the ids an ordinary start takes.
 *
 * NO RULE OF ITS OWN. The machines are the member's by the grants every start checks
 * (`machineUseDecision`); the models are the list each machine last reported, the one the app's
 * pickers show; whether an agent can be placed is `requireAgentPlacement`; and what a start would
 * run is `plannedLaunch`, the start's own steps. This file adds only the matching of names.
 *
 * MATCHING. Case does not matter and a unique beginning is enough. A model family without a
 * version ("Opus") means its newest version on that machine, and the answer names it. A word that
 * fits several things, or none, is refused with the few that fit: nothing is guessed.
 *
 * WHAT THE CONNECTION REMEMBERS (POD-9405). A person tells their bot once what to use for every
 * task; the choices are on the connection's row and fill what neither the call nor the task names,
 * before the agent profile and the member's defaults ({@link resolveStartChoice}). One that cannot
 * be kept now refuses the start and says what to do: nothing else is started in its place.
 *
 * WHAT IS SHOWN. Names, ids and effort levels. Never a path, an account or a credential, and
 * nothing of a machine the member may not use.
 */

import {
  BUNDLED_DESCRIPTORS,
  bundledDescriptorFor,
  effortLevelLabel,
} from '@podium/harness/browser'
import {
  type AgentKind,
  type AgentState,
  agentExecutionRejection,
  type IssueDeckNode,
  type IssueReport,
  isAgentFieldSet,
  type MachineId,
  type ModelChoiceWire,
  preferredMachineChoices,
  type RepoId,
  type SessionId,
  structuralRejection,
  TASK_WORD_LABEL,
  type UserId,
} from '@podium/model'
import type { ApiServices } from '../../api-services'
import type { CommandPrincipal } from '../../command-principal'
import { machineUseDecision, ownershipSnapshotFromMachines } from '../../machine-access'
import { ModelValidationError } from '../../model-validation'
import type { RememberedChoices } from '../../store/assistant-connections'
import { type TurnSeat, type TurnState, turnOf } from '../assistant-connections/turn'
import type { MachineUseResolver } from '../machines/service'
import { literal, ToolRefusal } from './tool-refusal'
import type { AssistantRepo, AssistantToolContext } from './tools'

/** At most this many names in a refusal. */
const FEW = 8
const UNSET = 'auto'

// ---------------------------------------------------------------------------
// The machines and their models
// ---------------------------------------------------------------------------

export interface FleetMachine {
  readonly id: MachineId
  readonly name: string
  readonly hostname: string
  /** As a person says it: "macOS", "Windows", "Linux". */
  readonly os: string | null
  readonly online: boolean
  /** The agents installed there, as the machine last reported. */
  readonly agents: readonly { readonly kind: string; readonly signedIn: boolean }[]
  /** Each agent's models, as the machine last reported. */
  readonly models: Readonly<Record<string, readonly ModelChoiceWire[]>>
}

export interface Fleet {
  readonly machines: readonly FleetMachine[]
  readonly use: MachineUseResolver
}

const OS_NAMES: Readonly<Record<string, string>> = {
  darwin: 'macOS',
  linux: 'Linux',
  win32: 'Windows',
}

/** For whom choices are resolved: an assistant's call, or its person in Settings. */
export interface ChoiceReader {
  readonly services: Pick<ApiServices, 'machines' | 'settings' | 'issues'>
  /** Whose grants decide the machines. */
  readonly principal: CommandPrincipal
  /** The person the tasks run for. */
  readonly member: UserId
  /** The profile set on the connection. */
  readonly profileId: string | null
}

export const readerOf = (ctx: AssistantToolContext): ChoiceReader => ({
  services: ctx.services,
  principal: ctx.principal,
  member: ctx.principal.onBehalfOf,
  profileId: ctx.principal.agentProfileId,
})

/** The member's `use` of each machine, by the grants as they are now. */
async function machineUse({
  services,
  principal,
}: Pick<ChoiceReader, 'services' | 'principal'>): Promise<MachineUseResolver> {
  const ownership = await ownershipSnapshotFromMachines(services.machines)
  return (id) => machineUseDecision(principal, id, ownership)
}

/** The machines the member may run agents on now, online or not. */
export async function readFleet(
  reader: Pick<ChoiceReader, 'services' | 'principal'>,
): Promise<Fleet> {
  const { machines, settings } = reader.services
  const use = await machineUse(reader)
  const usable = preferredMachineChoices(
    (await machines.listMachines(use)).filter(
      (machine) =>
        machine.use === 'granted' &&
        structuralRejection(machine) === undefined &&
        agentExecutionRejection(machine) !== 'agents-disabled',
    ),
  )
  const catalogs = await settings.getModelCatalogs(usable.map((machine) => machine.id))
  return {
    use,
    machines: usable.map((machine) => ({
      id: machine.id,
      name: machine.name,
      hostname: machine.hostname,
      os: machine.inventory ? (OS_NAMES[machine.inventory.os] ?? machine.inventory.os) : null,
      online: machine.online && machine.availability?.daemon !== false,
      agents: (machine.inventory?.agents ?? [])
        .filter((agent) => agent.installed === true && bundledDescriptorFor(agent.kind))
        .map((agent) => ({ kind: agent.kind, signedIn: agent.login.state !== 'out' })),
      models: catalogs.get(machine.id)?.byAgent ?? {},
    })),
  }
}

export const agentName = (kind: string): string => bundledDescriptorFor(kind)?.label ?? kind

/** A model as people say it: its label without the vendor in front ("Opus 5.5"). */
export const spokenModel = (model: ModelChoiceWire): string =>
  model.label.replace(/^claude\s+/i, '').trim() || model.value

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

const flat = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}.]+/gu, ' ')
    .trim()

/** The things `asked` names: the first of these rules that finds any. */
function named<T>(
  items: readonly T[],
  asked: string,
  namesOf: (item: T) => readonly string[],
): T[] {
  const said = flat(asked)
  // "my Mac" is said of a machine called Mac; one called "My desk" is found as it is first.
  for (const word of new Set([said, said.replace(/^(my|the) /, '')])) {
    if (word === '') continue
    const rules: ((name: string) => boolean)[] = [
      (name) => name === word,
      (name) => name.startsWith(word),
      (name) => ` ${name}`.includes(` ${word}`),
    ]
    for (const rule of rules) {
      const found = items.filter((item) => namesOf(item).some((name) => rule(flat(name))))
      if (found.length > 0) return found
    }
  }
  return []
}

const list = (names: readonly string[]): string =>
  names.length === 0
    ? 'none'
    : `${names.slice(0, FEW).map(literal).join(', ')}${names.length > FEW ? ` and ${names.length - FEW} more` : ''}`

/** The one thing `asked` names, or the refusal that lists what fits. */
function theOne<T>(
  what: string,
  asked: string,
  items: readonly T[],
  found: readonly T[],
  nameOf: (item: T) => string,
): T {
  const [one] = found
  if (one !== undefined && found.length === 1) return one
  throw new ToolRefusal(
    found.length > 1
      ? `more than one ${what} fits ${literal(asked)}: ${list(found.map(nameOf))}`
      : `no ${what} ${literal(asked)} is available to this Podium member; there is ${list(items.map(nameOf))}`,
  )
}

export function machineNamed(fleet: Fleet, asked: string): FleetMachine {
  const byId = fleet.machines.find((machine) => machine.id === asked)
  if (byId) return byId
  const byName = named(fleet.machines, asked, (machine) => [machine.name, machine.hostname])
  // "my Mac" is a machine by what it is: when no name fits, and when several do ("mac" also
  // begins "machine").
  const byOs =
    byName.length === 1
      ? []
      : named(byName.length > 0 ? byName : fleet.machines, asked, (machine) =>
          machine.os ? [machine.os] : [],
        )
  const found = byOs.length > 0 ? byOs : byName
  return theOne('machine', asked, fleet.machines, found, (machine) => machine.name)
}

export function agentNamed(asked: string): AgentKind {
  const kinds = BUNDLED_DESCRIPTORS.map((descriptor) => descriptor.kind)
  const found = kinds.includes(asked)
    ? [asked]
    : named(kinds, asked, (kind) => [agentName(kind), kind])
  return theOne('agent', asked, kinds, found, agentName) as AgentKind
}

/** Words that name a model's maker, not the model. */
const MAKERS: ReadonlySet<string> = new Set([
  'claude',
  'anthropic',
  'gpt',
  'openai',
  'google',
  'xai',
])

interface ModelNameParts {
  readonly words: readonly string[]
  readonly version: readonly number[]
}

function modelNameParts(text: string): ModelNameParts {
  const words: string[] = []
  const version: number[] = []
  for (const [part] of text.toLowerCase().matchAll(/[a-z]+|\d+/g)) {
    if (!/^\d/.test(part)) words.push(part)
    // A release date in an id is no version.
    else if (part.length < 8) version.push(Number(part))
  }
  return { words, version }
}

const familyOf = (parts: ModelNameParts): string =>
  parts.words
    .filter((word) => !MAKERS.has(word))
    .sort()
    .join(' ')

const newer = (a: readonly number[], b: readonly number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (b[i] ?? -1) - (a[i] ?? -1)
    if (diff !== 0) return diff
  }
  return 0
}

/** The newest version of each model family, newest list order kept. */
export function newestPerFamily(models: readonly ModelChoiceWire[]): ModelChoiceWire[] {
  const best = new Map<string, ModelChoiceWire>()
  for (const model of models) {
    const parts = modelNameParts(model.label)
    const family = familyOf(parts)
    const held = best.get(family)
    if (!held || newer(modelNameParts(held.label).version, parts.version) > 0) {
      best.set(family, model)
    }
  }
  return [...best.values()]
}

/** Every model with `asked` in its name or id, older versions too: list_options' filter. */
export function modelsLike(
  models: readonly ModelChoiceWire[],
  asked: string,
): readonly ModelChoiceWire[] {
  const words = flat(asked).split(' ').filter(Boolean)
  return models.filter((model) => {
    const name = `${flat(model.label)} ${flat(model.value)}`
    return words.length > 0 && words.every((word) => name.includes(word))
  })
}

/** The models `asked` can mean: one when it is clear, several when it is not, none when unknown. */
export function modelsNamed(
  models: readonly ModelChoiceWire[],
  asked: string,
): readonly ModelChoiceWire[] {
  const word = asked.trim().toLowerCase()
  const exact = models.filter((model) => model.value.toLowerCase() === word)
  if (exact.length > 0) return exact.slice(0, 1)
  const want = modelNameParts(asked)
  if (want.words.length === 0 && want.version.length === 0) return []
  const partsOf = (model: ModelChoiceWire) => modelNameParts(model.label)
  let found = models.filter((model) =>
    [model.label, model.value].some((name) => {
      const has = modelNameParts(name)
      return (
        want.words.every((w) => has.words.some((h) => h.startsWith(w))) &&
        want.version.every((n, i) => has.version[i] === n)
      )
    }),
  )
  const keep = (rule: (model: ModelChoiceWire) => boolean): void => {
    const kept = found.filter(rule)
    if (kept.length > 0) found = kept
  }
  // "Opus" is the Opus family, not a variant with more words in its name.
  const family = familyOf(want)
  if (family !== '') keep((model) => familyOf(partsOf(model)) === family)
  if (want.version.length > 0) {
    keep((model) => newer(partsOf(model).version, want.version) === 0)
  }
  const newest = newestPerFamily(found)
  const [only] = newest
  if (!only || newest.length > 1) return newest
  // Two entries of one name and version (two providers of one model) stay two.
  return found.filter((model) => newer(partsOf(model).version, partsOf(only).version) === 0)
}

const EFFORT_WORDS: Readonly<Record<string, string>> = {
  'extra high': 'xhigh',
  'very high': 'xhigh',
  maximum: 'max',
  highest: 'max',
  med: 'medium',
}

function effortNamed(levels: readonly string[] | undefined, asked: string): string {
  const word = flat(asked)
  const said = EFFORT_WORDS[word] ?? word
  // The model's levels are not known: the start takes the value as it is, as the app's does.
  if (levels === undefined) return said
  if (levels.includes(said)) return said
  if (levels.length === 0) {
    throw new ToolRefusal('that model has no effort levels; leave effort out')
  }
  return theOne(
    'effort level',
    asked,
    levels,
    named(levels, said, (level) => [level, effortLevelLabel(level)]),
    (level) => level,
  )
}

// ---------------------------------------------------------------------------
// A start's choices
// ---------------------------------------------------------------------------

/** start_task's `fromDefaults`. */
export const REMEMBERED_USED_SCHEMA = {
  type: 'array',
  items: { type: 'string', enum: ['machine', 'agent', 'model', 'effort'] },
  description:
    'Which of these you did not name and were taken from what this connection remembers (set_defaults). Say so to the person.',
} as const

/** start_task's optional arguments that say what the task runs with, as the person said them. */
export const START_CHOICE_PROPERTIES = {
  agent: {
    type: 'string',
    minLength: 1,
    maxLength: 100,
    description:
      'Only when the person named a coding agent, e.g. "Claude Code", "Codex", "Grok". A model alone is enough: Podium takes the agent that offers it.',
  },
  model: {
    type: 'string',
    minLength: 1,
    maxLength: 200,
    description:
      'Only when the person named a model, in their words, e.g. "Opus", "GPT Astra", "Sonnet 5.6", or a model id. Without a version the newest is taken.',
  },
  effort: {
    type: 'string',
    minLength: 1,
    maxLength: 100,
    description:
      'How hard the model thinks, e.g. "low", "high", "max". Levels depend on the model.',
  },
  machine: {
    type: 'string',
    minLength: 1,
    maxLength: 200,
    description:
      'Only when the person named a computer: its name in Podium, the beginning of it, or "Mac", "Windows", "Linux" when they have one such machine. An offline machine is accepted; the task waits for it.',
  },
  profile: {
    type: 'string',
    minLength: 1,
    maxLength: 100,
    description:
      'Only when the person named one of their agent profiles (a saved agent, model and instructions).',
  },
} as const

/** What was picked, as the issue's own fields; an absent one is the default's to fill. */
export interface StartChoice {
  readonly agent?: string
  readonly model?: string
  readonly effort?: string
  readonly machineId?: MachineId
  /** The profile named, else the one set on the connection. */
  readonly profileId: string | null
  /** Which of these are what the connection remembers: neither the call nor the task named them. */
  readonly remembered?: readonly ChoiceField[]
}

/** What a person can choose for a task, and a connection can remember. */
export const CHOICE_FIELDS = ['machine', 'agent', 'model', 'effort'] as const
export type ChoiceField = (typeof CHOICE_FIELDS)[number]

const arg = (args: Record<string, unknown>, name: string): string | undefined => {
  const value = args[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** The model `asked` on one of `agents`, in their order; the refusal when none offers it. */
function pickModel(
  fleet: Fleet,
  machine: FleetMachine | undefined,
  agents: readonly string[],
  asked: string,
): { agent: string; model: string } {
  const first = agents[0] ?? ''
  let unclear: { agent: string; models: readonly ModelChoiceWire[] } | undefined
  for (const agent of agents) {
    const found = modelsNamed(machine?.models[agent] ?? [], asked)
    if (found.length === 1 && found[0]) return { agent, model: found[0].value }
    if (found.length > 1) unclear ??= { agent, models: found }
  }
  if (unclear) {
    const names = unclear.models.map(spokenModel)
    // Two entries of one name are told apart by their ids.
    const shown =
      new Set(names).size === names.length ? names : unclear.models.map((model) => model.value)
    throw new ToolRefusal(
      `more than one ${agentName(unclear.agent)} model fits ${literal(asked)}: ${list(shown)}`,
    )
  }
  const known = agents.flatMap((agent) => newestPerFamily(machine?.models[agent] ?? []))
  // No list to check against: an id goes through, as the ordinary start lets it.
  if (known.length === 0 && /^[\w./:-]*\d[\w./:-]*$/.test(asked)) {
    return { agent: first, model: asked }
  }
  const elsewhere = fleet.machines.filter(
    (other) =>
      other.id !== machine?.id &&
      (agents.length === 1 ? agents : other.agents.map((agent) => agent.kind)).some(
        (agent) => modelsNamed(other.models[agent] ?? [], asked).length > 0,
      ),
  )
  const where = machine ? ` on ${literal(machine.name)}` : ''
  throw new ToolRefusal(
    elsewhere.length > 0
      ? `no model ${literal(asked)}${where}; it is on ${list(elsewhere.map((other) => other.name))}: pass that as machine`
      : `no model ${literal(asked)}${where}; there is ${list(known.map(spokenModel))} (list_options shows them)`,
  )
}

/** The words the caller passed for the choices, as they were said. */
export const askedOf = (args: Record<string, unknown>) => ({
  agent: arg(args, 'agent'),
  model: arg(args, 'model'),
  effort: arg(args, 'effort'),
  machine: arg(args, 'machine'),
  profile: arg(args, 'profile'),
})

/** A filed task's own picks. */
export const choiceOf = (task: TaskPicks): StartChoice => ({
  ...(isAgentFieldSet(task.defaultAgent) ? { agent: task.defaultAgent } : {}),
  ...(isAgentFieldSet(task.defaultModel) ? { model: task.defaultModel } : {}),
  ...(isAgentFieldSet(task.defaultEffort) ? { effort: task.defaultEffort } : {}),
  ...(task.machineId ? { machineId: task.machineId } : {}),
  profileId: task.agentProfileId ?? null,
})

/** The agent `asked` names, when it can be placed on that machine (POD-9317 uses it too). */
export async function matchAgent(
  ctx: AssistantToolContext,
  asked: string,
  machineId: MachineId | null,
  use?: MachineUseResolver,
): Promise<AgentKind> {
  const agent = agentNamed(asked)
  if (machineId !== null) {
    await ctx.services.machines.requireAgentPlacement(
      machineId,
      agent,
      use ?? (await machineUse(ctx)),
    )
  }
  return agent
}

/**
 * The model and effort the words name for one agent on one machine, by that machine's last
 * report; the refusal says what fits. An effort alone is checked against `current`, the model
 * that runs (POD-9317 uses it too).
 */
export async function matchModelChoice(
  ctx: AssistantToolContext,
  input: {
    readonly agentKind: string
    readonly machineId: MachineId
    readonly model?: string
    readonly effort?: string
    readonly current?: string
  },
): Promise<{ model?: string; effort?: string }> {
  const fleet = await readFleet(ctx)
  const machine = fleet.machines.find((candidate) => candidate.id === input.machineId)
  const model = input.model
    ? pickModel(fleet, machine, [input.agentKind], input.model).model
    : undefined
  const levels = effortLevels(machine?.models[input.agentKind], model ?? input.current ?? UNSET)
  return {
    ...(model ? { model } : {}),
    ...(input.effort ? { effort: effortNamed(levels, input.effort) } : {}),
  }
}

/** The agents a model is looked for on: the one named, else the one that would run, then the rest. */
function agentsFor(
  machine: FleetMachine | undefined,
  first: string,
  named: string | undefined,
): readonly string[] {
  if (named) return [named]
  const installed = new Set(machine?.agents.map((agent) => agent.kind))
  return [
    first,
    ...BUNDLED_DESCRIPTORS.map((descriptor) => descriptor.kind).filter(
      (kind) => kind !== first && installed.has(kind),
    ),
  ]
}

// ---------------------------------------------------------------------------
// What the connection remembers
// ---------------------------------------------------------------------------

/** The remembered choices that fill what neither the call nor the task itself names. */
function rememberedFor(
  defaults: RememberedChoices,
  asked: ReturnType<typeof askedOf>,
  agentAsked: string | undefined,
  held: StartChoice,
  /** The profile the call or the task names; it brings its own agent, model and effort. */
  profile: { readonly machineId: MachineId | null } | undefined,
): Partial<Record<ChoiceField, string>> {
  const machine = asked.machine || held.machineId || profile?.machineId ? null : defaults.machineId
  if (profile) return machine ? { machine } : {}
  const taken = agentAsked ?? held.agent
  const agent = taken === undefined && held.model === undefined ? defaults.agent : null
  // A model is one agent's: it is no choice for another.
  const model =
    !asked.model && held.model === undefined && (agent ?? taken) === defaults.agent
      ? defaults.model
      : null
  const effort = !asked.effort && held.effort === undefined ? defaults.effort : null
  return {
    ...(machine ? { machine } : {}),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  }
}

/** Why remembered choices cannot be kept now, in words for the person. */
interface RememberedProblem {
  readonly field: ChoiceField
  readonly words: string
  /** Only a sign-in is missing: the choice itself still stands. */
  readonly signedOut?: true
}

/**
 * What keeps the remembered `own` from running on `machine`. A list the machine never reported
 * proves nothing, and the start decides, as it does for a name.
 */
function rememberedProblem(
  own: Partial<Record<ChoiceField, string>>,
  machine: FleetMachine | undefined,
  agent: string,
): RememberedProblem | undefined {
  if (!machine) return undefined
  const on = literal(machine.name)
  const there = machine.agents.find((each) => each.kind === agent)
  if (own.agent && machine.agents.length > 0 && !there) {
    return { field: 'agent', words: `${agentName(agent)} is not installed on ${on}` }
  }
  const models = machine.models[agent] ?? []
  const model = models.find((each) => each.value === own.model)
  if (own.model && models.length > 0 && !model) {
    return {
      field: 'model',
      words: `${agentName(agent)} on ${on} does not offer the model ${literal(own.model)}`,
    }
  }
  if (own.effort && own.model && model?.efforts && !model.efforts.includes(own.effort)) {
    return {
      field: 'effort',
      words: `${literal(spokenModel(model))} has no effort level ${literal(own.effort)}`,
    }
  }
  if (own.agent && there?.signedIn === false) {
    return { field: 'agent', words: `${agentName(agent)} is signed out on ${on}`, signedOut: true }
  }
  return undefined
}

const machineGone = async (
  { services }: Pick<ChoiceReader, 'services'>,
  id: MachineId,
): Promise<RememberedProblem> => {
  const name = (await services.machines.machineNames([id])).get(id) ?? id
  return {
    field: 'machine',
    words:
      name === id
        ? 'the machine is no longer in Podium'
        : `the machine ${literal(name)} is no longer one this Podium member can run agents on`,
  }
}

const cannotKeep = ({ field, words, signedOut }: RememberedProblem): ToolRefusal =>
  new ToolRefusal(
    `what this connection remembers cannot be used now: ${words}. Nothing was started. Tell the person. ${
      signedOut ? 'They can sign it in there. ' : ''
    }For this task alone, name another ${field}; to change what is remembered, call set_defaults with another ${field}, or with clear ["${field}"].`,
  )

/** What a connection remembers, by the names people say; `null` each: nothing. */
export interface RememberedView {
  readonly machine: string | null
  readonly agent: string | null
  readonly model: string | null
  readonly effort: string | null
}

export function rememberedView(
  defaults: RememberedChoices,
  fleet: Fleet,
  machineNames: ReadonlyMap<string, string>,
): RememberedView {
  const { machineId, agent, model, effort } = defaults
  const here = fleet.machines.find((machine) => machine.id === machineId)
  const known = (here ? [here] : fleet.machines)
    .flatMap((machine) => (agent ? (machine.models[agent] ?? []) : []))
    .find((entry) => entry.value === model)
  const name = machineId && (here?.name ?? machineNames.get(machineId))
  return {
    machine: machineId
      ? name && name !== machineId
        ? name
        : 'a machine no longer in Podium'
      : null,
    agent: agent && agentName(agent),
    model: known ? spokenModel(known) : model,
    effort,
  }
}

/**
 * WHAT TO REMEMBER from the words a person said, matched and checked as a start's are; `clear`
 * forgets first. Throws, naming what fits, and changes nothing itself: the caller stores `change`.
 * It names only the fields this call touches, so two calls at once keep each other's.
 */
export async function resolveDefaults(
  reader: ChoiceReader,
  words: Partial<Record<ChoiceField, string>>,
  clear: readonly ChoiceField[],
  stored: RememberedChoices,
): Promise<{ readonly change: Partial<RememberedChoices>; readonly signedOut: string | null }> {
  const change: { -readonly [Key in keyof RememberedChoices]?: RememberedChoices[Key] } = {}
  if (clear.includes('machine')) change.machineId = null
  if (clear.includes('agent')) change.agent = null
  // A model is its agent's, so it goes with it.
  if (clear.includes('agent') || clear.includes('model')) change.model = null
  if (clear.includes('effort')) change.effort = null
  if (!words.machine && !words.agent && !words.model && !words.effort) {
    return { change, signedOut: null }
  }
  const fleet = await readFleet(reader)
  if (words.machine) change.machineId = machineNamed(fleet, words.machine).id
  if (words.agent) {
    change.agent = agentNamed(words.agent)
    if (change.agent !== stored.agent) change.model = null
  }
  const now = () => ({ ...stored, ...change })
  const { machineId, agent } = now()
  if (machineId && !fleet.machines.some((machine) => machine.id === machineId)) {
    const { words: why } = await machineGone(reader, machineId)
    throw new ToolRefusal(`${why}; pass another machine. Nothing was changed.`)
  }
  // Without a machine the choices are checked on the one a start would take now.
  const base = await plannedFor(
    reader,
    { repoPath: '' },
    {
      ...(machineId ? { machineId } : {}),
      ...(agent ? { agent } : {}),
      profileId: reader.profileId,
    },
  )
  const machine = fleet.machines.find((candidate) => candidate.id === base.machineId)
  if (words.model) {
    const asked = words.agent ? (agent ?? undefined) : undefined
    const picked = pickModel(fleet, machine, agentsFor(machine, base.agent, asked), words.model)
    change.agent = picked.agent
    change.model = picked.model
  }
  const runs = now().agent ?? base.agent
  if (base.machineId !== null) {
    await reader.services.machines.requireAgentPlacement(
      base.machineId,
      runs as AgentKind,
      fleet.use,
    )
  }
  const levels = effortLevels(machine?.models[runs], now().model ?? UNSET)
  if (words.effort) change.effort = effortNamed(levels, words.effort)
  else if ((change.agent || change.model) && levels && !levels.includes(now().effort ?? '')) {
    // The level was the old model's.
    change.effort = null
  }
  const own = Object.fromEntries(
    Object.entries({ agent: runs, model: now().model, effort: now().effort }).filter(
      ([, value]) => value,
    ),
  )
  const problem = rememberedProblem(own, machine, runs)
  if (problem && !problem.signedOut) {
    throw new ToolRefusal(
      `${problem.words}; pass another ${problem.field} too, or clear it. Nothing was changed.`,
    )
  }
  return { change, signedOut: problem?.words ?? null }
}

/**
 * The start's choices from the words the caller passed, or the refusal that says what fits.
 * Nothing is written, so a refused start files nothing.
 *
 * THE ORDER, for each choice by itself: named in the call, the task's own pick, what the
 * connection remembers; what is left the profile and the member's defaults fill at the start. A
 * profile named in the call, or on the task, is a pick of its agent, model and effort.
 */
export async function resolveStartChoice(
  ctx: AssistantToolContext,
  args: Record<string, unknown>,
  task: {
    readonly repoPath: string
    readonly id?: IssueReport['id']
    readonly parentId?: IssueReport['id'] | null
    /** A filed task's own picks, which hold where nothing else is named. */
    readonly held?: StartChoice
    /** It has its agent already: nothing remembered is filled in any more. */
    readonly started?: boolean
  },
): Promise<StartChoice> {
  const asked = askedOf(args)
  const held = task.held ?? { profileId: ctx.principal.agentProfileId }
  const profiles =
    asked.profile || task.held?.profileId ? await ctx.services.agentProfiles.list() : []
  const profile = asked.profile
    ? theOne(
        'agent profile',
        asked.profile,
        profiles,
        named(profiles, asked.profile, (each) => [each.name]),
        (each) => each.name,
      )
    : profiles.find((each) => each.id === task.held?.profileId)
  const profileId = profile?.id ?? held.profileId
  const agentAsked = asked.agent ? agentNamed(asked.agent) : undefined
  const own = task.started
    ? {}
    : rememberedFor(ctx.connection.defaults, asked, agentAsked, held, profile)
  if (
    !asked.agent &&
    !asked.model &&
    !asked.effort &&
    !asked.machine &&
    Object.keys(own).length === 0
  )
    return { profileId }

  const fleet = await readFleet(ctx)
  const ownMachine = own.machine as MachineId | undefined
  if (ownMachine && !fleet.machines.some((machine) => machine.id === ownMachine)) {
    throw cannotKeep(await machineGone(ctx, ownMachine))
  }
  const machineId = asked.machine ? machineNamed(fleet, asked.machine).id : ownMachine
  const agentPicked = agentAsked ?? own.agent
  // What the start would run without the model and effort: its agent, and the machine whose
  // list the names are looked up in.
  const base = await plannedStart(ctx, task, {
    // Another agent or profile leaves the picks made for the old one behind, as the start does.
    ...(agentPicked || asked.profile ? {} : held),
    ...(agentPicked ? { agent: agentPicked } : {}),
    ...(asked.model || own.model ? { model: UNSET } : {}),
    ...((machineId ?? held.machineId) ? { machineId: machineId ?? held.machineId } : {}),
    profileId,
  })
  const machine = fleet.machines.find((candidate) => candidate.id === base.machineId)
  const picked = asked.model
    ? pickModel(fleet, machine, agentsFor(machine, base.agent, agentAsked), asked.model)
    : undefined
  const agent = picked?.agent ?? agentPicked
  const runs = agent ?? base.agent
  // The model named decides the agent, so the remembered one is no part of it then.
  const { agent: _agent, ...besideModel } = own
  const kept: Partial<Record<ChoiceField, string>> = picked ? besideModel : own
  const problem = rememberedProblem(kept, machine, runs)
  if (problem) throw cannotKeep(problem)
  if (base.machineId !== null) {
    await ctx.services.machines.requireAgentPlacement(base.machineId, runs as AgentKind, fleet.use)
  }
  const model = picked?.model ?? own.model
  const levels = effortLevels(machine?.models[runs], model ?? base.model)
  const fits = !levels || levels.includes(own.effort ?? '')
  // A remembered level is no choice for a model or an agent picked otherwise that lacks it.
  if (own.effort && !fits && !picked && !agentAsked && !held.agent && !held.model) {
    throw cannotKeep({
      field: 'effort',
      words: `the model a task would run has no effort level ${literal(own.effort)}`,
    })
  }
  const ownEffort = fits ? own.effort : undefined
  const effort = asked.effort ? effortNamed(levels, asked.effort) : ownEffort
  const remembered = CHOICE_FIELDS.filter(
    (field) => kept[field] && (field !== 'effort' || ownEffort),
  )
  return {
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(machineId ? { machineId } : {}),
    profileId,
    ...(remembered.length > 0 ? { remembered } : {}),
  }
}

/** The levels a model takes; without a model, any of the agent's. `undefined`: not reported. */
function effortLevels(
  models: readonly ModelChoiceWire[] | undefined,
  model: string,
): readonly string[] | undefined {
  const own = models?.find((candidate) => candidate.value === model)
  if (own || isAgentFieldSet(model)) return own?.efforts
  const reported = (models ?? []).flatMap((candidate) => candidate.efforts ?? [])
  return reported.length > 0 ? [...new Set(reported)] : undefined
}

interface PlannedTask {
  readonly repoPath: string
  readonly id?: IssueReport['id']
  readonly parentId?: IssueReport['id'] | null
}

/** What an ordinary start of this task would run now, for this member. */
export const plannedStart = async (
  ctx: AssistantToolContext,
  task: PlannedTask,
  choice: StartChoice,
) => await plannedFor(readerOf(ctx), task, choice)

async function plannedFor(
  { services, member }: ChoiceReader,
  task: PlannedTask,
  choice: StartChoice,
) {
  return await services.issues.gitWorkflow.plannedLaunch(
    {
      id: task.id ?? ('' as IssueReport['id']),
      parentId: task.parentId ?? null,
      machineId: choice.machineId ?? null,
      repoPath: task.repoPath,
      ownerUserId: member,
      createdByOnBehalfOf: member,
      agentProfileId: choice.profileId,
    },
    {
      agent: choice.agent ?? UNSET,
      model: choice.model ?? UNSET,
      effort: choice.effort ?? UNSET,
    },
    member,
  )
}

/** The choices as part of a request's identity: another model or machine is another request. */
export const choiceKey = (choice: StartChoice): string =>
  JSON.stringify([
    choice.agent ?? UNSET,
    choice.model ?? UNSET,
    choice.effort ?? UNSET,
    choice.machineId ?? null,
    choice.profileId,
  ])

/** The fields of a filed task that hold its picks. */
export type TaskPicks = Pick<
  IssueReport,
  'defaultAgent' | 'defaultModel' | 'defaultEffort' | 'agentProfileId' | 'machineId'
>

/**
 * Whether a filed task holds these choices. A start records the machine it chose on the task, so
 * a request that names no machine fits a task on any.
 */
export const holdsChoice = (
  // A row's own form: a pick never made is null there.
  task: { readonly [Key in keyof TaskPicks]: TaskPicks[Key] | null },
  choice: StartChoice,
): boolean =>
  (task.defaultAgent || UNSET) === (choice.agent ?? UNSET) &&
  (task.defaultModel || UNSET) === (choice.model ?? UNSET) &&
  (task.defaultEffort || UNSET) === (choice.effort ?? UNSET) &&
  (task.agentProfileId ?? null) === choice.profileId &&
  (choice.machineId === undefined || task.machineId === choice.machineId)

/**
 * The path that names this repository for a task pinned to `machineId`: the machine's own
 * checkout, else another machine's, from which the start brings the repository over. A path at
 * which the machine holds a DIFFERENT repository would file the task there, so it is not used.
 */
export function pathForMachine(
  rows: readonly AssistantRepo[],
  id: RepoId,
  machineId: MachineId,
): string | undefined {
  const own = rows.filter((row) => row.repoId === id)
  return (
    own.find((row) => row.machineId === machineId) ??
    own.find((row) => !rows.some((other) => other.path === row.path && other.repoId !== id))
  )?.path
}

// ---------------------------------------------------------------------------
// What a task runs with
// ---------------------------------------------------------------------------

export interface RunView {
  readonly agent: string
  readonly agentName: string
  /** The model id; null while the agent's own default runs and it has not said which. */
  readonly model: string | null
  readonly modelName: string | null
  readonly effort: string | null
  readonly machine: string | null
  readonly machineOnline: boolean | null
  /** False: the agent is signed out there, by the machine's last report. */
  readonly signedIn: boolean | null
}

export interface SessionRunView extends RunView {
  readonly sessionId: string
  readonly state: string
  readonly turn: string | null
  readonly turnState: TurnState | null
  readonly openTurn: string | null
}

const NULLABLE = { type: ['string', 'null'] } as const

export const STATE_WORDS =
  'The agent’s process, not its work: turn in get_task says whether it works or finished. queued: its machine is offline, and it starts when that is back. starting. ready: it is up and takes messages. unreachable: it was up, then its machine went offline. parked: asleep, a message wakes it. stopped.'

const RUN_PROPERTIES = {
  agent: { type: 'string', description: 'The coding agent’s id.' },
  agentName: { type: 'string', description: 'The coding agent, as people say it.' },
  model: { ...NULLABLE, description: 'The model id; null when the agent uses its own default.' },
  modelName: { ...NULLABLE, description: 'The model, as people say it.' },
  effort: { ...NULLABLE, description: 'The effort level; null when the agent decides.' },
  machine: { ...NULLABLE, description: 'The machine’s name; null until one is chosen.' },
  machineOnline: {
    type: ['boolean', 'null'],
    description: 'False: that machine is offline, and work on it waits.',
  },
  signedIn: {
    type: ['boolean', 'null'],
    description:
      'False: the agent is signed out on that machine; the person must sign it in there before it can work.',
  },
} as const

const RUN_REQUIRED = Object.keys(RUN_PROPERTIES)

/** What a task runs with, in a tool's answer. */
export const RUN_SCHEMA = {
  type: 'object',
  description: 'The agent, model, effort and machine the task runs with.',
  properties: RUN_PROPERTIES,
  required: RUN_REQUIRED,
} as const

/** get_task's `sessions`. */
export const SESSION_RUNS_SCHEMA = {
  type: 'array',
  description:
    'The agents on the task, the leading one first, each with its model, effort and machine. Empty until the first one starts.',
  items: {
    type: 'object',
    properties: {
      sessionId: { type: 'string' },
      state: {
        type: 'string',
        description: STATE_WORDS,
      },
      openTurn: {
        ...NULLABLE,
        description:
          'When the turn it is in now began, for interrupt_task; null while it is in none, as after a finished one.',
      },
      turn: { ...NULLABLE, description: 'The old name of openTurn.' },
      turnState: { ...NULLABLE, description: 'What became of its latest turn, as in turn.state.' },
      ...RUN_PROPERTIES,
    },
    required: ['sessionId', 'state', 'openTurn', 'turn', 'turnState', ...RUN_REQUIRED],
  },
} as const

interface RunFacts {
  readonly agent: string
  readonly model?: string | null
  readonly effort?: string | null
  readonly machineId?: MachineId | null
}

async function runViews(ctx: AssistantToolContext, runs: readonly RunFacts[]): Promise<RunView[]> {
  const ids = [...new Set(runs.flatMap((run) => (run.machineId ? [run.machineId] : [])))]
  if (runs.length === 0) return []
  const { machines } = ctx.services
  const [fleet, names, connected] = await Promise.all([
    readFleet(ctx),
    machines.machineNames(ids),
    machines.connectedSet(),
  ])
  return runs.map((run) => {
    const id = run.machineId ?? undefined
    const model = isAgentFieldSet(run.model) ? run.model : null
    // What the machine last reported, as list_options shows it; it stays known while offline.
    const machine = fleet.machines.find((candidate) => candidate.id === id)
    const known = machine?.models[run.agent]?.find((candidate) => candidate.value === model)
    return {
      agent: run.agent,
      agentName: agentName(run.agent),
      model,
      modelName: known ? spokenModel(known) : model,
      effort: isAgentFieldSet(run.effort) ? run.effort : null,
      machine: id ? (names.get(id) ?? null) : null,
      machineOnline: id ? connected.has(id) : null,
      signedIn: machine?.agents.find((agent) => agent.kind === run.agent)?.signedIn ?? null,
    }
  })
}

/** What `issues.get` says of a session, as far as it is read here. */
interface LiveSession {
  readonly sessionId: SessionId
  readonly status?: string
  readonly machineId?: MachineId
  readonly agentState?: AgentState
  readonly activityAt?: string
}

/** The agents seated on a task, as their turns are read (`turnOf`). */
export function turnSeats(
  task: { readonly sessions?: readonly LiveSession[] },
  node: Pick<IssueDeckNode, 'sessions'>,
): (TurnSeat & { readonly activityAt?: string | undefined })[] {
  const live = new Map((task.sessions ?? []).map((session) => [session.sessionId, session]))
  return node.sessions.map(({ sessionId, word, status }) => {
    const row = live.get(sessionId)
    // The row's own status: the deck shows both a start and a run as reconnecting.
    return {
      sessionId,
      word,
      status: row?.status ?? status,
      agentState: row?.agentState,
      activityAt: row?.activityAt,
    }
  })
}

/** The states in which a turn is open. */
const IN_TURN: ReadonlySet<string> = new Set(['working', 'blocked'])

/** The agents seated on a task (the deck's seats and order) with what each runs on. */
export async function sessionRuns(
  ctx: AssistantToolContext,
  task: IssueReport & { readonly sessions?: readonly LiveSession[] },
  node: Pick<IssueDeckNode, 'sessions'>,
): Promise<SessionRunView[]> {
  const live = new Map((task.sessions ?? []).map((session) => [session.sessionId, session]))
  const views = await runViews(
    ctx,
    node.sessions.map((session) => ({
      agent: session.agentKind,
      model: session.model ?? null,
      effort: session.effort ?? null,
      machineId: live.get(session.sessionId)?.machineId ?? task.machineId ?? null,
    })),
  )
  return turnSeats(task, node).flatMap((seat, index) => {
    const view = views[index]
    if (!view) return []
    const agent = seat.agentState
    const openTurn = agent && IN_TURN.has(agent.state) ? (agent.turnStartedAt ?? null) : null
    return [
      {
        sessionId: seat.sessionId,
        state: agentStateOf(seat.status, view.machineOnline),
        openTurn,
        turn: openTurn,
        turnState: turnOf(seat)?.state ?? null,
        ...view,
      },
    ]
  })
}

/**
 * What the task runs with: its leading agent, or before that starts, what its start will run.
 * `state` tells an agent that runs from one that waits for its machine.
 */
export async function taskRun(
  ctx: AssistantToolContext,
  task: IssueReport,
  node: Pick<IssueDeckNode, 'sessions'>,
): Promise<{ readonly run: RunView; readonly state: string } | null> {
  const [first] = await sessionRuns(ctx, task, node)
  if (first) {
    const { sessionId: _id, state, openTurn: _open, turn: _turn, turnState: _state, ...run } = first
    return { run, state }
  }
  // A pick a machine stopped offering since is the start's to report, on the task.
  const planned = await plannedStart(
    ctx,
    { id: task.id, repoPath: task.repoPath, parentId: task.parentId ?? null },
    choiceOf(task),
  ).catch((error: unknown) => {
    if (error instanceof ModelValidationError) return null
    throw error
  })
  if (planned === null) return null
  const [run] = await runViews(ctx, [planned])
  if (!run) return null
  return { run, state: run.machineOnline === false ? 'queued' : 'starting' }
}

/**
 * Whether an agent's process is up, for a reader who knows no session states: from the status its
 * row holds and whether its machine is linked now. Nothing on an offline machine reads as ready.
 * What the agent does is its turn (`turnOf`): a process that is up may have finished long ago.
 */
export function agentStateOf(status: string, machineOnline: boolean | null): string {
  switch (status) {
    case 'starting':
      return machineOnline === false ? 'queued' : 'starting'
    case 'live':
      return machineOnline === false ? 'unreachable' : 'ready'
    // A status already shown for an offline machine, with no row at hand to say more.
    case 'reconnecting':
      return 'unreachable'
    case 'hibernated':
      return 'parked'
    case 'exited':
      return 'stopped'
    default:
      return status
  }
}

/** The word a text line opens with: Podium's own, unless its agent only waits for a machine. */
export const stateLabel = (wordLabel: string, agentState: string | null | undefined): string =>
  // Queued follows from the start that waits for its machine, not from the word it has meanwhile.
  agentState === 'queued' &&
  (wordLabel === TASK_WORD_LABEL.idle ||
    wordLabel === TASK_WORD_LABEL.working ||
    wordLabel === TASK_WORD_LABEL.waiting)
    ? 'Queued'
    : wordLabel !== TASK_WORD_LABEL.working
      ? wordLabel
      : agentState === 'unreachable'
        ? 'Unreachable'
        : wordLabel

/** start_task's `agentState`. */
export const AGENT_STATE_SCHEMA = {
  type: ['string', 'null'],
  description: `${STATE_WORDS} failed: it did not start, see failure.`,
} as const

/** One line of text: `Claude Code, "Opus 5.5", effort "high", on "Mac"`. Reported names are
 *  quoted, so none can start a line of its own. */
export function runLine(run: RunView): string {
  const parts = [
    run.agentName,
    run.modelName ? literal(run.modelName) : 'its default model',
    ...(run.effort ? [`effort ${literal(run.effort)}`] : []),
    ...(run.machine ? [`on ${literal(run.machine)}`] : []),
  ]
  return parts.join(', ')
}
