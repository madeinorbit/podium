import { SessionIdField } from '@podium/model'
import { z } from 'zod'
import {
  ActivityFeedClosedMessage,
  ActivityFeedSnapshotMessage,
  ActivityFeedUpdateMessage,
} from '../planes/activity-feed'
import {
  PresenceRoomClosedMessage,
  PresenceRoomDeltaMessage,
  PresenceRoomStateMessage,
} from '../planes/presence-rooms'
import {
  TopicClosedMessage,
  TopicEventMessage,
  TopicSnapshotMessage,
  TopicUpdateMessage,
} from '../planes/topics'
import { TerminalInputResultMessage } from '../terminal-input'
import { SessionOpenUrlMessage, SessionOpenUrlResultMessage } from './browser-open'
import {
  FeedDeltaMessage,
  FeedRescopeMessage,
  FeedResumeMessage,
  FeedResyncRequiredMessage,
} from './feed'
import { AttentionEventMessage, HostMetricsChangedMessage } from './host'
import { SetLogLevelMessage } from './logs'
import { ServerRelocationMessage } from './server-transfer'
import {
  AgentExitMessage,
  AttachedMessage,
  ControllerChangedMessage,
  GeometryMessage,
  OutputFrameMessage,
  PongMessage,
  RateLimitedMessage,
  TerminalOutcomeMessage,
  WelcomeMessage,
} from './terminal'
import {
  TranscriptFollowingMessage,
  TranscriptItemsMessage,
  TranscriptRereadMessage,
  TurnPreviewMessage,
} from './transcript'

// ---- Server -> browser client ----
export const SessionDraftChangedMessage = z.object({
  type: z.literal('sessionDraftChanged'),
  sessionId: SessionIdField,
  text: z.string(),
  // Versioned-draft metadata (Draft Sync v2, POD-859). All optional + additive so
  // older clients ignore them and older servers that never set them still produce a
  // valid message. `rev` is the server's monotonic sequence for this session;
  // `origin` is who wrote (a client id, `'native'`, or `'seed'`); `editedAt` ISO-8601.
  rev: z.number().int().nonnegative().optional(),
  origin: z.string().optional(),
  editedAt: z.string().optional(),
})
export type SessionDraftChangedMessage = z.infer<typeof SessionDraftChangedMessage>

export const ServerMessage = z.discriminatedUnion('type', [
  TerminalInputResultMessage,
  WelcomeMessage,
  AttachedMessage,
  TerminalOutcomeMessage,
  OutputFrameMessage,
  ControllerChangedMessage,
  GeometryMessage,
  AgentExitMessage,
  SessionDraftChangedMessage,
  HostMetricsChangedMessage,
  PongMessage,
  RateLimitedMessage,
  AttentionEventMessage,
  TranscriptItemsMessage,
  TranscriptFollowingMessage,
  TranscriptRereadMessage,
  TurnPreviewMessage,
  FeedDeltaMessage,
  FeedRescopeMessage,
  FeedResyncRequiredMessage,
  FeedResumeMessage,
  SessionOpenUrlMessage,
  SessionOpenUrlResultMessage,
  PresenceRoomStateMessage,
  PresenceRoomDeltaMessage,
  PresenceRoomClosedMessage,
  SetLogLevelMessage,
  ServerRelocationMessage,
  TopicSnapshotMessage,
  TopicUpdateMessage,
  TopicEventMessage,
  TopicClosedMessage,
  ActivityFeedSnapshotMessage,
  ActivityFeedUpdateMessage,
  ActivityFeedClosedMessage,
])
export type ServerMessage = z.infer<typeof ServerMessage>
