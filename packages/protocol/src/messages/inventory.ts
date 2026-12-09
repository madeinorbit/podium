import { z } from 'zod'

/**
 * Maximum age of a model list shown in a selector.
 *
 * Shared by the server SWR cache and every web/mobile client so one layer cannot
 * quietly keep a catalog "fresh" longer than another layer promises to recheck it.
 * Probing shells out to every installed harness, so five minutes keeps new models
 * prompt without turning each menu open into a process fan-out.
 */
export const MODEL_CATALOG_MAX_AGE_MS = 5 * 60_000

// AgentInventory / ToolInventory / Inventory live in @podium/model (POD-300),
// inside the per-machine fact group. What stays here is the FRAMES.

/** One selectable model. Mirrors `ModelChoice` in @podium/harness. */
export const ModelChoiceWire = z.object({
  value: z.string(),
  label: z.string(),
  /** Effort levels this model supports when the source reports them
   *  authoritatively; absent = unknown (the web falls back to its agent-level list). */
  efforts: z.array(z.string()).optional(),
})
export type ModelChoiceWire = z.infer<typeof ModelChoiceWire>

// ── Served harness descriptor (POD-4475, spec §4.2/§4.7) ────────────────────
// DATA, never code: label, brand, icon, catalog, login copy and the client
// subset of capability flags. The object strips unknown keys on parse
// (default zod behaviour) so a newer daemon's extra fields never break an
// older client; every field but the identity/capability/catalog core is
// optional so a missing one still renders. `liveMerge` and `schemaVersion`
// are plain data the client matches by value with a documented default — a
// newer spelling parses and renders the fields the client already knows.

/** Chip ground + mark ink as hex/rgba strings (mobile KIND_TONE verbatim). */
export const HarnessDescriptorBrandWire = z.object({
  bg: z.string().min(1),
  fg: z.string().min(1),
})
export type HarnessDescriptorBrandWire = z.infer<typeof HarnessDescriptorBrandWire>

/** Serializable mark: the brand path clients draw with their own svg element. */
export const HarnessDescriptorIconWire = z.object({
  id: z.string().min(1),
  viewBox: z.string().min(1),
  d: z.string().min(1),
})
export type HarnessDescriptorIconWire = z.infer<typeof HarnessDescriptorIconWire>

/**
 * The CLIENT subset of implemented flags (§4.7 fact one). Daemon-internal
 * capabilities (hook layout, observation protocol, driver families) are never
 * served: the client needs to know which controls to draw, not how the
 * machine drives them.
 */
export const HarnessDescriptorCapabilitiesWire = z.object({
  argvPrompt: z.boolean(),
  effort: z.boolean(),
  systemPrompt: z.boolean(),
  /** Whether the harness accepts an override for its own helpers' model. */
  subagentModel: z.boolean().optional(),
})
export type HarnessDescriptorCapabilitiesWire = z.infer<typeof HarnessDescriptorCapabilitiesWire>

/** Static catalog + the live-merge rule as data (uniform today, widenable). */
export const HarnessDescriptorCatalogWire = z.object({
  models: z.array(ModelChoiceWire),
  efforts: z.array(z.string()),
  liveMerge: z.string(),
})
export type HarnessDescriptorCatalogWire = z.infer<typeof HarnessDescriptorCatalogWire>

export const HarnessDescriptorLoginWire = z.object({
  command: z.string().nullish(),
  installHint: z.string().nullish(),
  signedOutHint: z.string().nullish(),
})
export type HarnessDescriptorLoginWire = z.infer<typeof HarnessDescriptorLoginWire>

export const HarnessDescriptorDefaultsWire = z.object({
  model: z.string().nullish(),
  effort: z.string().nullish(),
  /**
   * Headed-create panel intent (POD-4541): stated per harness in
   * `adapters/<harness>/descriptor.ts` (`'native'` for OpenCode, absent
   * elsewhere). Optional on the wire — a missing or unknown value renders as
   * today (no override). A plain string (not an enum) so a newer spelling
   * still parses; clients act only on the values they know.
   */
  panelMode: z.string().nullish(),
})
export type HarnessDescriptorDefaultsWire = z.infer<typeof HarnessDescriptorDefaultsWire>

/** §4.7 fact two: what THIS machine can provide (installed, logged in). */
export const HarnessDescriptorAvailableWire = z.object({
  installed: z.boolean(),
  loggedIn: z.boolean(),
})
export type HarnessDescriptorAvailableWire = z.infer<typeof HarnessDescriptorAvailableWire>

/** One support-matrix row (§4.7 fact one's derivation, reasons omitted). */
export const HarnessDescriptorSectionWire = z.object({
  section: z.string().min(1),
  supported: z.boolean(),
})
export type HarnessDescriptorSectionWire = z.infer<typeof HarnessDescriptorSectionWire>

/**
 * One credential type a harness accepts and how it is delivered (credential
 * management spec §5; `AcceptedCredential` in `@podium/model`). OPEN on the
 * wire: `type` and `deliver.kind` are plain strings, so a newer daemon's type
 * id or delivery kind still parses on an older client, which matches only the
 * ids its own registry knows.
 */
export const HarnessDescriptorAcceptWire = z.object({
  type: z.string().min(1),
  deliver: z.object({
    kind: z.string().min(1),
    /** The environment variable, for `env` delivery. */
    variable: z.string().min(1).optional(),
  }),
  /** The drivers this line holds for. Absent: every driver of the harness. */
  drivers: z.array(z.string().min(1)).optional(),
})
export type HarnessDescriptorAcceptWire = z.infer<typeof HarnessDescriptorAcceptWire>

