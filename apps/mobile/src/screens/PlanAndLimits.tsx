import {
  planUpgradeUrl,
  storageGB,
  type WorkspacePlanLimits,
} from '@podium/client-core/plan-limits'
import { useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { Linking, Platform, Text, View } from 'react-native'
import { useTrpc } from '../client/hooks'
import { InsetGroup } from '../components/InsetGroup'
import { color, font, grid, sans } from '../theme/theme'

/** Stored on open: a usage report, refreshed whenever workspace info gains focus. */
export function PlanAndLimits() {
  const trpc = useTrpc()
  const [plan, setPlan] = useState<WorkspacePlanLimits | null>(null)
  useFocusEffect(
    useCallback(() => {
      let current = true
      setPlan(null)
      void (async () => {
        try {
          const answer = await trpc.workspace.limits.query()
          if (current) setPlan(answer)
        } catch {
          /* An unavailable report supplies no limits to display. */
        }
      })()
      return () => {
        current = false
      }
    }, [trpc]),
  )
  if (!plan) return null
  const upgradeUrl = plan.canUpgrade ? planUpgradeUrl(plan.limits.upgradeUrl) : undefined
  return (
    <InsetGroup style={{ marginBottom: grid(3) }}>
      <View style={{ padding: grid(4), gap: grid(2) }} testID="plan-and-limits">
        <Text style={{ ...sans(600), color: color.text, fontSize: font.body }}>
          Plan and limits
        </Text>
        {plan.limits.members !== undefined && (
          <Text style={{ color: color.text }}>
            Members {plan.current.members} of {plan.limits.members}
          </Text>
        )}
        {plan.limits.machines !== undefined && (
          <Text style={{ color: color.text }}>
            Machines {plan.current.machines} of {plan.limits.machines}
          </Text>
        )}
        {plan.limits.storedBytes !== undefined && (
          <Text style={{ color: color.text }}>
            Storage {storageGB(plan.current.storedBytes)} of {storageGB(plan.limits.storedBytes)} GB
          </Text>
        )}
        {upgradeUrl && (
          <Text
            accessibilityRole="link"
            // `accentText` is ink for a gold fill: on the website's dark card it could not be read.
            style={{ color: Platform.OS === 'web' ? color.accentTint : color.accentText }}
            onPress={() => void Linking.openURL(upgradeUrl)}
          >
            Upgrade
          </Text>
        )}
      </View>
    </InsetGroup>
  )
}
