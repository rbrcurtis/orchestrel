// ── Client → orcd ────────────────────────────────────────────────────────────

/**
 * Who sent the prompt that opened or continued this turn. Written by orcd as a
 * `type:'custom'` (`customType:'orc.author'`) entry immediately before the user
 * message, so the session JSONL is self-describing about who was working. A
 * per-node memory maintainer can attribute authorship (and feed preference
 * learning) from the file alone, without backend DB access.
 *
 * kind:'human' — a real person drove this turn (CF/Apache identity). Feeds
 * preference learning and drives Part 3 preference injection.
 * kind:'system' — auto-start on card move, sleep wakes, scheduled jobs, or any
 * prompt with no identity. Must never inherit the card's last operator, so a
 * human is never attributed for autonomous work.
 */
export interface OrcdAuthor {
  userId: number;
  email: string;
  kind: 'human' | 'system';
}

/**
 * The author for any prompt with no human operator: auto-start on a card move,
 * a sleep wake, a scheduled job, or a prompt that carried no identity. Never
 * inherits the card's last operator, so autonomous work is never attributed to
 * a person.
 */
export const SYSTEM_AUTHOR: OrcdAuthor = { userId: 0, email: 'system', kind: 'system' };

export interface CreateAction {
  action: 'create';
  prompt: string;
  cwd: string;
  provider: string;
  model: string;
  effort?: string; // 'adaptive' | 'high' | 'medium' | 'low' | 'disabled'
  sessionId?: string; // Resume existing session
  contextWindow?: number;
  summarizeThreshold?: number; // 0-1, fraction of context window to trigger compaction
  author?: OrcdAuthor;
  /** Sync for one user's preference file: the body the backend read from its own
   * data/preferences (the maintainer writes only there). orcd writes it to its own
   * <dir>/<email>.md before starting the session, and every later session on that
   * node reads it the usual way. Absent = nothing to sync (older backend, or an
   * autonomous start the backend attributes to no user). */
  preferences?: { email: string; body: string };
  requestId?: string;
}

export interface MessageAction {
  action: 'message';
  sessionId: string;
  prompt: string;
  // Current card effort, so a mid-session thinking-level change applies to
  // this turn even when no set_effort preceded it (e.g. orcd restarted and
  // re-instantiated the session after the card was edited).
  effort?: string;
  author?: OrcdAuthor;
  requestId?: string;
}

// Re-instantiate an existing session WITHOUT running a turn, purely to re-arm
// its in-process pi-subagents scheduler (lives only in orcd memory and is lost
// on restart). The session stays alive until its scheduled jobs fire — see
// hasEnabledScheduledJobs. Used at orc-backend startup/reconnect to make
// scheduled background agents survive orcd restarts.
export interface WarmAction {
  action: 'warm';
  sessionId: string;
  cwd: string;
  provider: string;
  model: string;
  contextWindow?: number;
  summarizeThreshold?: number;
}

export interface SetEffortAction {
  action: 'set_effort';
  sessionId: string;
  effort: string;
  requestId?: string;
}

export interface SetSummarizeThresholdAction {
  action: 'set_summarize_threshold';
  sessionId: string;
  summarizeThreshold: number;
  requestId?: string;
}

export interface SetModelAction {
  action: 'set_model';
  sessionId: string;
  provider: string;
  model: string;
  requestId?: string;
}

export interface SubscribeAction {
  action: 'subscribe';
  sessionId: string;
  afterEventIndex?: number;
  requestId?: string;
}

export interface UnsubscribeAction {
  action: 'unsubscribe';
  sessionId: string;
  requestId?: string;
}

export interface ListAction {
  action: 'list';
  requestId?: string;
}

export interface CancelAction {
  action: 'cancel';
  sessionId: string;
  requestId?: string;
}

export interface CloseAction {
  action: 'close';
  sessionId: string;
  requestId?: string;
}

