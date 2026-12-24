import {
  type HostedMove,
  MOVE_COPY,
  type MoveText,
  moveTextFor,
} from '@podium/client-core/accounts'
import { asClientPrincipal } from '@podium/client-core/principal'
import { asUserId } from '@podium/model'
import { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { color, sans } from '../theme/theme'
import { textKey } from './hosted-move'
import { mobileMetadataStorage } from './mobile-metadata-storage'

export function HostedMoveNotice({
  notice,
  onConfirm,
  switched,
  savedText = true,
}: {
  notice: HostedMove
  /** False when this phone holds no sign-in for the old server, so no text either. */
  savedText?: boolean
  onConfirm: () => Promise<void>
  switched: boolean
}) {
  const busy = useRef(false)
  const [status, setStatus] = useState('')
  const confirm = async () => {
    if (busy.current) return
    busy.current = true
    setStatus('Opening sign-in…')
    try {
      await onConfirm()
      setStatus('Finish signing in in your browser, then return to Podium.')
    } catch {
      setStatus('Could not finish the move. Try again.')
    } finally {
      busy.current = false
    }
  }
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: color.bg }}
      contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 28, gap: 20 }}
    >
      <Text style={{ ...sans(700), color: color.accent, letterSpacing: 2 }}>PODIUM</Text>
      <Text
        accessibilityRole="header"
        style={{ ...sans(700), color: color.text, fontSize: 32, lineHeight: 37 }}
      >
        {MOVE_COPY.title}
      </Text>
      <View style={{ gap: 8 }}>
        <Text style={{ ...sans(400), color: color.textDim, fontSize: 16 }}>{notice.source}</Text>
        <Text selectable style={{ ...sans(600), color: color.text, fontSize: 18 }}>
          {notice.movedTo}
        </Text>
      </View>
      <Text style={{ ...sans(400), color: color.textDim, fontSize: 16, lineHeight: 23 }}>
        {savedText ? MOVE_COPY.text : 'Sign in there to keep working.'}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => void confirm()}
        style={{ backgroundColor: color.accent, padding: 16, borderRadius: 12 }}
      >
        <Text style={{ ...sans(700), textAlign: 'center', color: color.onAccent, fontSize: 17 }}>
          {switched ? 'Open browser again' : MOVE_COPY.confirm}
        </Text>
      </Pressable>
      {status ? (
        <Text accessibilityLiveRegion="polite" style={{ color: color.text }}>
          {status}
        </Text>
      ) : null}
    </ScrollView>
  )
}

export function PhoneMoveText({
  origin,
  workspaceId,
  memberId,
}: {
  origin: string
  workspaceId: string
  memberId: string
}) {
  const key = textKey(origin, workspaceId, memberId)
  const [text, setText] = useState<MoveText>()
  useEffect(() => {
    let live = true
    setText(undefined)
    void mobileMetadataStorage()
      .getItem(key)
      .then((raw) => {
        if (live && raw)
          setText(moveTextFor(JSON.parse(raw), asClientPrincipal(asUserId(memberId), workspaceId)))
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [key, workspaceId, memberId])
  if (
    !text ||
    text.memberId !== memberId ||
    text.workspaceId !== workspaceId ||
    (!text.drafts.length && !text.queued.length)
  )
    return null
  return (
    <ScrollView
      style={{
        position: 'absolute',
        inset: 20,
        backgroundColor: color.bgRaised,
        borderRadius: 12,
        zIndex: 10,
      }}
      contentContainerStyle={{ padding: 24, gap: 16 }}
    >
      <Text style={{ color: color.text, ...sans(700), fontSize: 22 }}>Saved composer text</Text>
      <Text style={{ color: color.textDim }}>
        Copy anything you still need. Check the conversation before sending again.
      </Text>
      {[...text.drafts, ...text.queued].map((value, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: immutable snapshot, repeated identical messages allowed
        <View key={index}>
          <Text style={{ color: color.textDim }}>
            {index < text.drafts.length ? 'Draft' : 'Queued message'}
          </Text>
          <Text selectable style={{ color: color.text }}>
            {value}
          </Text>
        </View>
      ))}
      <Pressable
        accessibilityRole="button"
        onPress={() =>
          void mobileMetadataStorage()
            .setItem(key, '')
            .then(() => setText(undefined))
        }
      >
        <Text style={{ color: color.accent }}>Discard saved text</Text>
      </Pressable>
    </ScrollView>
  )
}
