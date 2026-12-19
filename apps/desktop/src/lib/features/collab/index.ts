/**
 * Collaboration feature public surface (N32).
 *
 * Pure model + postcard codec + session client + Svelte views. Import from
 * here in the shell/editor; tests live next to each module.
 */

export {
  COLLAB_VERSION,
  CURSOR_COLORS,
  MAX_COMMENT_BODY,
  MAX_DEVICE_LABEL,
  MAX_DISPLAY_NAME,
  MAX_SECTION_LABEL,
  PRESENCE_TTL_MS,
  buildThreads,
  canWrite,
  clampChars,
  collabStateLabel,
  cursorColor,
  mergePresence,
  normalizePresence,
  planReconnect,
  presenceSummary,
  prunePresence,
  removePresence,
  roleLabel,
  sectionLabel,
  threadCounts,
  upsertPresence,
  validateComment,
  type CollabRole,
  type CollabState,
  type Comment,
  type CommentThread,
  type CursorPosition,
  type Presence,
  type ReconnectPlan,
} from './collabModel';

export {
  CollabCodecError,
  commentMessage,
  decodeCollabMessage,
  encodeCollabMessage,
  joinMessage,
  type CollabMessage,
  type CommentMessage,
  type CommentOpKind,
  type CommentRecord,
  type CommentSnapshotMessage,
  type CommitAckMessage,
  type CommitMessage,
  type JoinMessage,
  type LeaveMessage,
  type PresenceMessage,
  type SyncEnvelope,
  type SyncMessage,
  type WelcomeMessage,
} from './collabProtocol';

export {
  CollabClient,
  CollabProtocolError,
  CollabReadOnlyError,
  MAX_COLLAB_CLIENT_ID,
  PRESENCE_HEARTBEAT_MS,
  collabConnectionUrl,
  collabSocketUrl,
  isAccountCollabToken,
  randomCollabClientId,
  type CollabClientOptions,
  type CollabTransport,
  type CollabTransportHooks,
  type PendingUpdate,
  type TransportFactory,
} from './collabClient';

export {
  clampSelection,
  decodeCursor,
  decodePosition,
  docRemapper,
  encodeCursor,
  encodePosition,
  mapCursor,
  offsetForPos,
  posForOffset,
  projectDoc,
  remapTextOffset,
  sectionForPos,
  type DocProjection,
  type EditorSelection,
  type PositionMapper,
} from './cursorAnchor';

export {
  CommentStore,
  mergeCommentRecord,
  replaceComments,
} from './commentStore';

export {
  CollabSession,
  type CollabRoomConfig,
  type CollabRoomTransport,
  type CollabRoomTransportFactory,
  type CollabRoomTransportHooks,
  type CollabSnapshot,
} from './collabSession';

export {
  PresenceSession,
  PRESENCE_HEARTBEAT_MS_JSON,
  PRESENCE_PRUNE_INTERVAL_MS,
  PRESENCE_RECONNECT_BASE_MS,
  PRESENCE_RECONNECT_MAX_MS,
  PRESENCE_RECONNECT_STEP_MS,
  PRESENCE_SEND_GAP_MS,
  createPresenceSession,
  encodeWireCursor,
  parseCursor,
  presenceSocketUrl,
  type PresenceSessionOptions,
} from './presenceClient';


export { default as CommentThreads } from './CommentThreads';
export { default as RemoteCursors } from './RemoteCursors';