export interface DeleteSessionAction {
  action: 'delete_session';
  sessionId: string;
  cwd: string;
  requestId?: string;
}

export interface RewindTarget {
  entryId?: string;
  text?: string;
  initial?: boolean;
}

export interface RewindLastUserAction extends RewindTarget {
  action: 'rewind_last_user';
  sessionId: string;
  cwd: string;
  requestId?: string;
}

export interface CompactAction {
  action: 'compact';
  sessionId: string;
  cwd: string;
  provider: string;
  model: string;
  contextWindow?: number;
  summarizeThreshold?: number;
  requestId?: string;
}

export interface HelloAction {
  action: 'hello';
  token: string;
  requestId?: string;
}

export interface CapabilitiesAction {
  action: 'capabilities';
  requestId?: string;
}

/** Raw provider definitions for one node's config file (unresolved templates). */
export interface ProviderConfigPayload {
  providers: Record<string, Record<string, unknown>>;
  defaultProvider: string;
  defaultModel: string;
}

export interface GetProvidersAction {
  action: 'providers_get';
  requestId?: string;
}

export interface SaveProvidersAction extends ProviderConfigPayload {
  action: 'providers_save';
  requestId?: string;
}

export interface TestProviderAction {
  action: 'provider_test';
  requestId?: string;
  baseUrl: string;
}

export interface WorktreePrepareAction {
  action: 'worktree_prepare';
  requestId?: string;
  projectPath: string;
  branch: string;
  sourceBranch?: string;
  setupCommands?: string;
}

export interface WorktreeRemoveAction {
  action: 'worktree_remove';
  requestId?: string;
  projectPath: string;
  path: string;
}

export interface PathValidateAction {
  action: 'path_validate';
  requestId?: string;
  path: string;
}

export interface GetTranscriptAction {
  action: 'get_transcript';
  requestId?: string;
  sessionId: string;
  // The subscriber's last known cursor. When orcd still holds the events after
  // it, it replays only those instead of rebuilding the whole transcript state.
  cursor?: import('./transcript-sync').TranscriptCursor;
}

export interface GetHistoryPageAction {
  action: 'get_history_page';
  requestId?: string;
  sessionId: string;
  cwd: string;
  page: import('./transcript-history').TranscriptHistoryRequest;
}

export interface GetHistoryAction {
  action: 'get_history';
  requestId?: string;
  sessionId: string;
  cwd: string;
}

export interface FileStageAction {
  action: 'file_stage';
  requestId?: string;
  cardId: number;
  file: {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    base64: string;
  };
}

export type OrcdAction =
  | CreateAction
  | MessageAction
  | WarmAction
  | SetEffortAction
  | SetSummarizeThresholdAction
  | SetModelAction
  | SubscribeAction
  | UnsubscribeAction
  | ListAction
  | CancelAction
  | CloseAction
  | DeleteSessionAction
  | CompactAction
  | RewindLastUserAction
  | HelloAction
  | CapabilitiesAction
  | GetProvidersAction
  | SaveProvidersAction
  | TestProviderAction
  | WorktreePrepareAction
  | WorktreeRemoveAction
  | PathValidateAction
  | GetHistoryAction
  | GetHistoryPageAction
  | GetTranscriptAction
  | FileStageAction;

// ── orcd → Client ────────────────────────────────────────────────────────────

export interface SessionCreatedMessage {
  type: 'session_created';
  sessionId: string;
}

export interface StreamEventMessage {
  type: 'stream_event';
  sessionId: string;
  // Index into the session's raw event buffer, set by a reconnect replay. A
  // transcript envelope replay carries its own cursor, so it omits this.
  eventIndex?: number;
  event: unknown; // Runtime stream event
}

export interface SessionResultMessage {
  type: 'result';
  sessionId: string;
  eventIndex: number;
  result: unknown; // Runtime turn result
}

