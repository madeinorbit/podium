/**
 * Agent / harness identity vocabulary — the ONE definition site (POD-303).
 *
 * Relocated from `@podium/protocol`'s `messages/terminal.ts` and
 * `messages/harness.ts`: the enums at POD-300, and `HarnessId` /
 * `BuiltinHarnessKind` here at POD-303, so the whole vocabulary lives at L0 with
 * nothing above it holding a second copy. `@podium/protocol` re-exports these
 * names verbatim, so every existing import site keeps working.
 *
 * This file is the IDENTITY half of harness identity. The BEHAVIOUR half —
 * per-kind capability flags and launch commands — deliberately stays out of L0:
 * it lives in `@podium/harness`'s `AgentManifest` registry, which is what the
 * architecture manifest's harness axiom enforces.
 *
 * ## Open on the wire, closed in-repo
 *
 * Two names, because there are two different jobs:
 *
 * | Name | Openness | Job |
 * |---|---|---|
 * | {@link HarnessId} | OPEN — any non-empty string | the canonical cross-layer and wire identity |
 * | {@link BuiltinHarnessKind} | CLOSED — this build's five | compile-time totality of the manifest registry |
 *
 * Narrow from the first to the second ONLY through
 * {@link isBuiltinHarnessKind} (or a lookup that returns `undefined`), never with
 * a cast and never with a fallback entry.
 */

import { z } from 'zod'

export const AgentKind = z.enum([
  'claude-code',
  'codex',
  'grok',
  'opencode',
  'cursor',
  'pi',
  'antigravity',
  'shell',
])
export type AgentKind = z.infer<typeof AgentKind>

/** Type guard for the wire kind (superagent metadata, hook payloads, …). */
export function isAgentKind(v: unknown): v is AgentKind {
  return typeof v === 'string' && (AgentKind.options as readonly string[]).includes(v)
}

/** The non-interactive harness surfaces the daemon can drive (AgentKind minus 'shell'). */
export const HarnessAgent = z.enum([
  'claude-code',
  'codex',
  'grok',
  'opencode',
  'cursor',
  'pi',
  'antigravity',
])
export type HarnessAgent = z.infer<typeof HarnessAgent>

/** Named identity for data consumers that cannot use the hyphenated enum member
 * as a property. Behavior still belongs in the harness adapter. */
export const CLAUDE_CODE_HARNESS_KIND = HarnessAgent.enum['claude-code']

/**
 * Product policy (POD-4737): Claude is the default for new work. The one
 * named home for the default harness — settings, launch sheets and demo
 * fixtures read this instead of restating a literal or taking a registry
 * position (which would silently change the default on a reorder).
 */
export const DEFAULT_HARNESS_AGENT: HarnessAgent = 'claude-code'

/**
 * The OPEN, canonical cross-layer and wire identity of a harness: "what software
 * is this?" Any non-empty string is a valid `HarnessId`, because a newer peer may
 * name a harness this build has never heard of, and the older side must degrade
 * gracefully rather than reject the frame. On the wire a `HarnessId` always
 * travels with a serialized capability descriptor so a consumer can render a
 * harness it cannot name.
 *
 * NOT A PRINCIPAL. `HarnessId` answers "what software is this"; it never answers
 * "who is acting, and for whom". That second question is the ADR 9 D5 agent
 * PRINCIPAL — `(agentIdentity, onBehalfOf: UserId, scope)`, whose effective
 * rights are its scope intersected with its human's CURRENT rights resolved live
 * at every apply, and whose lifecycle is `SessionBinding` (POD-323, Phase 5). The
 * two are different things that would otherwise share the phrase "agent identity"
 * and get wired together by someone who read only one of them. Accordingly,
 * neither `HarnessId` nor `AgentManifest` (@podium/harness) carries an owner, a
 * delegation reference, a visibility class, or any other authorization concept —
 * and neither should ever grow one. Authorization over harnesses is a fact about
 * a MACHINE, not about the software: see below.
 *
 * NOT AN AVAILABILITY ANSWER EITHER. A `HarnessId` says a harness exists as a
 * concept; it says nothing about whether it can be run anywhere. "claude-code is
 * installed on machine X, at this version, logged in as whom" is a PER-MACHINE
 * FACT, and per readiness §3.1.1/§3.1.4 (and ADR 1 Amendment 1 D13.5) every fact
 * about a machine is **owned compute** that inherits that machine's scoping
 * rather than carrying its own. The two halves are deliberately separate types in
 * separate places:
 *   - STATIC, tenant-wide, totality-checked: `AgentManifest` keyed by
 *     {@link BuiltinHarnessKind} (@podium/harness) — in-repo code, identical for
 *     everyone, principal-free.
 *   - RESOLVED, per-machine, scoped: `AgentInventory` / `Inventory` inside
 *     `MachineWire` (./machine.ts), and the availability projection over them in
 *     ../predicates/machine-selection.ts.
 * Collapsing them into one table makes that scoping unexpressible; keep them two.
 */
