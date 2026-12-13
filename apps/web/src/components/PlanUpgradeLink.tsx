/** The formatter only supplies this URL to workspace admins. */
export function PlanUpgradeLink({ url }: { url?: string }) {
  return url ? (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="font-medium text-primary underline underline-offset-2"
    >
      Upgrade
    </a>
  ) : null
}
