import { createConnection, type Socket } from 'net';
import { SYSTEM_AUTHOR, type OrcdAction, type OrcdMessage } from '../shared/orcd-protocol';
import type { FileRef } from '../shared/ws-protocol';

export interface OrcdClientOpts {
  host: string;
  port: number;
  token: string;
  name: string;
}

type MessageHandler = (msg: OrcdMessage) => void | Promise<void>;

const RECONNECT_DELAY_MS = 2_000;
const MAX_RECONNECT_DELAY_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const HELLO_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 130_000;

/**
 * Client for the orcd TCP socket.
 * Manages connection, reconnection, and message dispatch.
 */
export class OrcdClient {
  /** Nudges a card whose transcript just absorbed a splice, so the pi process
   *  picks the task back up instead of the card stalling after compaction. */
  static readonly BGC_CONTINUE_PROMPT =
    'The system compacted your conversation history just now. Continue the task you were working on.';

  private socket: Socket | null = null;
  /** Chunks of the line currently being received; joined once a newline arrives. */
  private partialLine: Buffer[] = [];
  private connected = false;
  private hasConnectedBefore = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private connectGeneration = 0;
  private handlers = new Set<MessageHandler>();
  private dispatchChain = Promise.resolve();
  private destroyed = false;

  readonly nodeName: string;
  private opts: OrcdClientOpts;

