import type { GitProbeTarget } from '@podium/model'
import { z } from 'zod'

/**
 * The probe's whole input on the wire (`GitProbeTarget` of `@podium/model`, with the touched
 * files as a list). See that type for what each field means.
 */
export const GitProbeTargetWire = z.object({
  cwd: z.string().min(1),
  shared: z.boolean(),
  parentBranch: z.string(),
  branch: z.string().nullable(),
  landingBranch: z.string().optional(),
  commits: z.array(z.string()).optional(),
  touched: z.array(z.string()).optional(),
  refsPattern: z.string().optional(),
  landedAt: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  finished: z.boolean().optional(),
})
export type GitProbeTargetWire = z.infer<typeof GitProbeTargetWire>

/** A probe target as the query carries it: the touched files as a list, no machine (the query
 *  goes to it). */
export function gitProbeTargetToWire(target: GitProbeTarget): GitProbeTargetWire {
  return {
    cwd: target.cwd,
    shared: target.shared,
    parentBranch: target.parentBranch,
    branch: target.branch,
    ...(target.landingBranch !== undefined ? { landingBranch: target.landingBranch } : {}),
    ...(target.commits !== undefined ? { commits: [...target.commits] } : {}),
    ...(target.touched !== undefined ? { touched: [...target.touched] } : {}),
    ...(target.refsPattern !== undefined ? { refsPattern: target.refsPattern } : {}),
    ...(target.landedAt !== undefined ? { landedAt: target.landedAt } : {}),
    ...(target.createdAt !== undefined ? { createdAt: target.createdAt } : {}),
    ...(target.finished !== undefined ? { finished: target.finished } : {}),
  }
}

/** The probe's input from the wire: the touched files become a set again. */
export function gitProbeTargetFromWire(wire: GitProbeTargetWire): GitProbeTarget {
  const { touched, ...rest } = wire
  return { ...rest, ...(touched !== undefined ? { touched: new Set(touched) } : {}) }
}
