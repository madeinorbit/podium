/**
 * Labs feature-flag registry + pure resolver.
 *
 * Shared by server and web. Visibility controls where a flag appears in
 * Settings → Labs; enablement always defaults off unless config or
 * a listed user toggle turns it on.
 */

export type FeatureVisibility = 'hidden' | 'development' | 'edge' | 'stable'

export interface FeatureDefinition {
  /** Stable kebab-case id — the key used in config.json and settings. Never renamed. */
  id: string
  /** User-facing name shown in Settings → Labs. */
  name: string
  /** User-facing description shown under the name. */
  description: string
  /** Where the flag appears in Labs (see design doc). */
  visibility: FeatureVisibility
}

export const FEATURES = [
  {
    id: 'workflows',
    name: 'Workflows',
    description: 'Multi-step agent pipelines in their own mode.',
    visibility: 'edge',
  },
  {
    id: 'automations',
    name: 'Automations',
    description: 'Scheduled and triggered agent runs.',
    visibility: 'edge',
  },
  {
    id: 'git-panel',
    name: 'Git panel',
    description: 'Branch and diff state beside each session.',
    visibility: 'edge',
  },
  {
    id: 'messages-panel',
    name: 'Messages panel',
    description: 'Agent-to-agent mail in the right dock.',
    visibility: 'edge',
  },
  {
    // The ONE switch for search (PDM-25). Beyond the palette it also decides
    // whether the server builds the full-text index at all: with it off there are
    // no fts5 triggers on `conversations` and no transcript indexing, and search
    // falls back to LIKE. Read at boot, so a change lands on the next start.
    id: 'command-palette',
    name: 'Search everything (Cmd+K)',
    description: 'Takes effect after the server restarts.',
    visibility: 'edge',
  },
  {
    id: 'session-handoff',
    name: 'Session handoff',
    description: 'Move a running session to another agent.',
    visibility: 'edge',
  },
  {
    id: 'shipping',
    name: 'Shipping',
    description: 'Release trains for landed tasks.',
    visibility: 'edge',
  },
  {
    // POD-7211. A session marked as a Concertmaster shows a curated chat (only
    // what its agent sends with `podium concertmaster say`, the person's own
    // messages and the agent's open asks) instead of the transcript and the
    // CLI. Off: a marked session shows as any other session, the mark cannot be
    // set, and the agent commands refuse.
    id: 'concertmaster',
    name: 'Concertmaster',
    description:
      'An agent you talk to like a teammate: a curated chat and a list of what it needs from you.',
    visibility: 'edge',
  },
  {
    id: 'runtime-drivers',
    name: 'Headless agents',
    description: 'Run some agents without a terminal.',
    visibility: 'stable',
  },
  {
    // POD-1882. Controls that exist to develop PODIUM ITSELF, not to run it:
    // the Development update channel in Settings → Updates and the per-machine
    // update-source selectors in Settings → Updates. `stable` visibility on
    // purpose — a developer's install is usually a released build, so the flag
    // has to be listable there or it could never be turned on. Off by default,
    // and turning it off never discards a stored per-machine override.
    id: 'podium-development',
    name: 'Podium development',
    description: 'Tools for people working on Podium itself.',
    visibility: 'stable',
  },
  {
    // The shipwright repair engine (`apps/server/src/modules/shipping/shipwright.ts`)
    // is COMPLETE AND DORMANT: `ShipwrightService` is constructed nowhere outside its
    // own test, and the shipping service never names it. So the account this control
    // writes to `roles.shipwright` is a preference nothing reads.
    //
    // `hidden` rather than `edge` ON PURPOSE — the gate is not about release channel
    // but about whether the reader can act on what they see. An edge user toggling an
    // account for an engine that cannot run is offered a decision with no effect,
    // which is worse than an absent control. Dev installs get it so the picker stays
    // exercisable while the real shipwright UI is built; that UI is what should widen
    // this, in the same change that wires the engine up.
    id: 'shipwright',
    name: 'Shipwright',
    description:
      'Show the Shipwright account picker in agent settings. The bounded shipping-repair engine is not wired up yet, so the chosen account is stored but never used.',
    visibility: 'hidden',
  },
  {
    // POD-7979. Off: a client behind by any number of changes replays them all
    // over `/sync/delta`. On: past the threshold in config.json `sync.deltaGapCutoff`
    // (default 17,000 changes) the delta and the socket resume are refused and the
    // client reloads instead. Read per request; no restart needed.
    id: 'sync-delta-gap-cutoff',
    name: 'Delta gap cutoff',
    description:
      'A device that has missed more changes than a full reload would cost reloads instead of replaying them.',
    visibility: 'hidden',
  },
  {
    // POD-7981. Off: `/sync/delta` sends every change in the range. On: it sends each
    // changed record once, in its last state in the range (plus every row carrying
    // command provenance), and refuses a range of more changes than config.json
    // `sync.deltaCollapseScanBound` (default 200,000) as `gap-too-large`. No client change;
    // read per request, no restart needed.
    id: 'sync-delta-collapse',
    name: 'Collapsed delta catch-up',
    description:
      'A device catching up after an absence receives each changed record once, in its latest state, instead of every change in between.',
    visibility: 'hidden',
  },
] as const satisfies readonly FeatureDefinition[]

export type FeatureId = (typeof FEATURES)[number]['id']

