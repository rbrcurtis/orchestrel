import { createServer, type Server, type Socket } from 'net';
import {
  SYSTEM_AUTHOR,
  type CapabilitiesMessage,
  type OrcdAction,
  type OrcdAuthor,
  type OrcdMessage,
} from '../shared/orcd-protocol';
import { isCompactCommand } from '../shared/slash-commands';
import { readProviderFile, saveProviderFile, testProviderEndpoint } from './provider-config';
import type { ProviderConfig } from './config';
import { fileStager } from './file-staging';

export interface OrcdListenConfig {
  listen: { host: string; port: number };
  authToken: string;
  name: string;
  ringBufferSize?: number;
  /** User whose preference file sessions without a human author get. */
  defaultUser?: string;
  /** Directory holding one preference file per user (<email>.md). */
  preferencesDir?: string;
}
import { OrcdSession, type SessionEventCallback } from './session';
import { SessionStore } from './session-store';
import { DEFAULT_PREFERENCES_DIR, loadUserPrefs, resolvePrefEmail, saveUserPrefs } from './preferences';

interface ClientState {
  socket: Socket;
  subscriptions: Map<string, SessionEventCallback>;
  authenticated: boolean;
}

function sessionStillNeedsContinue(session: OrcdSession, reason: 'errored' | 'window-exhausted'): boolean {
  return reason === 'errored' ? session.state === 'errored' : session.endedOnWindowExhaustion();
}

export class OrcdServer {
  private server: Server | null = null;
  private clients = new Set<ClientState>();
  readonly store = new SessionStore();
  // Session ID → in-flight BGC promise. Keeping the promise (not just a flag) lets a
  // prompt arriving mid-compact join it and hold until the splice has landed.
  private compacting = new Map<string, Promise<void>>();
  private pendingApply = new Map<string, import('@earendil-works/pi-coding-agent').CompactionResult>();
  // Context size at which a BGC attempt found nothing to compact. `context_usage`
  // fires on every streaming delta, so without this a failing attempt retries
  // hundreds of times per second while the context stays over threshold (severe on
  // small-window models). A new size means the branch changed and a retry is due.
  private bgcNoopTokens = new Map<string, number>();
  // Overflow-forced compactions taken since this session last finished a clean run. A
  // summarizer that cannot shrink the conversation enough would otherwise loop: error →
  // compact → continue → error. Three attempts is well past the two a real overflow needs
  // (the first splices, the continue turn either fits or compacts again).
  private overflowCompactions = new Map<string, number>();
  // Prompts gated on an in-flight BGC. A rehydrated compact must not drop its
  // session from the store while a held prompt is about to start a turn on it.
  private heldPrompts = new Map<string, number>();

  /**
   * Queue `dispatch` behind the session's in-flight compaction: it runs once the
   * splice has landed (or the attempt failed), so the turn's first request sees
   * the post-compaction context. The hold is counted so the rehydrated-compact
   * cleanup can't remove the store entry mid-handoff.
   */
  private holdPrompt(session: OrcdSession, dispatch: () => void): void {
    const sid = session.id;
    const gate = this.compacting.get(sid);
    if (!gate) {
      console.log(`[orcd:${sid.slice(0, 8)}:bgc] gate settled before hold; dispatching now`);
      dispatch();
      return;
    }
    this.heldPrompts.set(sid, (this.heldPrompts.get(sid) ?? 0) + 1);
    void gate.then(() => {
      const left = (this.heldPrompts.get(sid) ?? 1) - 1;
      if (left <= 0) this.heldPrompts.delete(sid);
      else this.heldPrompts.set(sid, left);
      dispatch();
    });
  }

  constructor(
    private opts: OrcdListenConfig,
    private providers: Record<string, ProviderConfig>,
    private defaults: { provider: string; model: string; thinkingLevel?: string },
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = createServer((socket) => this.handleConnection(socket));
      this.server.on('error', reject);
      this.server.listen(this.opts.listen.port, this.opts.listen.host, () => {
        console.log(`[orcd] listening on ${this.opts.listen.host}:${this.opts.listen.port}`);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const client of this.clients) client.socket.destroy();
    await Promise.all(
      this.store.values().map(async (session) => {
        await session.dispose().catch((err: unknown) => {
          console.error(`[orcd] failed to dispose session ${session.id.slice(0, 8)}:`, err);
        });
        this.store.remove(session.id);
      }),
    );
    await new Promise<void>((resolve) => {
      if (!this.server) {
        console.log('[orcd] listener already stopped');
        resolve();
        return;
      }
      this.server.close(() => resolve());
    });
    this.server = null;
    console.log('[orcd] stopped');
  }

  private handleConnection(socket: Socket): void {
    const client: ClientState = { socket, subscriptions: new Map(), authenticated: false };
    this.clients.add(client);
    console.log('[orcd] client connected');

    let buf = '';
    socket.on('data', (data) => {
      buf += data.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const action = JSON.parse(line) as OrcdAction;
          this.handleAction(client, action);
        } catch (err) {
          console.error(`[orcd] parse error on action line:`, err);
          this.send(client, { type: 'error', sessionId: '', error: `parse error: ${err}` });
        }
      }
    });