export const HarnessDescriptorWire = z.object({
  /** Wire schema version. A plain number (not a literal) so a newer version
   *  still parses — the client renders the fields it knows. */
  schemaVersion: z.number(),
  /** OPEN harness id: a kind this build never heard of still renders. */
  kind: z.string().min(1),
  /** Vendor backend label (POD-4529): stated per harness in
   *  `adapters/<harness>/descriptor.ts`, read by the Accounts hub. Optional
   *  on the wire (POD-4542): a daemon at the POD-4475 build serves no such
   *  field, and the schema widens the parser first (§5) — a missing value
   *  falls back to `kind` via the one `providerOf` rule in
   *  `@podium/harness/browser`, never a second rule. The served builder and
   *  the bundled snapshot keep emitting it always. */
  provider: z.string().min(1).optional(),
  label: z.string().min(1),
  shortLabel: z.string().min(1),
  /**
   * Two-letter compact mark for constrained meters (POD-4737). Optional on
   * the wire (like `provider` above, POD-4542): a daemon predating the field
   * still parses, and every reader resolves a missing value through the one
   * `markOf` rule in `@podium/harness/browser` — the generic initialism —
   * rather than a second table. The served builder and the bundled snapshot
   * keep emitting it always.
   */
  mark: z.string().min(1).optional(),
  icon: HarnessDescriptorIconWire,
  /** Null = neutral chip (inherits the surrounding tone). */
  brand: HarnessDescriptorBrandWire.nullish(),
  capabilities: HarnessDescriptorCapabilitiesWire,
  catalog: HarnessDescriptorCatalogWire,
  login: HarnessDescriptorLoginWire.nullish(),
  defaults: HarnessDescriptorDefaultsWire.nullish(),
  /** Absent = unknown (bundled fallback, no machine connected): render enabled. */
  available: HarnessDescriptorAvailableWire.nullish(),
  /** Served-only matrix derivation; absent offline (still renders). */
  sections: z.array(HarnessDescriptorSectionWire).nullish(),
  /**
   * The credential types this harness accepts (plan Task 1). A daemon from
   * before the field sends none, which parses as an empty list: that harness
   * is offered no credential, only "no credential".
   */
  accepts: z.array(HarnessDescriptorAcceptWire).default([]),
})
export type HarnessDescriptorWire = z.infer<typeof HarnessDescriptorWire>

// ── The machine's inventory as machine reports (POD-8005) ──────────────────
// The inventory and the served descriptors are two value kinds of machine
// report (`machine-reports.ts`, `machineInventory` and
// `machineHarnessDescriptors`): the daemon sets them when its probe finds them
// changed, they wait on the machine until the server saved them, and the server
// never asks for them. A person's "check again now" is the machine command
// `machine.refresh` (`machine-commands.ts`).

/** The largest inventory body: about 15 KiB with five homes per harness; room for many more. */
export const MACHINE_INVENTORY_REPORT_MAX_BYTES = 128 * 1024

/** The largest descriptor list: about 22 KiB for seven harnesses. */
export const MACHINE_HARNESS_DESCRIPTORS_REPORT_MAX_BYTES = 256 * 1024

/**
 * The body of a `machineHarnessDescriptors` report: one served descriptor per
 * harness this daemon's build knows (POD-4475), adapter DATA plus this
 * machine's availability, so client apps render harnesses they never shipped.
 * Carries the first two §4.7 capability facts (implemented + available on this
 * machine); effective-for-this-session is never a descriptor field.
 */
export const MachineHarnessDescriptorsReport = z.object({
  descriptors: z.array(HarnessDescriptorWire),
})
export type MachineHarnessDescriptorsReport = z.infer<typeof MachineHarnessDescriptorsReport>

// ── Live model enumeration (POD-1466). Shaped differently from the inventory
// above: inventory is a per-machine fact the daemon reports when it changed,
// while the model lists are probed only when a client opens a picker — so this
// pair is REQUEST-CORRELATED
// (`requestId`) and settles through the one daemon-request broker.
//
// Which models a harness offers is a fact about the machine whose CLIs answered,
// so only that machine's daemon can produce it. `machineId` is NOT on the wire:
// the answering machine comes from the authenticated transport (daemon-mux), the
// same rule every other daemon frame follows.

// server -> daemon: "probe your local agent CLIs and tell me what they offer".
export const ModelProbeRequestMessage = z.object({
  type: z.literal('modelProbeRequest'),
  requestId: z.string(),
})
export type ModelProbeRequestMessage = z.infer<typeof ModelProbeRequestMessage>

// daemon -> server: the probe's result, keyed by agent kind. An agent that could
// not be enumerated (CLI absent, not logged in, timeout) is simply absent.
export const ModelProbeResultMessage = z.object({
  type: z.literal('modelProbeResult'),
  requestId: z.string(),
  byAgent: z.record(z.string(), z.array(ModelChoiceWire)),
  /**
   * The same per Podium home (credential management §10): home id → agent
   * kind → models, for the homes this daemon holds. `byAgent` stays the
   * harness's own directory, so an older server reads what it read before.
   */
  byHome: z.record(z.string(), z.record(z.string(), z.array(ModelChoiceWire))).optional(),
})
export type ModelProbeResultMessage = z.infer<typeof ModelProbeResultMessage>
