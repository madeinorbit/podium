/** Page ownership is navigation; write authority still comes from the server.
 * Every settings leaf keeps a declared page or an explicit absence reason. */
import type { SettingsPage } from '@podium/client-core/ui-state'
import type { ClientServerCapabilities, SettingsTier } from '@podium/model'

export const PERSONAL_SURFACE = 'personal' as const
export const SETTINGS_SURFACES = [PERSONAL_SURFACE, 'workspace'] as const
export type SettingsSurface = (typeof SETTINGS_SURFACES)[number]
export const TAB_PATHS = {
  agents: [
    'roles.coding',
    'autoContinue.enabled',
    'roles.background',
    'concertmaster.activityLabels',
  ],
  credentials: ['credentialDefaults'],
  cloud: ['sandboxes', 'sandboxProviderOrder'],
  // Connected assistants (POD-9279) are rows of their own, one per member and assistant.
  connections: [],
  // The memory switch and the section's budget (POD-7748), beside the facts and the preview.
  memory: ['memory'],
  notifications: [
    'notifications.web',
    'notifications.email',
    'notifications.emailMuted',
    'notifications.ntfyTopic',
    // Which notice kinds are pushed (POD-6881).
    'notifications.notices',
  ],
  appearance: ['sidebar.repoSort'],
  account: [],
  machines: ['hibernation', 'daemonLink'],
  projects: [
    'gitWorkflow.defaultParentBranch',
    'gitWorkflow.autoRebaseBeforeMerge',
    'worktreeGc',
    'issues.assistantEnabled',
    'integrations.linearApiKey',
  ],
  members: [],
  access: [],
  audit: [],
  privacy: [
    'transcripts',
    'deployment.telemetryUsage',
    'deployment.telemetryCrash',
    'deployment.telemetryInstallId',
    'deployment.telemetrySince',
  ],
  updates: ['deployment.updateChannel'],
  labs: ['experimental'],
} as const satisfies Record<SettingsPage, readonly string[]>

export const TAB_SURFACE = {
  agents: PERSONAL_SURFACE,
  credentials: PERSONAL_SURFACE,
  cloud: PERSONAL_SURFACE,
  connections: PERSONAL_SURFACE,
  memory: PERSONAL_SURFACE,
  notifications: PERSONAL_SURFACE,
  appearance: PERSONAL_SURFACE,
  account: PERSONAL_SURFACE,
  machines: 'workspace',
  projects: 'workspace',
  members: 'workspace',
  access: 'workspace',
  audit: 'workspace',
  privacy: 'workspace',
  updates: 'workspace',
  labs: 'workspace',
} as const satisfies Record<SettingsPage, SettingsSurface>

// Credentials writes its own records through the credential commands; its one
// settings leaf is the personal `credentialDefaults`.
export const PAGE_SETTINGS_TIER = {
  agents: 'personal-preference',
  credentials: 'personal-preference',
  // Cloud groups personal sandbox choices with the provider order an admin sets for everyone.
  cloud: {
    sandboxes: 'personal-preference',
    sandboxProviderOrder: 'instance-preference',
  } satisfies Record<(typeof TAB_PATHS.cloud)[number], SettingsTier>,
  connections: 'personal-preference',
  memory: 'personal-preference',
  notifications: 'personal-preference',
  appearance: 'personal-preference',
  account: 'personal-preference',
  machines: 'instance-preference',
  projects: 'instance-preference',
  members: 'instance-preference',
  access: 'instance-preference',
  audit: 'instance-preference',
  privacy: 'instance-preference',
  updates: 'instance-preference',
  labs: 'instance-preference',
} as const

export const NOT_ON_THIS_SCREEN: Readonly<Record<string, string>> = {
  'sidebar.repoOrder': 'Set by dragging project headers in the sidebar.',
  'autoContinue.promptDismissed':
    'Written by dismissing the auto-continue prompt. A readAt/snooze-shaped fact (POD-351, POD-731): it records that THIS user dismissed something, and a settings row for it would invite an admin to un-dismiss it for everyone.',
  'deployment.authOpenMode':
    'Changed by the admin-only Require sign-in control on Access through the instance login command.',
  'deployment.connectEnabled':
    'No control ships for it. It is imported from config.json’s connect.enabled (settings-config-import.ts) or set by the deployment.',
  timeZone:
    'Recorded by the web client from the browser’s own time zone (POD-7719), so a Concertmaster can name times in it; nobody types it.',
  'steward.enabled':
    'No control ships for it. The steward is toggled by configuration, and adding a switch is a product decision rather than a classification one.',
}

/** The pages on a surface, in rail order. */
export const tabsOnSurface = (surface: SettingsSurface): SettingsPage[] =>
  (Object.keys(TAB_SURFACE) as SettingsPage[]).filter((page) => TAB_SURFACE[page] === surface)

export const pathIsUnder = (path: string, prefix: string): boolean =>
  path === prefix || path.startsWith(`${prefix}.`)

export const ADMIN_SECTIONS = ['people', 'access', 'machines', 'instance', 'audit'] as const
export type AdminSection = (typeof ADMIN_SECTIONS)[number]

/** Only these pages require a capability. Members retain the other workspace
 * destinations; their existing controls enforce their own write authority. */
export function adminSectionOf(page: SettingsPage): AdminSection | undefined {
  switch (page) {
    case 'access':
      return 'access'
    case 'audit':
      return 'audit'
    case 'privacy':
    case 'labs':
      return 'instance'
    default:
      return undefined
  }
}

export interface SettingsAvailability {
  cloud: boolean
  memory: boolean
  concertmaster: boolean
}

/** Whether this server has the page at all. Connections needs a sign-in for assistants, which
 * only a server that names an address for them has. */
export function pageServed(
  page: SettingsPage,
  server: Pick<ClientServerCapabilities, 'assistantAddress'>,
  availability: SettingsAvailability,
): boolean {
  if (page === 'cloud') return availability.cloud
  if (page === 'memory') return availability.memory
  return page !== 'connections' || server.assistantAddress !== undefined
}

export function visibleSettingsGroups<
  G extends { surface: SettingsSurface; tabs: readonly { key: SettingsPage; label: string }[] },
>(
  groups: readonly G[],
  sections: readonly string[],
  server: Pick<ClientServerCapabilities, 'assistantAddress'>,
  availability: SettingsAvailability,
): G[] {
  return groups
    .map((group) => ({
      ...group,
      tabs: group.tabs.filter((page) => {
        const section = adminSectionOf(page.key)
        return (
          (section === undefined || sections.includes(section)) &&
          pageServed(page.key, server, availability)
        )
      }),
    }))
    .filter((group) => group.tabs.length > 0)
}
