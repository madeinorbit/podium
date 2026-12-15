import { z } from 'zod'
import {
  ActivityFeedSubscribeMessage,
  ActivityFeedUnsubscribeMessage,
} from '../planes/activity-feed'
import {
  PresenceSubscribeMessage,
  PresenceUnsubscribeMessage,
  PresenceUpdateMessage,
} from '../planes/presence-rooms'
import { TopicSubscribeMessage, TopicUnsubscribeMessage } from '../planes/topics'
import { SessionOpenUrlCallbackMessage, SessionOpenUrlDismissMessage } from './browser-open'
import {
  AttachMessage,
  ClientInputMessage,
  DetachMessage,
  DraftEditMessage,
  HelloMessage,
  PingMessage,
  PresenceMessage,
  RedrawRequestMessage,
  RequestControlMessage,
  ResizeMessage,
  SetSessionDraftMessage,
  TabReleaseMessage,
  ViewportRequestMessage,
  ViewStateMessage,
} from './terminal'
import { TranscriptSubscribeMessage, TranscriptUnsubscribeMessage } from './transcript'

// ---- Browser client -> server ----
export const ClientMessage = z.discriminatedUnion('type', [
  HelloMessage,
  AttachMessage,
  DetachMessage,
  ClientInputMessage,
  ResizeMessage,
  RequestControlMessage,
  ViewportRequestMessage,
  RedrawRequestMessage,
  PingMessage,
  TabReleaseMessage,
  PresenceMessage,
  ViewStateMessage,
  TranscriptSubscribeMessage,
  TranscriptUnsubscribeMessage,
  SetSessionDraftMessage,
  DraftEditMessage,
  SessionOpenUrlCallbackMessage,
  SessionOpenUrlDismissMessage,
  PresenceSubscribeMessage,
  PresenceUnsubscribeMessage,
  PresenceUpdateMessage,
  TopicSubscribeMessage,
  TopicUnsubscribeMessage,
  ActivityFeedSubscribeMessage,
  ActivityFeedUnsubscribeMessage,
])
export type ClientMessage = z.infer<typeof ClientMessage>
