import { useContext, useState } from 'react'
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native'
import { SafeAreaInsetsContext } from 'react-native-safe-area-context'
import { useServerProfile } from '../client/server-profile-context'
import { PressableScale } from '../components/PressableScale'
import { color, font, radius, sans, space } from '../theme/theme'

/** Server choices available before the authenticated navigator can mount. */
export function SignInServersScreen({ onCancel }: { onCancel(): void }) {
  const { profile, profiles, switchProfile, beginAddServer } = useServerProfile()
  const insets = useContext(SafeAreaInsetsContext)
  const [switching, setSwitching] = useState(false)

  const choose = async (id: string) => {
    if (id === profile.id) {
      onCancel()
      return
    }
    setSwitching(true)
    try {
      await switchProfile(id)
    } catch (cause) {
      // Activation can remount the gate. Keep a refusal visible across it.
      Alert.alert('Could not switch safely', cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSwitching(false)
    }
  }

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={[
        styles.content,
        {
          paddingTop: (insets?.top ?? 0) + space.lg,
          paddingBottom: (insets?.bottom ?? 0) + space.lg,
        },
      ]}
    >
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel="Cancel server selection"
        disabled={switching}
        onPress={onCancel}
        style={styles.cancel}
      >
        <Text style={styles.action}>Cancel</Text>
      </PressableScale>
      <Text accessibilityRole="header" style={styles.title}>
        Choose a server
      </Text>
      <View style={styles.servers}>
        {profiles.map((row) => (
          <PressableScale
            key={row.id}
            accessibilityRole="button"
            accessibilityLabel={`Switch to ${row.name}`}
            accessibilityState={{ selected: row.id === profile.id, disabled: switching }}
            aria-pressed={row.id === profile.id}
            disabled={switching}
            onPress={() => void choose(row.id)}
            style={styles.server}
          >
            <Text style={styles.name}>{row.name}</Text>
            <Text style={styles.detail}>{row.httpOrigin}</Text>
            {row.id === profile.id ? <Text style={styles.detail}>Selected</Text> : null}
          </PressableScale>
        ))}
      </View>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel="Add server"
        disabled={switching}
        onPress={() => {
          onCancel()
          beginAddServer()
        }}
        style={styles.server}
      >
        <Text style={styles.action}>Add server</Text>
      </PressableScale>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: color.bg },
  content: { paddingHorizontal: space.lg, gap: space.lg },
  cancel: { alignSelf: 'flex-start', justifyContent: 'center', minHeight: 44 },
  title: { ...sans(600), fontSize: font.title, color: color.text },
  servers: { gap: space.sm },
  server: {
    padding: space.lg,
    gap: space.xs,
    minHeight: 44,
    borderRadius: radius.md,
    backgroundColor: color.surface,
  },
  name: { ...sans(600), fontSize: font.body, color: color.text },
  detail: { ...sans(400), fontSize: font.small, color: color.textDim },
  action: { ...sans(500), fontSize: font.body, color: color.accentTint },
})
