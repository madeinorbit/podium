import { type WorkspaceNoticeState, workspaceNotice } from '@podium/client-core/live-connection'
import { Linking, ScrollView, Text } from 'react-native'
import { color, font, sans, space } from '../theme/theme'

export function WorkspaceNotice({
  notice,
  workspace,
}: {
  notice: WorkspaceNoticeState
  workspace?: string
}) {
  const copy = workspaceNotice(notice.refusal)
  const { settingsUrl } = notice
  return (
    <ScrollView
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: space.xl,
        gap: space.lg,
      }}
    >
      {workspace && <Text style={{ color: color.textDim, fontSize: font.small }}>{workspace}</Text>}
      <Text
        accessibilityRole="header"
        style={{ ...sans(600), textAlign: 'center', color: color.text, fontSize: font.title }}
      >
        {copy.title}
      </Text>
      {copy.detail && (
        <Text style={{ textAlign: 'center', color: color.body, fontSize: font.body }}>
          {copy.detail}
        </Text>
      )}
      {copy.message && (
        <Text style={{ textAlign: 'center', color: color.body, fontSize: font.small }}>
          {copy.message}
        </Text>
      )}
      {settingsUrl && (
        <Text
          accessibilityRole="link"
          style={{ color: color.text, textDecorationLine: 'underline', padding: space.md }}
          onPress={() => void Linking.openURL(settingsUrl)}
        >
          Workspace settings
        </Text>
      )}
      {copy.retry && (
        <Text style={{ color: color.textDim, fontSize: font.small }}>{copy.retry}</Text>
      )}
    </ScrollView>
  )
}
