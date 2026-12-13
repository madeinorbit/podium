import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import type { MachineFacts } from '@podium/model'
import { useCallback, useRef, useState } from 'react'
import { planLimitCopy } from '@/lib/plan-limit'

export type MachinePairingSetupInfo = Awaited<
  ReturnType<import('@/app/trpc').Trpc['setup']['info']['query']>
>

export interface MintMachinePairingOptions {
  copyAgentCredentials?: boolean
  podiumManaged?: boolean
}

export interface MachinePairingController {
  pairingCode: string | null
  joinCommand: string | null
  setupInfo: MachinePairingSetupInfo | null
  publicUrl: string | null
  error: string | null
  upgradeUrl?: string
  loading: boolean
  podiumManaged: boolean
  newMachine: MachineFacts | null
  mint: (options?: MintMachinePairingOptions) => Promise<void>
  /** Start live detection from now, or from a durable pre-pairing baseline after reload. */
  watchForNewMachine: (baselineIds?: ReadonlySet<string>) => void
  stopWatchingForNewMachine: () => void
  reset: () => void
}

export function findNewMachine(
  machines: readonly MachineFacts[],
  baselineIds: ReadonlySet<string>,
  eligible: (machine: MachineFacts) => boolean = () => true,
): MachineFacts | null {
  return machines.find((machine) => !baselineIds.has(machine.id) && eligible(machine)) ?? null
}

/**
 * Route-neutral controller for pairing a machine.
 *
 * The pairing response owns the workspace-bound join command. Self-hosted
 * installations also offer to change the public address.
 * New-machine detection compares the live fleet projection with a baseline
 * captured immediately before the user starts pairing.
 */
export function useMachinePairing({
  trpc,
  machines,
  isNewMachineEligible,
  initialPodiumManaged = true,
}: {
  trpc: import('@/app/trpc').Trpc
  machines: readonly MachineFacts[]
  isNewMachineEligible?: (machine: MachineFacts) => boolean
  initialPodiumManaged?: boolean
}): MachinePairingController {
  const { setupRoutes } = useServerCapabilities()
  const [pairingCode, setPairingCode] = useState<string | null>(null)
  const [joinCommand, setJoinCommand] = useState<string | null>(null)
  const [setupInfo, setSetupInfo] = useState<MachinePairingSetupInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [upgradeUrl, setUpgradeUrl] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [podiumManaged, setPodiumManaged] = useState(initialPodiumManaged)
  const [baselineIds, setBaselineIds] = useState<ReadonlySet<string>>(() => new Set())
  const [watching, setWatching] = useState(false)
  const requestId = useRef(0)

  const mint = useCallback(
    async (options: MintMachinePairingOptions = {}): Promise<void> => {
      const managed = options.podiumManaged ?? podiumManaged
      const copyAgentCredentials = options.copyAgentCredentials ?? managed
      const currentRequest = ++requestId.current
      setPodiumManaged(managed)
      // The command embeds both the bearer credential and its management
      // semantics. Never leave the previous command copyable while a remint is
      // pending or after that remint fails under a newly selected mode.
      setPairingCode(null)
      setJoinCommand(null)
      setSetupInfo(null)
      setLoading(true)
      setError(null)
      setUpgradeUrl(undefined)
      try {
        const [pairing, info] = await Promise.all([
          trpc.machines.pairingCode.mutate({ copyAgentCredentials, podiumManaged: managed }),
          setupRoutes ? trpc.setup.info.query() : null,
        ])
        if (currentRequest !== requestId.current) return
        setPairingCode(pairing.code)
        setJoinCommand(pairing.joinCommand)
        setSetupInfo(info)
      } catch (cause) {
        const limit = await planLimitCopy(cause) // plan_limit_reached from pairingCode.
        if (currentRequest !== requestId.current) return
        setError(limit?.message ?? (cause instanceof Error ? cause.message : String(cause)))
        setUpgradeUrl(limit?.upgradeUrl)
      } finally {
        if (currentRequest === requestId.current) setLoading(false)
      }
    },
    [podiumManaged, trpc, setupRoutes],
  )

  const watchForNewMachine = useCallback(
    (durableBaselineIds?: ReadonlySet<string>): void => {
      setBaselineIds(
        durableBaselineIds
          ? new Set(durableBaselineIds)
          : new Set(machines.map((machine) => machine.id)),
      )
      setWatching(true)
    },
    [machines],
  )

  const stopWatchingForNewMachine = useCallback((): void => {
    setWatching(false)
    setBaselineIds(new Set())
  }, [])

  const reset = useCallback((): void => {
    requestId.current += 1
    setPairingCode(null)
    setJoinCommand(null)
    setSetupInfo(null)
    setError(null)
    setUpgradeUrl(undefined)
    setLoading(false)
    setWatching(false)
    setBaselineIds(new Set())
  }, [])

  return {
    pairingCode,
    joinCommand,
    setupInfo,
    publicUrl: setupInfo && 'publicUrl' in setupInfo ? setupInfo.publicUrl : null,
    error,
    upgradeUrl,
    loading,
    podiumManaged,
    newMachine: watching ? findNewMachine(machines, baselineIds, isNewMachineEligible) : null,
    mint,
    watchForNewMachine,
    stopWatchingForNewMachine,
    reset,
  }
}
