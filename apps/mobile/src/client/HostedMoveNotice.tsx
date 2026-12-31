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
import { color, font, radius, sans, space } from '../theme/theme'
import { hostedBuild } from './hosted-build'
import { offersCloudMove, textKey } from './hosted-move'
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
  onConfirm: (server: string) => Promise<void>
  switched: boolean
}) {
  const [usePrivate, setUsePrivate] = useState(false)
  const offerCloud = offersCloudMove(notice.movedTo)
  const cloud = offerCloud && !usePrivate
  const destination = cloud ? hostedBuild.hostedOrigins.api : notice.movedTo
  const label = cloud
    ? 'Sign in to Podium Cloud'
    : switched
      ? 'Open browser again'
      : MOVE_COPY.confirm
  const busy = useRef(false)
  const [status, setStatus] = useState('')
  const opening = status === 'Opening sign-in…'
  const confirm = async () => {
    if (busy.current) return
    busy.current = true
    setStatus('Opening sign-in…')
    try {
      await onConfirm(destination)
      setStatus('Sign in through your browser, then return to Podium.')
    } catch {
      setStatus('Could not finish the move. Try again.')
    } finally {
      busy.current = false
    }
  }
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ flex: 1, backgroundColor: color.bg }}
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: 'center',
        padding: space.xl,
        gap: space.xl,
      }}
    >
      <Text
        style={{ ...sans(700), color: color.accentTint, letterSpacing: 2, fontSize: font.micro }}
      >
        PODIUM
      </Text>
      <Text
        accessibilityRole="header"
        style={{ ...sans(700), color: color.text, fontSize: font.largeTitle }}
      >
        {offerCloud && usePrivate ? 'Sign in to your private server' : MOVE_COPY.title}
      </Text>
      <View
        style={{
          gap: space.md,
          padding: space.lg,
          backgroundColor: color.surface,
          borderRadius: radius.lg,
        }}
      >
        {cloud && switched ? null : (
          <>
            <View style={{ gap: space.xs }}>
              <Text style={{ ...sans(600), fontSize: font.small, color: color.textDim }}>
                Previous server
              </Text>
              <Text selectable style={{ ...sans(400), fontSize: font.body, color: color.text }}>
                {notice.source}
              </Text>
            </View>
            <View style={{ height: 1, backgroundColor: color.border }} />
          </>
        )}
        <View style={{ gap: space.xs }}>
          <Text style={{ ...sans(600), fontSize: font.small, color: color.textDim }}>
            {cloud ? 'Sign in at' : 'New server'}
          </Text>
          <Text selectable style={{ ...sans(400), fontSize: font.body, color: color.text }}>
            {cloud ? new URL(hostedBuild.hostedOrigins.app).host : destination}
          </Text>
        </View>
      </View>
      <Text style={{ ...sans(400), color: color.textDim, fontSize: 16, lineHeight: 23 }}>
        {savedText ? MOVE_COPY.text : 'Sign in there to keep working.'}
      </Text>
      <Pressable
        accessibilityRole="button"
        disabled={opening}
        aria-busy={opening}
        accessibilityState={{ busy: opening, disabled: opening }}
        onPress={() => void confirm()}
        style={({ pressed }) => ({
          backgroundColor: color.accent,
          padding: 16,
          borderRadius: 12,
          opacity: pressed || opening ? 0.7 : 1,
        })}
      >
        <Text style={{ ...sans(700), textAlign: 'center', color: color.onAccent, fontSize: 17 }}>
          {opening ? status : label}
        </Text>
      </Pressable>
      {offerCloud ? (
        <Pressable
          accessibilityRole="button"
          disabled={opening}
          accessibilityState={{ disabled: opening }}
          onPress={() => {
            if (busy.current) return
            setStatus('')
            setUsePrivate(!usePrivate)
          }}
          style={{ minHeight: 44, justifyContent: 'center' }}
        >
          <Text
            style={{
              ...sans(600),
              textAlign: 'center',
              color: color.accentTint,
              fontSize: font.body,
            }}
          >
            {usePrivate ? 'Use Podium Cloud instead' : 'Use a private server instead'}
          </Text>
        </Pressable>
      ) : null}
      {status && !opening ? (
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