export interface TurnCompleteMessage {
  type: 'turn_complete';
  sessionId: string;
  eventIndex: number;
  hasPendingAsyncTasks: boolean;
}

export interface SessionErrorMessage {
  type: 'error';
  sessionId: string;
  error: string;
  requestId?: string;
}

export interface SessionExitMessage {
  type: 'session_exit';
  sessionId: string;
  state: 'completed' | 'errored' | 'stopped';
}

export interface ContextUsageMessage {
  type: 'context_usage';
  sessionId: string;
  contextTokens: number;
  contextWindow: number;
}

export interface SessionIdUpdateMessage {
  type: 'session_id_update';
  sessionId: string; // orcd-level session id (unchanged, for routing)
  newSessionId: string; // Runtime session id after a fork
}

export interface SessionListMessage {
  type: 'session_list';
  sessions: Array<{
    id: string;
    state: 'running' | 'completed' | 'errored' | 'stopped';
    cwd: string;
  }>;
  requestId?: string;
}

export interface CapabilityProvider {
  id: string;
  label: string;
  models: Array<{
    alias: string;
    label: string;
    contextWindow: number;
    thinkingLevel?: string;
    summarizeThreshold?: number;
  }>;
}

export interface CapabilitiesMessage {
  type: 'capabilities';
  requestId?: string;
  name: string;
  providers: CapabilityProvider[];
  defaults: { provider: string; model: string; thinkingLevel?: string };
}

/** Fields the settings UI edits. `configPath` is where a save will land. */
export interface ProvidersMessage extends ProviderConfigPayload {
  type: 'providers';
  requestId?: string;
  configPath: string;
}

export interface ProviderTestMessage {
  type: 'provider_test';
  requestId?: string;
  baseUrl: string;
  ok: boolean;
  detail: string;
}

export interface WorktreeReadyMessage {
  type: 'worktree_ready';
  requestId?: string;
  path: string;
  branch: string;
}

export interface OkMessage {
  type: 'ok';
  requestId?: string;
}

export interface PathValidatedMessage {
  type: 'path_validated';
  requestId?: string;
  exists: boolean;
  isGitRepo: boolean;
  defaultBranch: string | null;
  gitCommonDir: string | null;
}

export interface TranscriptSnapshotMessage {
  type: 'transcript_snapshot';
  requestId?: string;
  snapshot: {
    cursor: import('./transcript-sync').TranscriptCursor;
    state: import('./transcript-sync').TranscriptState;
  } | null;
  // Set when orcd answered the cursor with the missed events (sent through the
  // normal stream_event path) and no snapshot was needed.
  replayed?: boolean;
}

export interface TranscriptReply {
  snapshot: TranscriptSnapshotMessage['snapshot'];
  // True when the events after the caller's cursor were replayed, so `snapshot`
  // is null and the caller keeps the state it already had.
  replayed: boolean;
}

export interface HistoryPageMessage {
  type: 'history_page';
  requestId?: string;
  page: import('./transcript-history').TranscriptHistoryPage;
}

export interface HistoryMessage {
  type: 'history';
  requestId?: string;
  messages: unknown[];
}

export interface FileStagedMessage {
  type: 'file_staged';
  requestId?: string;
  file: {
    id: string;
    name: string;
    mimeType: string;
    path: string;
    size: number;
  };
}

export type OrcdMessage =
  | SessionCreatedMessage
  | StreamEventMessage
  | SessionResultMessage
  | TurnCompleteMessage
  | SessionErrorMessage
  | SessionExitMessage
  | ContextUsageMessage
  | SessionIdUpdateMessage
  | SessionListMessage
  | CapabilitiesMessage
  | ProvidersMessage
  | ProviderTestMessage
  | WorktreeReadyMessage
  | OkMessage
  | PathValidatedMessage
  | HistoryMessage
  | HistoryPageMessage
  | TranscriptSnapshotMessage
  | FileStagedMessage;