export interface FeatureResolveInput {
  /** config.json features[id] */
  configValue?: boolean
  /** settings.experimental[id] */
  userValue?: boolean
  channel: 'stable' | 'edge'
  devMode: boolean
  /** Packaged development version with the Podium development feature enabled. */
  developmentAudience?: boolean
}

export interface FeatureState {
  /** Appears in Settings → Labs for this install. */
  listed: boolean
  enabled: boolean
  source: 'config' | 'user' | 'default'
  /** Config override present → UI toggle disabled. */
  locked: boolean
}

/**
 * Pure feature resolve rules:
 * - source dev lists all; development requires its audience; stable lists all
 *   releases; edge requires the edge channel
 * - configValue present → enabled/source/locked from config (force on or off)
 * - else listed && userValue present → user toggle
 * - else default off
 */
export function resolveFeatureState(
  def: FeatureDefinition,
  input: FeatureResolveInput,
): FeatureState {
  const listed =
    input.devMode ||
    (def.visibility === 'development' && input.developmentAudience === true) ||
    def.visibility === 'stable' ||
    (def.visibility === 'edge' && input.channel === 'edge')

  if (input.configValue !== undefined) {
    return {
      listed,
      enabled: input.configValue,
      source: 'config',
      locked: true,
    }
  }

  if (listed && input.userValue !== undefined) {
    return {
      listed,
      enabled: input.userValue,
      source: 'user',
      locked: false,
    }
  }

  return {
    listed,
    enabled: false,
    source: 'default',
    locked: false,
  }
}

// ---------------------------------------------------------------------------
// What a server says about its flags, and what the app resolves from it
// (POD-6677; design POD-5620 §1.6)
// ---------------------------------------------------------------------------

/** One flag as the connected server's build defines it, with its config.json
 *  override when the server's config sets one. */
export interface ServerFeatureFlag extends FeatureDefinition {
  /** config.json `features[id]`: forces the flag on or off and locks its toggle. */
  readonly config?: boolean
}

/**
 * THE SERVER'S OWN FEATURE FACTS, on every connect in `welcome`. They describe
 * the server build and its config, and change only when the server is upgraded
 * or reconfigured; the operator's experimental toggles and the stored update
 * channel are instance preferences and reach the app as the synced
 * `instancePreferences` record. {@link resolveFeatureStates} joins the two.
 */
export interface ServerFeatureFacts {
  /** A source build (no packaged version): every flag is listed. */
  readonly devMode: boolean
  /** A development-channel build: `development` flags are listed once the
   *  instance turns `podium-development` on. */
  readonly developmentBuild: boolean
  /** The update channel the environment or config.json forces, above the
   *  instance preference; absent when neither does. */
  readonly channel?: 'stable' | 'edge' | 'dev'
  /** The flags this build defines, in its registry order. */
  readonly flags: readonly ServerFeatureFlag[]
}

/** One flag resolved: its definition and its state. */
export interface FeatureStateWire extends FeatureState {
  id: string
  name: string
  description: string
  visibility: FeatureVisibility
}

/** Every flag resolved for one install: what Settings → Labs shows. */
export interface FeatureStates {
  devMode: boolean
  channel: 'stable' | 'edge'
  flags: FeatureStateWire[]
}

/** The instance preferences the resolution reads. */
export interface FeatureInstanceInput {
  /** `experimental`: the operator's toggles. */
  readonly experimental?: Readonly<Record<string, boolean>>
  /** `deployment.updateChannel`: the stored channel, below env and config.json. */
  readonly updateChannel?: 'stable' | 'edge' | 'dev'
}

/**
 * Resolve every flag from the server's facts and the instance's preferences.
 * The server's own gate (`getFeatureStates`) and every app resolve through this
 * one function, so the app and the server never disagree about a flag.
 */
export function resolveFeatureStates(
  facts: ServerFeatureFacts,
  instance: FeatureInstanceInput,
): FeatureStates {
  const { devMode } = facts
  // Release-channel visibility has two tiers, so the `dev` fleet channel
  // (POD-1882) folds into `edge`: it is strictly more permissive than edge.
  const fleetChannel = facts.channel ?? instance.updateChannel ?? 'stable'
  const channel: 'stable' | 'edge' = fleetChannel === 'stable' ? 'stable' : 'edge'
  const user = instance.experimental ?? {}
  const development = facts.flags.find((flag) => flag.id === 'podium-development')
  const developmentAudience =
    facts.developmentBuild &&
    development !== undefined &&
    resolveFeatureState(development, {
      configValue: development.config,
      userValue: user['podium-development'],
      channel,
      devMode,
    }).enabled
  const flags = facts.flags.map((def): FeatureStateWire => {
    const state = resolveFeatureState(def, {
      configValue: def.config,
      userValue: user[def.id],
      channel,
      devMode,
      developmentAudience,
    })
    return {
      id: def.id,
      name: def.name,
      description: def.description,
      visibility: def.visibility,
      ...state,
    }
  })
  return { devMode, channel, flags }
}

/**
 * THE FACTS AN APP USES BEFORE ITS FIRST `welcome` (started offline): this
 * app's own registry, every flag listed and none locked, so each flag follows
 * the operator's saved toggle. Nothing the server's config forces is known
 * until it answers.
 */
export const OFFLINE_FEATURE_FACTS: ServerFeatureFacts = {
  devMode: true,
  developmentBuild: false,
  flags: FEATURES,
}