  /** Pending create calls, resolved in the same order orcd accepts them. */
  private pendingCreates: Array<{
    resolve: (sessionId: string) => void;
    reject: (err: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }> = [];

  /** Generic requestId-based pending requests */
  private pending = new Map<
    string,
    { resolve: (m: OrcdMessage) => void; reject: (e: Error) => void; timeout: ReturnType<typeof setTimeout> }
  >();
  private reqCounter = 0;

  /** Cached capabilities from hello handshake */
  capabilities: import('../shared/orcd-protocol').CapabilitiesMessage | null = null;

  /** Track which sessions we consider active (running in orcd) */
  private activeSessions = new Set<string>();

  /** Sessions we marked active only for the duration of a foreground `/compact`
   *  (they were inactive before). Used to know whether compact_done should evict
   *  them — an already-active session must stay active after compaction. */
  private compactActivated = new Set<string>();

  /** Sessions this BE has a card for. A splice landing in such a transcript needs
   *  a continue prompt; splices in card-less sessions (warmed job sessions, etc.)
   *  must not spawn a turn. */
  private cardSessions = new Set<string>();

  /** Callback invoked when OrcdClient reconnects (orcd restarted) */
  private reconnectCallback: (() => void) | null = null;

  constructor(opts: OrcdClientOpts) {
    this.opts = opts;
    this.nodeName = opts.name;
  }

  /**
   * Register a callback for when OrcdClient reconnects to orcd.
   * Fires on re-connections only (not the initial connect).
   */
  onReconnect(cb: () => void): void {
    this.reconnectCallback = cb;
  }

  /** Remember that a card is bound to this session, so a BGC splice landing in its
   *  transcript sends the continue prompt. Idempotent — re-creating the same
   *  session for the same card (resume path) re-tracks harmlessly. */
  trackCard(sessionId: string): void {
    this.cardSessions.add(sessionId);
  }

  /** Forget a card's binding to this session (the card's session was closed out). */
  untrackCard(sessionId: string): void {
    this.cardSessions.delete(sessionId);
  }

  /**
   * Connect to orcd. Reconnects automatically on disconnect.
   */
  connect(): Promise<void> {
    this.socket?.destroy();
    this.socket = null;
    this.partialLine.length = 0;
    const generation = ++this.connectGeneration;
    return new Promise((resolve, reject) => {
      this.destroyed = false;
      let settled = false;
      let dialTimer: ReturnType<typeof setTimeout> | null = null;
      const settle = (err?: Error): void => {
        if (!settled) {
          settled = true;
          if (dialTimer) clearTimeout(dialTimer);
          dialTimer = null;
          if (err) reject(err);
          else resolve();
        }
      };
      const sock = createConnection({ host: this.opts.host, port: this.opts.port }, () => {
        if (dialTimer) clearTimeout(dialTimer);
        dialTimer = null;
        this.connected = true;
        const isReconnect = this.hasConnectedBefore;
        this.hasConnectedBefore = true;
        console.log(`[orcd-client:${this.nodeName}] ${isReconnect ? 're' : ''}connected`);
        this.sayHello()
          .then(() => {
            if (isReconnect) this.reconnectCallback?.();
            this.reconnectAttempt = 0;
            settle();
          })
          .catch((err: Error) => {
            console.error(`[orcd-client:${this.nodeName}] hello failed:`, err.message);
            sock.destroy();
            settle(err);
          });
      });
      dialTimer = setTimeout(() => {
        sock.destroy();
        settle(new Error(`dial timeout after ${CONNECT_TIMEOUT_MS}ms (${this.opts.host}:${this.opts.port})`));
      }, CONNECT_TIMEOUT_MS);

      sock.on('data', (chunk: Buffer) => this.readChunk(chunk));

      sock.on('close', () => {
        this.connected = false;
        // activeSessions is stale after disconnect — orcd may have restarted.
        // Reconcile will re-seed from orcd.list() on reconnect.
        this.activeSessions.clear();
        if (this.destroyed) {
          console.log(`[orcd-client:${this.nodeName}] disconnected after explicit shutdown`);
          return;
        }
        // A newer connect() replaced this socket; its close is not news.
        if (generation !== this.connectGeneration) {
          console.log(`[orcd-client:${this.nodeName}] stale socket closed; a newer connection owns the node`);
          return;
        }
        this.socket = null;
        this.scheduleReconnect();
      });

      sock.on('error', (err) => {
        if (this.connected) {
          console.error(`[orcd-client:${this.nodeName}] socket error:`, err.message);
          return;
        }
        if (this.socket === sock) this.socket = null;
        settle(err);
      });

      this.socket = sock;
    });
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) {
      console.log(`[orcd-client:${this.nodeName}] reconnect already pending or client shut down, skipping`);
      return;
    }
    const delayMs = Math.min(RECONNECT_DELAY_MS * 2 ** this.reconnectAttempt, MAX_RECONNECT_DELAY_MS);
    this.reconnectAttempt += 1;
    console.log(`[orcd-client:${this.nodeName}] disconnected, reconnecting in ${delayMs / 1000}s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err) =>
        console.error(`[orcd-client:${this.nodeName}] reconnect failed:`, (err as Error).message),
      );
    }, delayMs);
  }

  /**
   * Split the byte stream into newline-delimited messages.
   *
   * Transcript messages reach tens of megabytes — one session snapshot carries the
   * whole baseline — and arrive in ~64 KB chunks. Appending each chunk to a growing
   * string and re-slicing it is quadratic: a 48 MB line measured 6.2 s of blocked
   * event loop, which stalled every HTTP and websocket request behind it. Chunks are
   * therefore collected and joined exactly once, when the newline arrives.
   */
  private readChunk(chunk: Buffer): void {
    let start = 0;
    let nl: number;
    while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
      const tail = chunk.subarray(start, nl);
      const line = this.partialLine.length === 0 ? tail : Buffer.concat([...this.partialLine, tail]);
      this.partialLine.length = 0;
      start = nl + 1;
      this.handleLine(line.toString('utf8'));
    }
    if (start < chunk.length) this.partialLine.push(chunk.subarray(start));
  }

  private handleLine(raw: string): void {
    const line = raw.trim();
    if (!line) {
      console.warn(`[orcd-client:${this.nodeName}] skipping empty line from orcd`);
      return;
    }
    try {
      const msg = JSON.parse(line) as OrcdMessage;
      this.dispatch(msg);
    } catch (err) {
      console.warn(
        `[orcd-client:${this.nodeName}] skipping malformed message:`,
        err instanceof Error ? err.message : err,
        'line:',
        line.slice(0, 120),
      );
    }
  }

  disconnect(): void {
    this.destroyed = true;
    this.reconnectAttempt = 0;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.socket?.destroy();
    this.socket = null;
    this.partialLine.length = 0;
    this.connected = false;
  }

  /**
   * Register a handler for all messages from orcd.
   */
  onMessage(handler: MessageHandler): void {
    this.handlers.add(handler);
  }

  offMessage(handler: MessageHandler): void {
    this.handlers.delete(handler);
  }

  /**
   * Send a raw action to orcd.
   */
  send(action: OrcdAction): void {
    if (!this.socket?.writable) {
      console.error(`[orcd-client:${this.nodeName}] not connected, dropping action:`, action.action);
      return;
    }
    this.socket.write(JSON.stringify(action) + '\n');
  }

  private nextRequestId(): string {
    return `${this.nodeName}-${Date.now()}-${this.reqCounter++}`;
  }

  private request(action: OrcdAction, timeoutMs = REQUEST_TIMEOUT_MS): Promise<OrcdMessage> {
    const requestId = this.nextRequestId();
    return new Promise((resolve, reject) => {
      if (!this.socket?.writable) {
        console.warn(`[orcd-client:${this.nodeName}] not connected, cannot send request: ${action.action}`);
        reject(new Error(`OrcdClient[${this.nodeName}] not connected`));
        return;
      }
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`request timeout: ${action.action}`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timeout });
      this.send({ ...action, requestId } as OrcdAction);
    });
  }

  /**
   * Read the node's raw provider definitions. The node owns its config file, so
   * the backend never needs to know where that file lives.
   */
  async getProviders(): Promise<{
    configPath: string;
    providers: Record<string, Record<string, unknown>>;
    defaultProvider: string;
    defaultModel: string;
  }> {
    const msg = await this.request({ action: 'providers_get' } as OrcdAction);
    if (msg.type !== 'providers') throw new Error('expected providers reply');
    return {
      configPath: msg.configPath,
      providers: msg.providers,
      defaultProvider: msg.defaultProvider,
      defaultModel: msg.defaultModel,
    };
  }

  /**
   * Replace the node's providers. The node validates and writes its own config
   * file, then answers with fresh capabilities, which replace the cached ones —
   * every context window and default the backend derives comes from that cache.
   */
  async saveProviders(input: {
    providers: Record<string, Record<string, unknown>>;
    defaultProvider: string;
    defaultModel: string;
  }): Promise<void> {
    const msg = await this.request({ action: 'providers_save', ...input } as OrcdAction);
    if (msg.type !== 'capabilities') throw new Error('expected capabilities reply to providers_save');
    this.capabilities = msg;
  }

  async testProvider(baseUrl: string): Promise<{ ok: boolean; detail: string }> {
    const msg = await this.request({ action: 'provider_test', baseUrl } as OrcdAction);
    if (msg.type !== 'provider_test') throw new Error('expected provider_test reply');
    return { ok: msg.ok, detail: msg.detail };
  }

  /**
   * Create a new session. Returns the session ID assigned by orcd.
   */
  async create(opts: {
    prompt: string;
    cwd: string;
    provider: string;
    model: string;
    effort?: string;
    sessionId?: string;
    contextWindow?: number;
    summarizeThreshold?: number;
    author?: import('../shared/orcd-protocol').OrcdAuthor;
    /** Per-user preference file to write on that node (see CreateAction). */
    preferences?: { email: string; body: string };
  }): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!this.socket?.writable) {
        console.error(`[orcd-client:${this.nodeName}] not connected, cannot create session`);
        reject(new Error('OrcdClient not connected'));
        return;
      }

      const pending = {
        resolve,
        reject,
        timeout: setTimeout(() => {
          const idx = this.pendingCreates.indexOf(pending);
          if (idx !== -1) this.pendingCreates.splice(idx, 1);
          reject(new Error('orcd create timeout'));
        }, 30_000),
      };
      this.pendingCreates.push(pending);

      this.send({
        action: 'create',
        prompt: opts.prompt,
        cwd: opts.cwd,
        provider: opts.provider,
        model: opts.model,
        effort: opts.effort,
        sessionId: opts.sessionId,
        contextWindow: opts.contextWindow,
        summarizeThreshold: opts.summarizeThreshold,
        author: opts.author,
        preferences: opts.preferences,
      });
    });
  }

  /**
   * Re-arm an existing session's scheduled jobs without running a turn (see
   * WarmAction). Resolves once orcd confirms the session is resident, marking it
   * active so reconcile/auto-start treat it as live.
   */
  async warm(opts: {
    sessionId: string;
    cwd: string;
    provider: string;
    model: string;
    contextWindow?: number;
    summarizeThreshold?: number;
  }): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!this.socket?.writable) {
        console.error('[orcd-client] not connected, cannot warm session');
        reject(new Error('OrcdClient not connected'));
        return;
      }

      const pending = {
        resolve,
        reject,
        timeout: setTimeout(() => {
          const idx = this.pendingCreates.indexOf(pending);
          if (idx !== -1) this.pendingCreates.splice(idx, 1);
          reject(new Error('orcd warm timeout'));
        }, 30_000),
      };
      this.pendingCreates.push(pending);

      this.send({
        action: 'warm',
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        provider: opts.provider,
        model: opts.model,
        contextWindow: opts.contextWindow,
        summarizeThreshold: opts.summarizeThreshold,
      });
    });
  }

  /**
   * Send a follow-up message to an existing session.
   */
  message(
    sessionId: string,
    prompt: string,
    effort?: string,
    author?: import('../shared/orcd-protocol').OrcdAuthor,
  ): void {
    this.send({ action: 'message', sessionId, prompt, effort, author });
  }

  /** Cancel the current turn but retain its reusable session runtime. */
  cancel(sessionId: string): void {
    this.send({ action: 'cancel', sessionId });
    this.activeSessions.delete(sessionId);
  }

  /** Permanently close a session and all resources owned by its runtime. */
  close(sessionId: string): void {
    this.send({ action: 'close', sessionId });
    this.activeSessions.delete(sessionId);
    this.cardSessions.delete(sessionId);
  }

  async deleteSession(sessionId: string, cwd: string): Promise<void> {
    const msg = await this.request({ action: 'delete_session', sessionId, cwd } as OrcdAction);
    if (msg.type !== 'ok') throw new Error('expected ok reply');
    this.activeSessions.delete(sessionId);
    this.cardSessions.delete(sessionId);
  }

  /**
   * Subscribe to a session's events.
   */
  subscribe(sessionId: string, afterEventIndex?: number): void {
    this.send({ action: 'subscribe', sessionId, afterEventIndex });
  }

  /**
   * Unsubscribe from a session's events.
   */
  unsubscribe(sessionId: string): void {
    this.send({ action: 'unsubscribe', sessionId });
  }

  /**
   * Change effort level for a session.
   */
  setEffort(sessionId: string, effort: string): void {
    this.send({ action: 'set_effort', sessionId, effort });
  }

  /** Update the automatic background-compaction threshold for a resident session. */
  setSummarizeThreshold(sessionId: string, summarizeThreshold: number): void {
    this.send({ action: 'set_summarize_threshold', sessionId, summarizeThreshold });
  }

  /** Switch the provider/model a resident session runs (same conversation). */
  setModel(sessionId: string, provider: string, model: string): void {
    this.send({ action: 'set_model', sessionId, provider, model });
  }

  /** Compact a session with Orchestrel's incremental background compaction. */
  compact(opts: {
    sessionId: string;
    cwd: string;
    provider: string;
    model: string;
    contextWindow?: number;
    summarizeThreshold?: number;
  }): void {
    this.send({ action: 'compact', ...opts });
  }

  /**
   * List all active sessions. Returns the session list from orcd.
   */
  list(): Promise<import('../shared/orcd-protocol').SessionListMessage> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.offMessage(cb);
        reject(new Error('list timeout'));
      }, 5000);

      const cb = (msg: OrcdMessage) => {
        if (msg.type === 'session_list') {
          clearTimeout(timeout);
          this.offMessage(cb);
          resolve(msg);
        }
      };
      this.onMessage(cb);
      this.send({ action: 'list' });
    });
  }

  /**
   * Perform the hello handshake and cache capabilities.
   */
  async sayHello(): Promise<import('../shared/orcd-protocol').CapabilitiesMessage> {
    const msg = await this.request({ action: 'hello', token: this.opts.token } as OrcdAction, HELLO_TIMEOUT_MS);
    if (msg.type !== 'capabilities') throw new Error('expected capabilities reply to hello');
    this.capabilities = msg;
    return msg;
  }

  /**
   * Validate that a path exists on the remote node.
   */
  async pathValidate(
    path: string,
  ): Promise<{ exists: boolean; isGitRepo: boolean; defaultBranch: string | null; gitCommonDir: string | null }> {
    const msg = await this.request({ action: 'path_validate', path } as OrcdAction);
    if (msg.type !== 'path_validated') throw new Error('expected path_validated reply');
    return {
      exists: msg.exists,
      isGitRepo: msg.isGitRepo,
      defaultBranch: msg.defaultBranch,
      gitCommonDir: msg.gitCommonDir,
    };
  }

  /**
   * Prepare a worktree on the remote node.
   */
  async worktreePrepare(opts: {
    projectPath: string;
    branch: string;
    sourceBranch?: string;
    setupCommands?: string;
  }): Promise<{ path: string; branch: string }> {
    const msg = await this.request({ action: 'worktree_prepare', ...opts } as OrcdAction);
    if (msg.type !== 'worktree_ready') throw new Error('expected worktree_ready reply');
    return { path: msg.path, branch: msg.branch };
  }

  /**
   * Remove a worktree on the remote node.
   */
  async worktreeRemove(projectPath: string, path: string): Promise<void> {
    const msg = await this.request({ action: 'worktree_remove', projectPath, path } as OrcdAction);
    if (msg.type !== 'ok') throw new Error('expected ok reply');
  }

  async stageFile(opts: {
    cardId: number;
    file: Pick<FileRef, 'id' | 'name' | 'mimeType' | 'size'>;
    bytes: Buffer;
  }): Promise<FileRef> {
    const msg = await this.request({
      action: 'file_stage',
      cardId: opts.cardId,
      file: { ...opts.file, base64: opts.bytes.toString('base64') },
    });
    if (msg.type !== 'file_staged') throw new Error('unexpected file staging response');
    return msg.file;
  }

  /**
   * Get session history (conversation messages) from the remote node's local files.
   */
  async getTranscriptSnapshot(sessionId: string, cursor?: import('../shared/transcript-sync').TranscriptCursor) {
    const msg = await this.request({ action: 'get_transcript', sessionId, ...(cursor ? { cursor } : {}) });
    if (msg.type !== 'transcript_snapshot') throw new Error('Expected transcript snapshot');
    // A replayed answer carries no snapshot: orcd already sent the events the
    // caller missed, so the caller keeps the state it had.
    return { snapshot: msg.snapshot, replayed: msg.replayed === true };
  }

  async getHistoryPage(
    sessionId: string,
    cwd: string,
    page: import('../shared/transcript-history').TranscriptHistoryRequest,
  ) {
    const msg = await this.request({ action: 'get_history_page', sessionId, cwd, page });
    if (msg.type !== 'history_page') throw new Error('Expected history page reply');
    return msg.page;
  }

  async getHistory(sessionId: string, cwd: string): Promise<unknown[]> {
    const msg = await this.request({ action: 'get_history', sessionId, cwd } as OrcdAction);
    if (msg.type !== 'history') throw new Error('expected history reply');
    return msg.messages;
  }

  isConnected(): boolean {
    return this.connected;
  }

  isActive(sessionId: string): boolean {
    return this.activeSessions.has(sessionId);
  }

  /**
   * Mark a session as active in the local tracking set and subscribe to its
   * events on the orcd socket. Used at startup to seed activeSessions for
   * sessions that survived a web server restart — subscribing ensures we
   * receive session_exit (and other events) even though this client connection
   * wasn't the one that originally created the session.
   */
  markActive(sessionId: string): void {
    this.activeSessions.add(sessionId);
    this.subscribe(sessionId);
  }

  private dispatch(msg: OrcdMessage): void {
    // Short-circuit: if the message carries a requestId matching a pending request, resolve it directly.
    // This only fires for messages sent via request(), never for create/list which don't set requestId.
    const anyMsg = msg as OrcdMessage & { requestId?: string };
    if (anyMsg.requestId && this.pending.has(anyMsg.requestId)) {
      const p = this.pending.get(anyMsg.requestId)!;
      clearTimeout(p.timeout);
      this.pending.delete(anyMsg.requestId);
      if (msg.type === 'error') p.reject(new Error((msg as { error: string }).error));
      else p.resolve(msg);
      console.log(`[orcd-client:${this.nodeName}] request ${anyMsg.requestId} resolved (${msg.type})`);
      return;
    }

    // Handle session_created for pending create calls
    if (msg.type === 'session_created') {
      this.activeSessions.add(msg.sessionId);
      const pending = this.pendingCreates.shift();
      if (pending) {
        clearTimeout(pending.timeout);
        pending.resolve(msg.sessionId);
      }
    }

    if (msg.type === 'error' && msg.sessionId === '') {
      const pending = this.pendingCreates.shift();
      if (pending) {
        clearTimeout(pending.timeout);
        pending.reject(new Error(msg.error));
      }
    }

    // Track session lifecycle — only on actual exit, not on result
    if (msg.type === 'session_exit') {
      this.activeSessions.delete(msg.sessionId);
      this.cardSessions.delete(msg.sessionId);
    }

    // A foreground `/compact` runs session.compact() OUTSIDE a run loop, so orcd
    // emits no session_created/session_exit for it — isActive() would report the
    // session inactive for the whole compaction. Moving the card to running then
    // fires auto-start, which sees "inactive" and spawns a throwaway empty-prompt
    // turn that instantly exits, flickering the card back to review. Treat the
    // compaction window as active so auto-start + agent:status leave the card
    // running for its full duration.
    if (msg.type === 'stream_event') {
      const ev = msg.event as { type?: string; subtype?: string } | undefined;
      if (ev?.type === 'system') {
        // A manual compact (button or /compact) runs outside a run loop on an idle
        // session, so orcd emits no session_created/session_exit for it — isActive()
        // would report the session inactive for the whole compaction. Activating the
        // compaction window keeps auto-start and agent:status from yanking the card
        // out of running mid-compact. A mid-run BGC's session is already active, so
        // this only ever flips an idle session.
        if (
          (ev.subtype === 'compact_started' || ev.subtype === 'bgc_started') &&
          !this.activeSessions.has(msg.sessionId)
        ) {
          this.activeSessions.add(msg.sessionId);
          this.compactActivated.add(msg.sessionId);
        }
        // Only evict if THIS compaction is what marked the session active. A compact
        // on a genuinely-running session must stay active afterward.
        if (
          (ev.subtype === 'compact_done' || ev.subtype === 'compact_boundary' || ev.subtype === 'bgc_failed') &&
          this.compactActivated.delete(msg.sessionId)
        ) {
          this.activeSessions.delete(msg.sessionId);
        }
        // compact_boundary means a compaction splice just landed in this transcript.
        // The pi process needs a nudge to pick the task back up, or the card stalls
        // after compaction. A prompt sent mid-run is held by orcd until the splice
        // lands, so it is safe to send here regardless of run state. Manual
        // /compact ends with compact_done, not compact_boundary, so this only ever
        // fires for background compaction.
        if (ev.subtype === 'compact_boundary' && this.cardSessions.has(msg.sessionId)) {
          this.message(msg.sessionId, OrcdClient.BGC_CONTINUE_PROMPT, undefined, SYSTEM_AUTHOR);
        }
      }
    }

    // On CC session fork, also track the new id so isActive()/subscribe() work
    if (msg.type === 'session_id_update' && this.activeSessions.has(msg.sessionId)) {
      this.activeSessions.add(msg.newSessionId);
    }
    // A forked card session must keep its card binding on the new id, or the next
    // splice lands in a session the nudge no longer recognizes.
    if (msg.type === 'session_id_update' && this.cardSessions.has(msg.sessionId)) {
      this.cardSessions.delete(msg.sessionId);
      this.cardSessions.add(msg.newSessionId);
    }

    this.dispatchChain = this.dispatchChain
      .catch(() => {})
      .then(async () => {
        for (const handler of this.handlers) {
          try {
            await handler(msg);
          } catch (err) {
            console.error(`[orcd-client:${this.nodeName}] handler error:`, err);
          }
        }
      });
  }
}
