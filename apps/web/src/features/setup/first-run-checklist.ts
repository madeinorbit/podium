import { machineViewsFromWire } from '@podium/client-core/values'
import type { MachineFacts } from '@podium/model'

/**
 * THE EMPTY WORKSPACE'S GETTING-STARTED CHECKLIST (POD-8556).
 *
 * A new workspace has one thing its creator must do before anything works:
 * pair a machine. Then start an agent on it, and optionally invite someone.
 * Each step ticks itself from live data; nothing here is stored except the
 * person's own choice to put the checklist away.
 */

/** A machine as the checklist reads it: its facts, which carry what it reported it can run. */
export type ChecklistMachine = MachineFacts

export interface ChecklistFacts {
  /** The machines this person may see. */
  readonly machines: readonly ChecklistMachine[]
  /** Anyone has started work in this workspace. */
  readonly sessionStarted: boolean
  /** An invitation was made, or someone else already joined. */
  readonly invited: boolean
}

export interface ChecklistState {
  /** The machine a session can start on now: paired, online and able to run agents. */
  readonly online: ChecklistMachine | null
  /** A paired machine that is not online, when no machine is: say so rather than "pair one". */
  readonly offline: ChecklistMachine | null
  /** The agents the online machine reported installed, by harness id. */
  readonly agents: readonly string[]
  readonly paired: boolean
  readonly sessionStarted: boolean
  readonly invited: boolean
  /** Steps done, of three. */
  readonly done: number
}

/** The agents a machine reported: its inventory's installed ones, else its harness history. */
export function reportedAgents(machine: ChecklistMachine): string[] {
  const installed = (machine.inventory?.agents ?? [])
    .filter((agent) => agent.installed === true)
    .map((agent) => agent.kind)
  if (installed.length > 0) return [...new Set(installed)]
  return [...new Set((machine.harnessVersions ?? []).map((entry) => entry.harness))]
}

export function checklistState(facts: ChecklistFacts): ChecklistState {
  const views = machineViewsFromWire(facts.machines).filter(
    (view) => view.availability !== 'unauthorized' && view.availability !== 'incapable',
  )
  const online = views.find((view) => view.availability === 'available')?.machine ?? null
  const offline = online ? null : (views[0]?.machine ?? null)
  const paired = online !== null
  return {
    online,
    offline,
    agents: online ? reportedAgents(online) : [],
    paired,
    sessionStarted: facts.sessionStarted,
    invited: facts.invited,
    done: [paired, facts.sessionStarted, facts.invited].filter(Boolean).length,
  }
}

/**
 * Whether the empty deck shows the checklist instead of the task composer.
 * It is the creator's (the person who set the workspace up), until they put it
 * away or the two steps that make a workspace usable are done. On a
 * self-hosted server whose first-run wizard already paired a machine, the
 * composer keeps its place: there the checklist only covers the case with no
 * machine to run on.
 */
export function showsChecklist(p: {
  readonly state: ChecklistState
  readonly creator: boolean
  readonly hosted: boolean
  readonly dismissed: boolean
}): boolean {
  if (!p.creator || p.dismissed) return false
  if (p.state.paired && p.state.sessionStarted) return false
  return p.hosted || !p.state.paired
}
