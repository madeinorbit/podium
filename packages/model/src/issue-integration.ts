import { z } from 'zod'
import { IssueIdField } from './ids'

export const DescendantTip = z.object({
  issueId: IssueIdField,
  approvedHeadSha: z.string().min(1),
})
export type DescendantTip = z.infer<typeof DescendantTip>

const descendantTipKey = (tip: DescendantTip): string => `${tip.issueId}\0${tip.approvedHeadSha}`

export const descendantTipsMatch = (
  left: readonly DescendantTip[],
  right: readonly DescendantTip[],
): boolean => {
  if (left.length !== right.length) return false
  const a = left.map(descendantTipKey).sort()
  const b = right.map(descendantTipKey).sort()
  return a.every((key, index) => key === b[index])
}

/** The descendant integrations contained in one immutable epic head. */
export const RootIntegrationReceipt = z.object({
  rootIssueId: IssueIdField,
  approvedHeadSha: z.string().min(1),
  descendants: z.array(DescendantTip),
})
export type RootIntegrationReceipt = z.infer<typeof RootIntegrationReceipt>

export const integrationReceiptMatches = (
  receipt: RootIntegrationReceipt,
  input: {
    issueId: string
    approvedHeadSha: string
    descendantManifest: readonly DescendantTip[]
  },
): boolean =>
  receipt.rootIssueId === input.issueId &&
  receipt.approvedHeadSha === input.approvedHeadSha &&
  descendantTipsMatch(receipt.descendants, input.descendantManifest)