    socket.on('close', () => {
      for (const [sessionId, cb] of client.subscriptions) {
        this.store.get(sessionId)?.unsubscribe(cb);
      }
      this.clients.delete(client);
      console.log('[orcd] client disconnected');
    });

    socket.on('error', (err) => {
      console.error('[orcd] client error:', err.message);
    });
  }

  private send(client: ClientState, msg: OrcdMessage): void {
    if (client.socket.writable) {
      client.socket.write(JSON.stringify(msg) + '\n');
    }
  }

  private handleAction(client: ClientState, action: OrcdAction): void {
    if (action.action === 'hello') {
      console.log('[orcd] hello received');
      this.handleHello(client, action);
      return;
    }
    if (!client.authenticated) {
      console.warn('[orcd] dropping action before hello:', action.action);
      return;
    }
    switch (action.action) {
      case 'create':
        this.handleCreate(client, action);
        break;
      case 'message':
        this.handleMessage(client, action);
        break;
      case 'warm':
        this.handleWarm(client, action);
        break;
      case 'set_effort':
        this.handleSetEffort(action);
        break;
      case 'set_summarize_threshold':
        this.handleSetSummarizeThreshold(action);
        break;
      case 'set_model':
        this.handleSetModel(action);
        break;
      case 'subscribe':
        this.handleSubscribe(client, action);
        break;
      case 'unsubscribe':
        this.handleUnsubscribe(client, action);
        break;
      case 'list':
        this.send(client, { type: 'session_list', sessions: this.store.list() });
        break;
      case 'cancel':
        this.handleCancel(action);
        break;
      case 'close':
        this.handleClose(action);
        break;
      case 'delete_session':
        void this.handleDeleteSession(client, action);
        break;
      case 'compact':
        this.handleCompact(client, action);
        break;
      case 'capabilities':
        this.send(client, this.buildCapabilities(action.requestId));
        break;
      case 'providers_get': {
        try {
          const snap = readProviderFile();
          this.send(client, { type: 'providers', requestId: action.requestId, ...snap });
        } catch (err) {
          console.warn('[orcd] providers_get failed:', err instanceof Error ? err.message : String(err));
          this.sendError(client, action.requestId, err);
        }
        break;
      }
      case 'providers_save':
        this.handleProvidersSave(client, action);
        break;
      case 'provider_test':
        void this.handleProviderTest(client, action);
        break;
      case 'worktree_prepare':
        this.handleWorktreePrepare(client, action);
        break;
      case 'worktree_remove':
        this.handleWorktreeRemove(client, action);
        break;
      case 'path_validate':
        this.handlePathValidate(client, action);
        break;
      case 'get_transcript': {
        const session = this.store.get(action.sessionId);
        const decision = session?.replayTranscript(action.cursor);
        if (decision?.type === 'replay') {
          // The subscriber's cursor is still inside the replay window, so the events
          // after it are all it needs. Send them down the normal event path and skip
          // the snapshot: the client applies them to the replica that produced the
          // cursor. Only a cursor orcd cannot replay falls back to a snapshot.
          for (const envelope of decision.events) {
            this.send(client, {
              type: 'stream_event',
              sessionId: action.sessionId,
              event: { type: 'transcript_event', envelope },
            });
          }
          this.send(client, {
            type: 'transcript_snapshot',
            requestId: action.requestId,
            snapshot: null,
            replayed: true,
          });
          break;
        }
        this.send(client, {
          type: 'transcript_snapshot',
          requestId: action.requestId,
          snapshot: session?.getTranscriptSnapshot() ?? null,
        });
        break;
      }
      case 'get_history_page':
        void this.handleGetHistoryPage(client, action);
        break;
      case 'get_history':
        this.handleGetHistory(client, action);
        break;
      case 'file_stage':
        this.handleFileStage(client, action);
        break;
    }
  }

  private handleFileStage(client: ClientState, action: OrcdAction & { action: 'file_stage' }): void {
    try {
      const file = fileStager.stage(action);
      this.send(client, { type: 'file_staged', requestId: action.requestId, file });
    } catch (err) {
      console.error('[orcd] file_stage failed:', err instanceof Error ? err.message : String(err));
      this.send(client, {
        type: 'error',
        sessionId: '',
        requestId: action.requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Replace this node's providers with an edited set. The file is written first
   * and the in-memory providers are swapped as a whole object, so a session
   * already running keeps the provider config it started with while new sessions
   * pick up the edit.
   */
  private handleProvidersSave(client: ClientState, action: OrcdAction & { action: 'providers_save' }): void {
    try {
      const saved = saveProviderFile({
        providers: action.providers,
        defaultProvider: action.defaultProvider,
        defaultModel: action.defaultModel,
      });
      this.providers = saved.config.providers;
      this.defaults = {
        provider: saved.config.defaultProvider,
        model: saved.config.defaultModel,
        ...(saved.config.defaultThinkingLevel ? { thinkingLevel: saved.config.defaultThinkingLevel } : {}),
      };
      console.log(
        `[orcd] providers saved to ${saved.configPath} (${Object.keys(saved.config.providers).length} provider(s))`,
      );
      this.send(client, this.buildCapabilities(action.requestId));
    } catch (err) {
      console.warn('[orcd] providers_save rejected:', err instanceof Error ? err.message : String(err));
      this.sendError(client, action.requestId, err);
    }
  }

  private async handleProviderTest(
    client: ClientState,
    action: OrcdAction & { action: 'provider_test' },
  ): Promise<void> {
    const result = await testProviderEndpoint(action.baseUrl);
    this.send(client, { type: 'provider_test', requestId: action.requestId, baseUrl: action.baseUrl, ...result });
  }

  private sendError(client: ClientState, requestId: string | undefined, err: unknown): void {
    this.send(client, {
      type: 'error',
      sessionId: '',
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  private buildCapabilities(requestId?: string): CapabilitiesMessage {
    const providers = Object.entries(this.providers).map(([id, cfg]) => ({
      id,
      label: cfg.label ?? id,
      models: Object.entries(cfg.modelLabels ?? {}).map(([, m]) => ({
        alias: m.alias,
        label: m.label,
        contextWindow: m.contextWindow,
        ...(m.thinkingLevel ? { thinkingLevel: m.thinkingLevel } : {}),
        ...(m.summarizeThreshold != null ? { summarizeThreshold: m.summarizeThreshold } : {}),
      })),
    }));
    return { type: 'capabilities', requestId, name: this.opts.name, providers, defaults: this.defaults };
  }

  private handleHello(client: ClientState, action: OrcdAction & { action: 'hello' }): void {
    if (action.token !== this.opts.authToken) {
      console.warn('[orcd] hello: invalid token, closing connection');
      this.send(client, { type: 'error', sessionId: '', error: 'invalid token', requestId: action.requestId });
      client.socket.destroy();
      return;
    }
    client.authenticated = true;
    this.send(client, this.buildCapabilities(action.requestId));
  }

  /** The acting user's preference file body, or undefined to inject nothing.
   * Sessions without a human author (auto-start, sleep wake) get the node default. */
  private prefsFor(author?: OrcdAuthor): string | undefined {
    const email = resolvePrefEmail(author, this.opts.defaultUser);
    if (!email) {
      console.log('[orcd] no author and no defaultUser; injecting no preferences');
      return undefined;
    }
    return loadUserPrefs(email, this.opts.preferencesDir ?? DEFAULT_PREFERENCES_DIR);
  }

  /** Write the preference file the backend shipped with a create action, so the
   * session that follows — and every later one — reads it the usual local way. */
  private syncPrefsFromBackend(payload: { email: string; body: string } | undefined): void {
    if (!payload) {
      console.log("[orcd] create carried no preferences; using this node's copy");
      return;
    }
    saveUserPrefs(payload.email, payload.body, this.opts.preferencesDir ?? DEFAULT_PREFERENCES_DIR);
  }

  private handleCreate(client: ClientState, action: OrcdAction & { action: 'create' }): void {
    const existing = action.sessionId ? this.store.get(action.sessionId) : undefined;
    if (existing) {
      if (!client.subscriptions.has(existing.id)) {
        const cb: SessionEventCallback = (msg) => this.send(client, msg);
        client.subscriptions.set(existing.id, cb);
        existing.subscribe(cb);
      }
      this.send(client, { type: 'session_created', sessionId: existing.id });
      const runPrompt = () =>
        existing.sendMessage(action.prompt, action.effort, action.author).finally(() => {
          console.log(`[orcd] session ${existing.id.slice(0, 8)} follow-up exited (state=${existing.state})`);
        });
      const launch = (): void => {
        // Self-heal a stale runtime: a card's provider/model may have changed
        // while this session stayed resident (the UI can't hot-swap it alone).
        // Switch before prompting so the turn runs the newly selected model;
        // if the switch is unsupported, log and continue on the old model.
        if (existing.model !== action.model || existing.provider !== action.provider) {
          const cfg = this.providers[action.provider];
          if (cfg) {
            existing
              .setModel(action.provider, action.model, cfg)
              .then(runPrompt)
              .catch((err: unknown) => {
                console.error(
                  `[orcd:${existing.id.slice(0, 8)}] set_model on resume failed:`,
                  err instanceof Error ? err.message : String(err),
                );
                runPrompt();
              });
            console.log(`[orcd:${existing.id.slice(0, 8)}] reusing resident session with model switch`);
            return;
          }
          console.error(`[orcd:${existing.id.slice(0, 8)}] set_model on resume: unknown provider ${action.provider}`);
        }
        runPrompt();
      };
      const inFlight = this.compacting.get(existing.id);
      if (inFlight) {
        this.holdPrompt(existing, launch);
      }
      console.log(
        inFlight
          ? `[orcd:${existing.id.slice(0, 8)}:bgc] prompt held until in-flight compaction settles`
          : `[orcd] reusing resident session ${existing.id.slice(0, 8)}`,
      );
      if (!inFlight) launch();
      return;
    }

    const providerCfg = this.providers[action.provider];
    if (!providerCfg) {
      console.error(`[orcd] handleCreate: unknown provider ${action.provider}`);
      this.send(client, { type: 'error', sessionId: '', error: `unknown provider: ${action.provider}` });
      return;
    }

    // Sync before the session is built: the prefs it injects come from the file this
    // writes, so the first session on a node sees the backend's copy, not a stale one.
    this.syncPrefsFromBackend(action.preferences);

    const session = new OrcdSession({
      cwd: action.cwd,
      model: action.model,
      provider: action.provider,
      providerConfig: providerCfg,
      providers: this.providers,
      sessionId: action.sessionId,
      contextWindow: action.contextWindow,
      summarizeThreshold: action.summarizeThreshold,
      bufferSize: this.opts.ringBufferSize,
      onFork: (oldId, newId) => this.store.alias(oldId, newId),
      prefs: this.prefsFor(action.author),
    });

    this.store.add(session);
    this.attachLifecycleHooks(session);

    // Auto-subscribe the creating client
    const cb: SessionEventCallback = (msg) => this.send(client, msg);
    client.subscriptions.set(session.id, cb);
    session.subscribe(cb);

    this.send(client, { type: 'session_created', sessionId: session.id });

    const effort = action.effort ?? 'high';

    session
      .run({
        prompt: action.prompt,
        resume: !!action.sessionId,
        effort,
        author: action.author,
      })
      .finally(() => {
        console.log(`[orcd] session ${session.id.slice(0, 8)} exited (state=${session.state})`);
      });
  }

  // Re-arm a session's scheduled jobs after an orcd restart without running a
  // turn. If the session is already resident (and thus already armed), just
  // re-confirm it to the caller. Otherwise resume it and hold it open via
  // OrcdSession.warm() until its scheduled jobs fire.
  private handleWarm(client: ClientState, action: OrcdAction & { action: 'warm' }): void {
    const existing = this.store.get(action.sessionId);
    if (existing) {
      console.log(`[orcd:${existing.id.slice(0, 8)}] warm: session already resident, re-confirming`);
      this.send(client, { type: 'session_created', sessionId: existing.id });
      return;
    }

    const providerCfg = this.providers[action.provider];
    if (!providerCfg) {
      console.error(`[orcd] handleWarm: unknown provider ${action.provider}`);
      this.send(client, { type: 'error', sessionId: '', error: `unknown provider: ${action.provider}` });
      return;
    }

    // Warm carries no author (scheduled jobs, no human in front of it) — the
    // node default's prefs, so a resumed session re-arms with the same prefs.
    const session = new OrcdSession({
      cwd: action.cwd,
      model: action.model,
      provider: action.provider,
      providerConfig: providerCfg,
      providers: this.providers,
      sessionId: action.sessionId,
      contextWindow: action.contextWindow,
      summarizeThreshold: action.summarizeThreshold,
      onFork: (oldId, newId) => this.store.alias(oldId, newId),
      prefs: this.prefsFor(undefined),
    });

    this.store.add(session);
    this.attachLifecycleHooks(session);

    const cb: SessionEventCallback = (msg) => this.send(client, msg);
    client.subscriptions.set(session.id, cb);
    session.subscribe(cb);

    this.send(client, { type: 'session_created', sessionId: session.id });

    session.warm().finally(() => {
      console.log(`[orcd] warmed session ${session.id.slice(0, 8)} exited (state=${session.state})`);
    });
  }

  private handleMessage(client: ClientState, action: OrcdAction & { action: 'message' }): void {
    const session = this.store.get(action.sessionId);
    if (!session) {
      console.error(`[orcd:${action.sessionId.slice(0, 8)}] handleMessage: session not found`);
      this.send(client, { type: 'error', sessionId: action.sessionId, error: 'session not found' });
      return;
    }

    // Ensure client is subscribed
    if (!client.subscriptions.has(session.id)) {
      const cb: SessionEventCallback = (msg) => this.send(client, msg);
      client.subscriptions.set(session.id, cb);
      session.subscribe(cb);
    }

    // `/compact` (and other Pi TUI slash commands) are not interpreted on the
    // headless SDK path — without this they reach the model as literal prompt
    // text. Both this command and the UI context wheel drive the background
    // compactor; Pi's own compactor is off for these sessions (see pi-runtime).
    if (isCompactCommand(action.prompt)) {
      console.log(`[orcd:${session.id.slice(0, 8)}] /compact command detected → background compaction`);
      void this.maybeStartBgc(session);
      return;
    }

    if (!action.prompt.trim()) {
      console.warn(`[orcd:${action.sessionId.slice(0, 8)}] handleMessage: empty prompt, dropping`);
      this.send(client, { type: 'error', sessionId: action.sessionId, error: 'empty prompt' });
      return;
    }

    // Pi's compactor used to be the within-run safety net. With it disabled BGC is
    // the only compactor, so a run must not start over the threshold — it would
    // walk into the model's window mid-run and every request from there would be
    // rejected. The session is idle here, so this splice lands immediately.
    const send = (): void => {
      void session.sendMessage(action.prompt, action.effort, action.author).finally(() => {
        console.log(`[orcd] session ${session.id.slice(0, 8)} follow-up exited (state=${session.state})`);
      });
    };
    const dispatch = (): void => {
      if (session.needsCompaction()) {
        console.log(`[orcd:${session.id.slice(0, 8)}:bgc] over threshold on dispatch; compacting first`);
        void this.maybeStartBgc(session).then(send);
        return;
      }
      send();
    };
    const inFlight = this.compacting.get(session.id);
    if (inFlight) {
      this.holdPrompt(session, dispatch);
      console.log(`[orcd:${session.id.slice(0, 8)}:bgc] prompt held until in-flight compaction settles`);
      return;
    }
    dispatch();
  }

  private handleSetEffort(action: OrcdAction & { action: 'set_effort' }): void {
    const session = this.store.get(action.sessionId);
    session?.setEffort(action.effort).catch((err: unknown) => {
      console.error(`[orcd] setEffort error:`, err);
    });
  }

  private handleSetSummarizeThreshold(action: OrcdAction & { action: 'set_summarize_threshold' }): void {
    const session = this.store.get(action.sessionId);
    session?.setSummarizeThreshold(action.summarizeThreshold);
  }

  private handleSetModel(action: OrcdAction & { action: 'set_model' }): void {
    const session = this.store.get(action.sessionId);
    if (!session) {
      console.warn(`[orcd:${action.sessionId.slice(0, 8)}] set_model: session not resident, ignoring`);
      return;
    }
    const cfg = this.providers[action.provider];
    if (!cfg) {
      console.error(`[orcd:${session.id.slice(0, 8)}] set_model: unknown provider ${action.provider}`);
      return;
    }
    session.setModel(action.provider, action.model, cfg).catch((err: unknown) => {
      console.error(
        `[orcd:${session.id.slice(0, 8)}] setModel error:`,
        err instanceof Error ? err.message : String(err),
      );
    });
  }

  private handleSubscribe(client: ClientState, action: OrcdAction & { action: 'subscribe' }): void {
    const session = this.store.get(action.sessionId);
    if (!session) {
      console.log(`[orcd:${action.sessionId.slice(0, 8)}] handleSubscribe: session not found, ignoring`);
      return;
    }

    if (client.subscriptions.has(session.id)) {
      console.log(
        `[orcd:${session.id.slice(0, 8)}] handleSubscribe: client already subscribed, replaying from ${action.afterEventIndex}`,
      );
      if (action.afterEventIndex !== undefined) {
        session.replay(action.afterEventIndex, (msg) => this.send(client, msg));
      }
      return;
    }

    const cb: SessionEventCallback = (msg) => this.send(client, msg);
    client.subscriptions.set(session.id, cb);
    session.subscribe(cb);

    session.replay(action.afterEventIndex, (msg) => this.send(client, msg));
  }

  private handleUnsubscribe(client: ClientState, action: OrcdAction & { action: 'unsubscribe' }): void {
    const cb = client.subscriptions.get(action.sessionId);
    if (cb) {
      this.store.get(action.sessionId)?.unsubscribe(cb);
      client.subscriptions.delete(action.sessionId);
    }
  }

  private handleCancel(action: OrcdAction & { action: 'cancel' }): void {
    const session = this.store.get(action.sessionId);
    session?.cancel().catch((err: unknown) => {
      console.error(`[orcd] cancel error:`, err);
    });
  }

  private handleClose(action: OrcdAction & { action: 'close' }): void {
    const session = this.store.get(action.sessionId);
    if (!session) {
      console.log(`[orcd] close ignored: session ${action.sessionId.slice(0, 8)} not resident`);
      return;
    }
    this.store.remove(action.sessionId);
    this.bgcNoopTokens.delete(action.sessionId);
    session.dispose().catch((err: unknown) => {
      console.error(`[orcd] close error for session ${action.sessionId.slice(0, 8)}:`, err);
    });
  }

  private async handleDeleteSession(
    client: ClientState,
    action: OrcdAction & { action: 'delete_session' },
  ): Promise<void> {
    try {
      const session = this.store.get(action.sessionId);
      if (session) {
        this.store.remove(action.sessionId);
        this.bgcNoopTokens.delete(action.sessionId);
        this.overflowCompactions.delete(action.sessionId);
        this.pendingApply.delete(action.sessionId);
        await session.dispose();
      }
      const { deletePiSessionFiles } = await import('../lib/pi-session-history');
      const deleted = await deletePiSessionFiles(action.sessionId, action.cwd);
      console.log(`[orcd:${action.sessionId.slice(0, 8)}] deleted ${deleted.length} session file(s)`);
      this.send(client, { type: 'ok', requestId: action.requestId });
    } catch (err) {
      console.error(`[orcd:${action.sessionId.slice(0, 8)}] delete_session failed:`, err);
      this.send(client, {
        type: 'error',
        sessionId: action.sessionId,
        requestId: action.requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleCompact(client: ClientState, action: OrcdAction & { action: 'compact' }): void {
    let session = this.store.get(action.sessionId);
    const hydrated = !session;
    if (!session) {
      session = new OrcdSession({
        cwd: action.cwd,
        model: action.model,
        provider: action.provider,
        providerConfig: this.providers[action.provider],
        providers: this.providers,
        sessionId: action.sessionId,
        contextWindow: action.contextWindow,
        summarizeThreshold: action.summarizeThreshold,
        bufferSize: this.opts.ringBufferSize,
        prefs: this.prefsFor(undefined),
      });
      session.state = 'completed';
      this.store.add(session);
      this.attachLifecycleHooks(session);
      console.log(`[orcd:${session.id.slice(0, 8)}:bgc] rehydrated inactive session for manual compact`);
    }
    if (!client.subscriptions.has(session.id)) {
      const cb: SessionEventCallback = (msg) => this.send(client, msg);
      client.subscriptions.set(session.id, cb);
      session.subscribe(cb);
    }
    const run = this.maybeStartBgc(session);
    void run.finally(() => {
      // A prompt gated on this compaction is about to start a turn — never drop a
      // session that still has held prompts, and never one that stopped being idle.
      if (hydrated && session.isIdle() && !(this.heldPrompts.get(session.id) ?? 0)) {
        this.store.remove(session.id);
      }
    });
  }

  // ── Worktree / path actions ────────────────────────────────────────────────

  private async handleWorktreePrepare(
    client: ClientState,
    action: OrcdAction & { action: 'worktree_prepare' },
  ): Promise<void> {
    try {
      const { prepareWorktree } = await import('./worktree-ops');
      const res = await prepareWorktree({
        projectPath: action.projectPath,
        branch: action.branch,
        sourceBranch: action.sourceBranch,
        setupCommands: action.setupCommands,
      });
      this.send(client, { type: 'worktree_ready', requestId: action.requestId, path: res.path, branch: res.branch });
    } catch (err) {
      console.error(`[orcd] worktree_prepare failed (${action.branch}):`, err instanceof Error ? err.message : err);
      this.send(client, {
        type: 'error',
        sessionId: '',
        requestId: action.requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleWorktreeRemove(
    client: ClientState,
    action: OrcdAction & { action: 'worktree_remove' },
  ): Promise<void> {
    try {
      const { existsSync } = await import('fs');
      const { removeWorktree } = await import('./worktree-ops');
      if (existsSync(action.path)) removeWorktree(action.projectPath, action.path);
      this.send(client, { type: 'ok', requestId: action.requestId });
    } catch (err) {
      console.error(`[orcd] worktree_remove failed (${action.path}):`, err instanceof Error ? err.message : err);
      this.send(client, {
        type: 'error',
        sessionId: '',
        requestId: action.requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handlePathValidate(
    client: ClientState,
    action: OrcdAction & { action: 'path_validate' },
  ): Promise<void> {
    const { validatePath } = await import('./worktree-ops');
    const res = await validatePath(action.path);
    this.send(client, { type: 'path_validated', requestId: action.requestId, ...res });
  }

  private async handleGetHistoryPage(
    client: ClientState,
    action: OrcdAction & { action: 'get_history_page' },
  ): Promise<void> {
    try {
      const { getPiSessionHistoryPage } = await import('../lib/pi-session-history');
      const page = await getPiSessionHistoryPage(action.sessionId, action.cwd, action.page);
      this.send(client, { type: 'history_page', requestId: action.requestId, page });
    } catch (err) {
      console.error(`[orcd:${action.sessionId}] history page failed`, err);
      this.send(client, {
        type: 'error',
        sessionId: action.sessionId,
        requestId: action.requestId,
        error: String(err),
      });
    }
  }

  private async handleGetHistory(client: ClientState, action: OrcdAction & { action: 'get_history' }): Promise<void> {
    try {
      const { getPiSessionMessages } = await import('../lib/pi-session-history');
      const messages = await getPiSessionMessages(action.sessionId, action.cwd);
      this.send(client, { type: 'history', requestId: action.requestId, messages });
    } catch (err) {
      console.error(`[orcd] get_history error:`, err);
      this.send(client, { type: 'history', requestId: action.requestId, messages: [] });
    }
  }

  // ── Background compaction ───────────────────────────────────────────────

  /**
   * System prompt that resumes a turn whose last run ended 'errored'. Sent only
   * right after a BGC splice: the compaction is what makes the retry viable for
   * the common case (context overflow), and without it an errored card sits in
   * 'running' forever — the BE never re-prompts on its own.
   */
  private static readonly BGC_CONTINUE_PROMPT =
    '[AUTOMATED MESSAGE FROM THE ORCHESTREL HARNESS - NOT FROM THE USER. This is not a new request.] ' +
    'Your last turn ended with an error before it finished, and the conversation has since been ' +
    'compacted to make room. Continue the task from where you left off; do not redo work that is ' +
    'already done.';

  /**
   * Same resume, for a run that stopped cleanly on the output cap because the window was
   * full. It did not error, so the error wording would send the agent hunting a fault that
   * does not exist.
   */
  private static readonly BGC_CONTINUE_AFTER_WINDOW_PROMPT =
    '[AUTOMATED MESSAGE FROM THE ORCHESTREL HARNESS - NOT FROM THE USER. This is not a new request.] ' +
    'Your last turn ran out of room in the context window and was cut off, and the conversation has ' +
    'since been compacted to make room. Continue the task from where you left off; do not redo work ' +
    'that is already done.';

  /** How many overflow-forced compactions a session may take between clean runs. */
  private static readonly MAX_OVERFLOW_COMPACTIONS = 3;

  /**
   * Claim one overflow-forced compaction slot, or refuse once the cap is spent so a
   * summarizer that cannot shrink the conversation surfaces the error instead of
   * compact-and-continue looping. A clean run replenishes the allowance.
   */
  private takeOverflowCompaction(sid: string): boolean {
    const used = this.overflowCompactions.get(sid) ?? 0;
    if (used >= OrcdServer.MAX_OVERFLOW_COMPACTIONS) {
      console.log(`[orcd:${sid.slice(0, 8)}:bgc] overflow compaction cap reached (${used}); surfacing the error`);
      return false;
    }
    this.overflowCompactions.set(sid, used + 1);
    return true;
  }

  /**
   * Start a background compaction, or join the one already in flight for this
   * session. The returned promise settles when the attempt is done (splice
   * applied, deferred to run-end, or failed), so callers can hold a prompt
   * until a mid-flight compact is safe to dispatch on.
   *
   * Summarizing runs off-band and is parallel-safe; the splice waits for idle and
   * is deferred to the next run-end (onBeforeExit) otherwise — the agent message
   * array is never mutated mid-run.
   */
  private maybeStartBgc(session: OrcdSession): Promise<void> {
    const sid = session.id;
    const inFlight = this.compacting.get(sid);
    if (inFlight) {
      console.log(`[orcd:${sid.slice(0, 8)}:bgc] already in flight; joining`);
      return inFlight;
    }
    if (this.pendingApply.has(sid)) {
      console.log(`[orcd:${sid.slice(0, 8)}:bgc] splice pending apply, ignoring`);
      return Promise.resolve();
    }
    const run = this.compact(session);
    this.compacting.set(sid, run);
    void run.finally(() => this.compacting.delete(sid));
    return run;
  }

  /** The BGC attempt itself. Guarding/in-flight tracking lives in maybeStartBgc. */
  private async compact(session: OrcdSession): Promise<void> {
    const sid = session.id;
    // Cancellation is not wired yet; summarization is short-lived.
    const signal = new AbortController().signal;
    // Only an attempt that announced itself needs a terminal event: the UI holds its
    // "compacting" state from bgc_started until compact_boundary.
    let announced = false;
    try {
      const tokens = session.lastContextTokens;
      // Announce the job only once a compactable range is confirmed, so a failed
      // prepare never emits a "Background compaction started" line.
      let result = await session.prepareBgCompaction(signal, () => {
        announced = true;
        session.emitBgcStarted();
      });
      if (!result) {
        this.bgcNoopTokens.set(sid, tokens);
        console.log(
          `[orcd:${sid.slice(0, 8)}:bgc] nothing to compact (tokens=${tokens}); suppressing retries at this size`,
        );
        return;
      }
      this.bgcNoopTokens.delete(sid);
      // Log the summary size every time: the summarizer is asked to stay under a token
      // budget, so the journal is where a summary that is creeping back up shows itself.
      const size = `chars=${result.summary.length} ~${Math.round(result.summary.length / 4)}t`;
      if (!session.isIdle()) {
        this.pendingApply.set(sid, result);
        console.log(`[orcd:${sid.slice(0, 8)}:bgc] summary ready (${size}); deferring splice to next turn end`);
        return;
      }
      console.log(`[orcd:${sid.slice(0, 8)}:bgc] summary ready (${size}); applying now`);
      if (!this.applyBgcResult(session, result)) {
        // A compaction that landed while we summarized moved the boundary past our
        // cut, so the splice was refused. Re-derive it from the new boundary once; a
        // second refusal means the branch is churning — hold this size and let the
        // next threshold hit (or prompt) try again.
        result = await session.prepareBgCompaction(signal);
        if (!result || !this.applyBgcResult(session, result)) {
          this.bgcNoopTokens.set(sid, session.lastContextTokens);
          this.failBgc(session, announced, 'the compaction boundary moved while the summary was generated');
        }
      }
    } catch (err) {
      console.error(`[orcd:${sid.slice(0, 8)}:bgc] failed:`, err instanceof Error ? err.message : String(err));
      // Hold the failing size too: a summarizer that errors would otherwise be
      // re-hit on every streaming delta until the context changes.
      this.bgcNoopTokens.set(sid, session.lastContextTokens);
      this.failBgc(session, announced, err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Close out an announced BGC attempt that produced no splice. Silently leaving it open is
   * what makes a failed compaction look like a running one in the UI.
   */
  private failBgc(session: OrcdSession, announced: boolean, reason: string): void {
    if (announced) {
      console.log(`[orcd:${session.id.slice(0, 8)}:bgc] failed: ${reason}`);
      session.emitBgcFailed(reason);
    }
  }

  /** Splice a prepared compaction; false when a newer compaction already moved its cut. */
  private applyBgcResult(
    session: OrcdSession,
    result: import('@earendil-works/pi-coding-agent').CompactionResult,
  ): boolean {
    if (!session.applyBgCompaction(result)) {
      console.log(
        `[orcd:${session.id.slice(0, 8)}:bgc] stale cut (a compaction landed after we prepared); re-deriving`,
      );
      return false;
    }
    console.log(`[orcd:${session.id.slice(0, 8)}:bgc] applied (tokensBefore=${result.tokensBefore})`);
    this.maybeContinueErrored(session);
    return true;
  }

  /**
   * If the last run ended 'errored', the splice that just landed is the retry
   * opportunity nobody will take: kick a system-authored continue turn. Deferred
   * by a macrotask so a run-end splice (called from the onBeforeExit hook inside
   * finalizeExit) still delivers the errored run's session_exit before the new
   * run's epoch takes over.
   */
  private maybeContinueErrored(session: OrcdSession): void {
    const reason =
      session.state === 'errored' ? 'errored' : session.endedOnWindowExhaustion() ? 'window-exhausted' : null;
    // oxlint-disable-next-line orchestrel/log-before-early-return -- quiet by design: splices after clean runs are the norm
    if (!reason || !session.isIdle()) return;
    const sid = session.id.slice(0, 8);
    console.log(`[orcd:${sid}:bgc] last run ended ${reason}; scheduling continue turn after compaction`);
    setTimeout(() => {
      // A human/BE prompt may have landed in the gap; the running check and the
      // run()-level overlap guard both make that race a no-op here.
      // oxlint-disable-next-line orchestrel/log-before-early-return -- the scheduling log above covers the entered path
      if (!sessionStillNeedsContinue(session, reason) || !session.isIdle()) return;
      // Tell the backend before the run starts: the ended run's session_exit
      // untracked the session, so its early stream events would otherwise be
      // dropped and the card would sit in review while the agent works.
      session.emitAutoContinue();
      session
        .sendMessage(
          reason === 'window-exhausted' ? OrcdServer.BGC_CONTINUE_AFTER_WINDOW_PROMPT : OrcdServer.BGC_CONTINUE_PROMPT,
          undefined,
          SYSTEM_AUTHOR,
        )
        .catch((err: unknown) =>
          console.error(
            `[orcd:${sid}] continue turn after ${reason} compaction failed:`,
            err instanceof Error ? err.message : String(err),
          ),
        );
    }, 0);
  }

  // ── Session lifecycle hooks (called from handleCreate) ──────────────────

  private attachLifecycleHooks(session: OrcdSession): void {
    const sid = session.id;

    session.onTurnEnd(() => {
      const pending = this.pendingApply.get(sid);
      if (pending) {
        this.pendingApply.delete(sid);
        this.applyBgcResult(session, pending);
      }
    });

    // onBeforeExit hooks are persistent (fire on every run-end), so register the
    // deferred-splice apply once per session and make it one-shot via pendingApply.
    session.onBeforeExit(async () => {
      // A new run starts from a fresh turn, so let the next threshold hit try again.
      this.bgcNoopTokens.delete(sid);
      // Only an errored run needs the overflow allowance; a clean one proves the
      // conversation fits again, so the next overflow starts from a full cap.
      if (session.state !== 'errored') this.overflowCompactions.delete(sid);
      const pending = this.pendingApply.get(sid);
      this.pendingApply.delete(sid);
      // No pending splice, or the pending one was refused because a compaction landed
      // after we prepared it — either way re-derive one from the boundary this run
      // just left. BGC is the only compactor now, so no run may end above the
      // threshold without a splice: otherwise the next turn starts past the window.
      if (!pending || !this.applyBgcResult(session, pending)) {
        if (session.needsCompaction()) {
          console.log(`[orcd:${sid.slice(0, 8)}:bgc] over threshold at run end; compacting`);
          await this.maybeStartBgc(session);
        } else if (session.needsOverflowCompaction() && this.takeOverflowCompaction(sid)) {
          // The failed request never reported usage, so the threshold above cannot see
          // this overflow: compact on the error itself, then continue the task.
          console.log(`[orcd:${sid.slice(0, 8)}:bgc] request overflowed the context window at run end; compacting`);
          await this.maybeStartBgc(session);
        }
        // An overflow error is held back from the UI while recovery has a chance. If no
        // splice landed (nothing to compact, summarizer failure, retry cap) the card has
        // to see why the turn died; a no-op for every other run end.
        if (!this.pendingApply.has(sid) && session.lastContextTokens !== 0) {
          session.emitSuppressedOverflowError();
        }
      }
    });

    const hook: SessionEventCallback = (msg) => {
      if (msg.type === 'context_usage') {
        if (
          session.summarizeThreshold > 0 &&
          msg.contextWindow > 0 &&
          !this.compacting.has(sid) &&
          !this.pendingApply.has(sid) &&
          this.bgcNoopTokens.get(sid) !== msg.contextTokens &&
          msg.contextTokens / msg.contextWindow >= session.summarizeThreshold
        ) {
          const pct = ((msg.contextTokens / msg.contextWindow) * 100).toFixed(0);
          console.log(`[orcd:${sid.slice(0, 8)}:bgc] threshold hit (${pct}%), starting`);
          void this.maybeStartBgc(session);
        }
      }
    };

    session.subscribe(hook);
  }
}