export const HarnessId = z.string().min(1).brand<'HarnessId'>()
export type HarnessId = z.infer<typeof HarnessId>

/**
 * The CLOSED set of harnesses this build ships a manifest for. It exists for
 * exactly ONE reason: compile-time totality of the builtin manifest registry
 * (`Record<BuiltinHarnessKind, AgentManifest>` in @podium/harness), so adding a
 * harness without declaring its manifest is a compile error. It is deliberately
 * NOT the wire type — third-party runtime plugin registration is not a goal, but
 * receiving an unknown harness name from a newer peer very much is.
 *
 * Today it is an ALIAS of {@link HarnessAgent} — there is no second copy to
 * drift. It is named separately because the two have different JOBS: when the
 * registry and the wire vocabulary diverge, this is the name the registry keeps.
 *
 * `'shell'` is deliberately ABSENT, and that asymmetry with {@link AgentKind} is
 * load-bearing rather than an oversight: a shell IS a spawnable kind, and is NOT
 * a harness (no CLI conventions, no transcript, no resume kind, no observer).
 * Giving `shell` an all-unsupported manifest to "tidy" this reads reasonable and
 * is wrong — it would admit a non-harness to every registry totality check.
 */
export type BuiltinHarnessKind = HarnessAgent

/** The closed set as values, for iteration and totality tests. */
export const BUILTIN_HARNESS_KINDS: readonly BuiltinHarnessKind[] = HarnessAgent.options

/**
 * The narrowing gate between the open wire type and the closed registry. EVERY
 * lookup of a wire-supplied harness name must pass through this (or through the
 * registry's own `undefined`-returning lookup) so an unknown harness degrades to
 * "no manifest, capabilities unknown" instead of falling through to a default
 * that silently behaves like some other CLI.
 *
 * Degradation, not rejection, and not a throw. A closed `switch` with no default,
 * or a helper that throws on an unrecognized id, converts "silently mishandles an
 * unknown harness" into "crashes on it" — which is not an improvement.
 */
export function isBuiltinHarnessKind(id: string): id is BuiltinHarnessKind {
  return (BUILTIN_HARNESS_KINDS as readonly string[]).includes(id)
}

// ---------------------------------------------------------------------------
// Derived closed subsets (POD-4414 §5, issue 4.2).
//
// `HarnessAgent` above is the ONE closed set of harness names. The schemas
// below used to restate its members — or a slice of them — as their own
// `z.enum([...])` literals, which is how a seventh harness silently passes one
// gate and fails another. Each slice now lives here, beside the definition,
// and every schema derives via `z.enum(SLICE)` so the wire is byte-identical
// and the membership has exactly one home.
//
// Slices that coincide today stay separate consts: capability membership
// evolves per concern (a harness gains usage harvest before it gains handoff),
// and sharing one const would couple unrelated wire compat.
// ---------------------------------------------------------------------------

/** Harnesses with token-usage cost transcripts. Read by `CostHarness`
 *  (entities/cost.ts). */
