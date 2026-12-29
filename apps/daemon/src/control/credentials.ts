/**
 * THE LOGIN COPY ON THIS MACHINE (POD-8027): the two secret machine query kinds `login.export`
 * and `login.install`, served by the harness Inventory mechanism (`@podium/harness/inventory`),
 * which reads adapter credential sections. The daemon only injects its ports (home, runtime
 * snapshot for the read environment, inventory re-probe after an install). No harness is named
 * here; kinds flow as values. The login file is in the query's answer or request only: never
 * logged, never written anywhere but the harness's own login file.
 */
import { PROBEABLE_AGENTS, probeAgentModels, withHarnessHome } from '@podium/harness'
import type { CredentialHandlerPorts } from '@podium/harness/inventory'
import {
  exportSandboxSetup,
  handleCredentialExport,
  handleCredentialInstall,
  handleSandboxLoginExport,
  handleSandboxLoginInstall,
  installSandboxSetup,
} from '@podium/harness/inventory'
import { HomeHarness, MACHINE_QUERY_KINDS } from '@podium/protocol'
import {
  managementContextFor,
  ownLoginContextFor,
  resolveManagementAccount,
  resolveManagementCredentialHome,
} from '../harness-management.js'
import { QueryFailure, registerQueryKind } from '../machine-queries/kinds'
import type { DaemonContext } from './context'
import { reportInventory } from './inventory'

/** The ports the login handlers read and write the machine's own login through. */
export function credentialPorts(ctx: DaemonContext): CredentialHandlerPorts {
  // The ACCOUNT's credential home (POD-6534, F09), the one management rule,
  // not the instance home: model probes, the Codex call and credentials name
  // the same account.
  const homeDir = resolveManagementCredentialHome(ctx)
  return {
    ...(homeDir !== undefined ? { homeDir } : {}),
    snapshotRuntime: async () => {
      const snapshot = await ctx.harnessRuntime?.current().catch(() => undefined)
      if (!snapshot) return undefined
      return {
        env: snapshot.commandEnvironment.env,
        versions: new Map(
          [...snapshot.executables].map(
            ([kind, executable]) => [kind, executable.version] as const,
          ),
        ),
      }
    },
    reportInventory: () => reportInventory(ctx, { rebuild: true }),
    // A login shared from another machine lands where this machine's own
    // login lives: the Podium home when only Podium's install runs the
    // harness, which is where its sessions read it (POD-7815).
    ownLoginDir: async (harness: string) => {
      const parsed = HomeHarness.safeParse(harness)
      if (!parsed.success) return undefined
      return (await resolveManagementAccount(ctx))?.ownLoginHomes?.[parsed.data]
    },
    homeLoginDir: (homeId) => ctx.homes?.get(homeId)?.dir,
    renewLogin: async (harness, homeId) => await renewLoginByListing(ctx, harness, homeId),
  }
}

/**
 * THE HARNESS RENEWS ITS OWN LOGIN (POD-9360): its model listing refreshes a login that is about
 * to end, writes it to the person's own file and takes the harness's own lock, exactly as the
 * daily listing does (`codexModelProbeContainment`, `grokModelProbeContainment`). A harness that
 * is not listed through its program (Claude Code) does nothing here.
 */
async function renewLoginByListing(
  ctx: DaemonContext,
  harness: string,
  homeId: string | undefined,
): Promise<void> {
  const kind = PROBEABLE_AGENTS.find((probeable) => probeable === harness)
  const account = kind && (await resolveManagementAccount(ctx))
  if (!kind || !account) return
  let context = ownLoginContextFor(account, kind)
  if (homeId !== undefined) {
    const home = ctx.homes?.get(homeId)
    const podium = managementContextFor(account, kind, 'podium')
    context = home && podium ? withHarnessHome(podium, { id: homeId, dir: home.dir }) : undefined
  }
  if (context) await probeAgentModels(kind, { contexts: { [kind]: context } })
}

const NO_PORTS = 'This daemon cannot reach its logins.'

registerQueryKind(MACHINE_QUERY_KINDS.loginExport, async (request, ctx) => {
  const ports = ctx.credentials?.()
  if (ports === undefined) throw new QueryFailure(NO_PORTS)
  return await handleCredentialExport(ports, request)
})

registerQueryKind(MACHINE_QUERY_KINDS.loginInstall, async (request, ctx) => {
  const ports = ctx.credentials?.()
  if (ports === undefined) throw new QueryFailure(NO_PORTS)
  return await handleCredentialInstall(ports, request)
})

// THE PERSON'S LOGIN FOR THEIR CLOUD SANDBOX (POD-9336): a copy without the refresh token.
registerQueryKind(MACHINE_QUERY_KINDS.sandboxLoginExport, async (request, ctx) => {
  const ports = ctx.credentials?.()
  if (ports === undefined) throw new QueryFailure(NO_PORTS)
  return await handleSandboxLoginExport(ports, request)
})

registerQueryKind(MACHINE_QUERY_KINDS.sandboxLoginInstall, async (request, ctx) => {
  const ports = ctx.credentials?.()
  if (ports === undefined) throw new QueryFailure(NO_PORTS)
  return await handleSandboxLoginInstall(ports, request)
})

registerQueryKind(MACHINE_QUERY_KINDS.sandboxSetupExport, async ({ known }, ctx) => {
  const ports = ctx.credentials?.()
  if (!ports) throw new QueryFailure(NO_PORTS)
  try {
    return await exportSandboxSetup(ports, known)
  } catch {
    throw new QueryFailure('Could not read personal setup.')
  }
})
registerQueryKind(MACHINE_QUERY_KINDS.sandboxSetupInstall, async ({ version, bundle }, ctx) => {
  const ports = ctx.credentials?.()
  if (!ports) throw new QueryFailure(NO_PORTS)
  try {
    return await installSandboxSetup(ports, version, bundle)
  } catch {
    throw new QueryFailure('Could not install personal setup.')
  }
})