export const COST_HARNESS_KINDS = ['claude-code', 'codex', 'grok', 'antigravity'] as const

/**
 * The harness whose cost attribution is complete — every transcript that
 * carries usage has a conversation-segment row, including `subagents/` files.
 * `floorOf` (entities/cost.ts) hedges to `partial` for any other harness.
 */
export const COST_FULL_ATTRIBUTION_HARNESS: BuiltinHarnessKind = 'claude-code'

/** Harnesses whose subscription login lives in a relocatable directory. The
 * home protocol derives its closed wire vocabulary from this slice; a harness
 * added after the first two is asked for a home only by a daemon that offers
 * its own capability (`homeCapabilities`, protocol homes.ts). */
export const HOME_HARNESS_KINDS = [
  'claude-code',
  'codex',
  'grok',
  'pi',
  'antigravity',
  'opencode',
] as const

/** Harnesses whose sessions can be exported and resumed elsewhere. Read by
 *  the handoff manifest (entities/handoff.ts) and the handoff-availability
 *  predicate (predicates/machine-handoff.ts). */
export const HANDOFF_HARNESS_KINDS = ['claude-code', 'codex'] as const

/** Harnesses that can move to a cloud runtime. Read by `CloudAgentKind`
 *  (apps/server cloud-runtime) and the cloud-movable gate (cloud/service via
 *  `harnessSupportsCloud`). Separate from {@link HANDOFF_HARNESS_KINDS} on
 *  purpose: the two coincide today, but capability membership evolves per
 *  concern, and sharing one const would couple unrelated wire compat. */
export const CLOUD_HARNESS_KINDS = ['claude-code', 'codex'] as const

/** Harnesses the usage harvest reads. Read by `UsageSourceWire`
 *  (entities/machine.ts). */
export const USAGE_HARNESS_KINDS = ['claude-code', 'codex', 'grok', 'antigravity'] as const

/** Harnesses with a causal observation provider. Read by
 *  `ObservationProvider` (protocol/messages/runtime-state.ts). */
export const OBSERVATION_PROVIDER_KINDS = ['claude-code', 'codex', 'grok', 'antigravity'] as const

/**
 * The harness members of the portable-credential bundle kinds. Read by
 * `PortableCredentialKind` (protocol/messages/credentials.ts), which appends
 * its own `'claude-code-state'` bundle suffix — a bundle name, not a harness,
 * so it stays local to the protocol file.
 */
export const PORTABLE_CREDENTIAL_HARNESS_KINDS = [
  'claude-code',
  'codex',
  'grok',
  'pi',
  'antigravity',
] as const

/**
 * Harnesses offered by the "which harness starts a generic new agent"
 * preference (runtime settings.ts `AgentChoice`: `'auto'` plus these). `pi`
 * is deliberately NOT offered yet — adding it here is a product decision, not
 * a registry sync, so this slice must never be rebuilt as "auto plus the full
 * closed set" without answering that.
 */
export const AGENT_CHOICE_HARNESS_KINDS = [
  'claude-code',
  'codex',
  'grok',
  'opencode',
  'cursor',
  'antigravity',
] as const

/**
 * A DRIVER FAMILY AS IT ARRIVES ON THE WIRE — the shape of the engine behind a
 * session: `server` (one engine child under podium-host, protocol-driven) or
 * `terminal` (a PTY).
 *
 * `embedded` IS ACCEPTED AND NORMALIZED HERE, NEVER PRODUCED (POD-4612). A
 * daemon or server built before the Claude stream engine joined the server
 * family reports it as `embedded`; this build parses that as `server`, where
 * the value enters, so no consumer downstream has a third case to branch on.
 * Widened rather than tightened because peers upgrade out of order — a
 * parser that refused the older value would drop the whole frame.
 */
export const DriverFamilyWire = z
  .enum(['server', 'terminal', 'embedded'])
  .transform((family): 'server' | 'terminal' => (family === 'embedded' ? 'server' : family))
export type DriverFamilyWire = z.infer<typeof DriverFamilyWire>
