import { makeAutoObservable, observable, runInAction } from 'mobx';
import type { AgentStatus, ContextUpdate, FileRef } from '../../src/shared/ws-protocol';
import { parseAppCommands } from '../../src/shared/slash-commands';
import type { WsClient } from '../lib/ws-client';
import type { SdkMessage, HistoryMessage } from '../lib/sdk-types';
import { TranscriptReplica } from '../../src/shared/transcript-reducer';
import type {
  TranscriptCursor,
  TranscriptEnvelope,
  TranscriptEvent,
  TranscriptState,
} from '../../src/shared/transcript-sync';
import type { TranscriptSnapshotMessage } from '../../src/shared/orcd-protocol';
import { appendTranscriptLive, historyBeforeLive, renderTranscriptHistory } from '../lib/transcript-display';
import { MessageAccumulator } from '../lib/message-accumulator';
import { readTranscriptPage, writeTranscriptPage, type TranscriptCacheScope } from '../lib/transcript-cache';
import type { TranscriptHistoryPage, TranscriptSessionStart } from '../../src/shared/transcript-history';
import { TRANSCRIPT_PAGE_SIZE } from '../../src/shared/transcript-history';

// How many times a stop request is retried before the client gives up and
// re-reads the real status. A card with no active turn answers 409, so an
// uncapped poll would repeat until the page reloads.
const STOP_ATTEMPTS = 5;

// The live transcript repaint is coalesced to this interval, and the delay follows
// the measured cost of the last paint. A paint rebuilds and re-renders the whole
// transcript: with a streaming card that measured at ~240 ms, which at a fixed
// 250 ms was 97% of a core — the reported reason iOS killed the WebView content
// process for exceeding its 50%-of-a-core limit. Delaying by four times the cost
// keeps painting near a quarter of a core: a fast device stays at LIVE_PAINT_MS,
// a slow one backs off instead of burning the CPU.
const LIVE_PAINT_MS = 250;
const LIVE_PAINT_MAX_MS = 2000;
// A card streams only while it is running or waiting in review.
const STREAMING_COLUMNS = new Set(['running', 'review']);
// How long a tracked request may stay pending before the guard releases it anyway.
// Generous enough for a slow history read of a large transcript, short enough that a
// card never stays unusable for a session.
const REQUEST_GUARD_MS = 90_000;
// How often the live replica is written to the transcript cache. The confirmed
// history page only holds what the session file had at load time, so without this
// a return to a running card rewinds to that page and refetches the streamed tail.
const LIVE_CACHE_MS = 5000;

export interface SessionState {
  active: boolean;
  status: 'starting' | 'running' | 'completed' | 'errored' | 'stopped';
  sessionId: string | null;
  promptsSent: number;
  turnsCompleted: number;
  accumulator: MessageAccumulator;
  historyLoaded: boolean;
  contextTokens: number | null;
  contextWindow: number | null;
  bgcInProgress: boolean;
  compactInProgress: boolean;
  /** Where the session began — no window of records holds the transcript's first row. */
  sessionStart?: TranscriptSessionStart;
}

function defaultSession(): SessionState {
  return {
    active: false,
    status: 'stopped',
    sessionId: null,
    promptsSent: 0,
    turnsCompleted: 0,
    accumulator: new MessageAccumulator(),
    historyLoaded: false,
    contextTokens: null,
    contextWindow: null,
    bgcInProgress: false,
    compactInProgress: false,
  };
}

export class SessionStore {
  sessions = observable.map<number, SessionState>();
  subscribedCards = new Set<number>();
  stoppingCards = observable.set<number>();
  private stopIntervals = new Map<number, NodeJS.Timeout>();
  private loadingCards = new Set<number>();
  private _ws: WsClient | null = null;
  private cacheScopes = new Map<number, TranscriptCacheScope>();
  private historyPages = new Map<number, TranscriptHistoryPage>();
  private historyMessages = new Map<number, HistoryMessage[]>();
  // Rows the history window occupies at the top of the transcript. A live repaint
  // trims back to this boundary and appends the newest window, so paged history
  // survives a paint and the paint stays O(live window) instead of O(everything).
  private historyRows = new Map<number, number>();
  private messageVersions = new Map<number, number>();
  // Live user messages the SERVER has broadcast per card (the prompt echo the
  // backend emits once it has accepted a prompt — after the session message or
  // create call). Observers use it to know the send's result has arrived.
  userEchoSeq = observable.map<number, number>();
  // In-flight server round trips per card: the status request, the transcript
  // snapshot / history pages, and the paging fetches. While any of them is
  // outstanding the card's data is in flight, and the view shows the pending
  // affordance instead of the plain send button.
  private dataRequests = observable.map<number, number>();
  private replicas = new Map<number, TranscriptReplica>();
  private liveLoading = new Map<number, TranscriptEnvelope<TranscriptEvent>[]>();
  private liveFrames = new Set<number>();
  private viewers = new Map<number, number>();
  // Transcript events that arrived since the last paint tick. A busy session sends
  // hundreds a second, so they are applied in the tick rather than one at a time.
  private liveBuffers = new Map<number, TranscriptEnvelope<TranscriptEvent>[]>();
  private paintCostMs = 0;
  private lastLiveWrite = new Map<number, number>();
  // Cache effectiveness, read by the memory sampler and reported in the pwa log so
  // the hit rate is visible from a device that cannot be profiled.
  cacheStats = {
    pageRead: 0,
    pageHit: 0,
    pageMiss: 0,
    liveRead: 0,
    liveFound: 0,
    liveWrite: 0,
    liveHit: 0,
    paints: 0,
    evictions: 0,
    cardLoads: 0,
    stuckReleases: 0,
  };

  // A snapshot of what the client is holding, so a running app can be diagnosed
  // without a rebuild. The cost of a live transcript is not in the JS heap and not
  // in the DOM, so the sampler reports both this and the numbers it can measure.
  diagStats(): Record<string, number> {
    return {
      cards: this.cacheScopes.size,
      replicas: this.replicas.size,
      historyPages: this.historyPages.size,
      historyMessages: this.historyMessages.size,
      viewers: this.viewers.size,
      liveBuffers: this.liveBuffers.size,
      paints: this.cacheStats.paints,
      evictions: this.cacheStats.evictions,
      cardLoads: this.cacheStats.cardLoads,
      paintCostMs: Math.round(this.paintCostMs * 10) / 10,
      stuckReleases: this.cacheStats.stuckReleases,
    };
  }

  private nextPaintDelay(): number {
    return Math.min(Math.max(LIVE_PAINT_MS, this.paintCostMs * 4), LIVE_PAINT_MAX_MS);
  }

  private paintLive(cardId: number): void {
    if (this.liveFrames.has(cardId)) return;
    this.liveFrames.add(cardId);
    setTimeout(() => {
      this.liveFrames.delete(cardId);
      this.applyLiveBuffer(cardId);
      // Only a mounted view needs the transcript. Off-screen cards keep their live
      // replica but stop repainting, so a reconnect or a long run cannot spend the
      // main thread on sessions nobody is looking at. Their cache is still kept
      // current by the message handler, which is the one writer.
      if (!this.hasViewer(cardId)) return;
      const started = performance.now();
      runInAction(() => {
        const replica = this.replicas.get(cardId);
        const session = this.sessions.get(cardId);
        if (!replica || !session) return;
        replica.trimVisible();
        session.accumulator.trimTo(this.historyRows.get(cardId) ?? 0);
        appendTranscriptLive(session.accumulator, replica.displayState());
        session.historyLoaded = true;
      });
      this.paintCostMs = this.paintCostMs
        ? this.paintCostMs * 0.5 + (performance.now() - started) * 0.5
        : performance.now() - started;
      this.cacheStats.paints += 1;
    }, this.nextPaintDelay());
  }

  // The transcript cache is written in one place: the handler that receives messages.
  // It used to be written from the paint tick, below the viewer check, so a card no view
  // was painting streamed and buffered and never cached - reopening it paid full price,
  // and a kill lost everything that had arrived since. A hidden card now applies its own
  // buffer here and writes, so its cached transcript stays current though nothing renders
  // it. Applying is not extra work: the paint tick applies the same buffer and finds it
  // empty, and only the render is left to the tick, which is the expensive part.
  private maybeCacheLive(cardId: number): void {
    if (!this.cacheScopes.has(cardId)) return;
    const now = Date.now();
    if (now - (this.lastLiveWrite.get(cardId) ?? 0) < LIVE_CACHE_MS) return;
    this.lastLiveWrite.set(cardId, now);
    this.applyLiveBuffer(cardId);
    this.writeLiveCache(cardId);
  }

  // Keep the cached live replica close to now. It is stored under the reserved
  // 'live' anchor as one record, keyed by a revision that is just the cursor, so a
  // reader can tell whether the replica it finds still continues from a cursor.
  private writeLiveCache(cardId: number): void {
    const scope = this.cacheScopes.get(cardId);
    const replica = this.replicas.get(cardId);
    const session = this.sessions.get(cardId);
    if (!scope || !replica || !session?.active) return;
    const { cursor, state } = replica.snapshot();
    if (!cursor) return;
    const revision = `${cursor.streamId}:${cursor.sequence}`;
    this.cacheStats.liveWrite++;
    void (async () => {
      const existing = await readTranscriptPage(scope, 'live');
      await writeTranscriptPage(
        scope,
        { anchor: 'live', revision, records: [{ cursor, state }] },
        existing?.revision ?? null,
      );
    })().catch(() => {});
  }

  // Apply the events buffered since the last tick. A gap in them means the replica
  // cannot be continued, which needs a fresh snapshot.
  private applyLiveBuffer(cardId: number): void {
    const buffer = this.liveBuffers.get(cardId);
    if (!buffer?.length) return;
    const events = buffer.splice(0, buffer.length);
    const replica = this.replicas.get(cardId);
    if (!replica || !this.applyEnvelopes(replica, events)) void this.loadLive(cardId);
  }

  private async loadLive(cardId: number, cursor?: TranscriptCursor): Promise<void> {
    if (this.liveLoading.has(cardId)) return;
    await this.trackDataRequest(cardId, () => this.doLoadLive(cardId, cursor));
  }

  private async doLoadLive(cardId: number, cursor?: TranscriptCursor): Promise<void> {
    const pending: TranscriptEnvelope<TranscriptEvent>[] = [];
    this.liveLoading.set(cardId, pending);
    const scope = this.cacheScopes.get(cardId);
    try {
      // With a cursor orcd answers with the events after it — sent down the normal
      // event path and buffered in `pending` — and no snapshot. Without one, or when
      // the cursor is too old to replay, it answers with the whole transcript state.
      const reply = (await this.ws().emit('session:transcript', {
        cardId,
        ...(cursor ? { cursor } : {}),
      })) as { snapshot?: TranscriptSnapshotMessage['snapshot']; replayed?: boolean } | undefined;
      if (this.cacheScopes.get(cardId) !== scope) return;
      if (reply?.replayed) {
        // The events continue the replica this cursor came from, so keep it.
        const replica = this.replicas.get(cardId);
        if (replica && this.applyEnvelopes(replica, pending)) {
          this.paintLive(cardId);
          this.maybeCacheLive(cardId);
        } else this.replicas.delete(cardId);
        return;
      }
      const snapshot = reply?.snapshot;
      if (!snapshot) return;
      const replica = new TranscriptReplica();
      replica.applySnapshot(snapshot.cursor, snapshot.state);
      if (!this.applyEnvelopes(replica, pending)) return;
      this.replicas.set(cardId, replica);
      if (snapshot.state.start) {
        const start = snapshot.state.start;
        runInAction(() => {
          this.getOrCreate(cardId).sessionStart = start;
        });
      }
      this.paintLive(cardId);
      // Events that arrived while this snapshot was in flight are in the replica now,
      // and with them the first state worth caching.
      this.maybeCacheLive(cardId);
    } catch (err) {
      console.warn('[transcript] live snapshot failed', err);
    } finally {
      this.liveLoading.delete(cardId);
    }
  }

  // Apply buffered envelopes in order. False when they do not continue the replica,
  // which means the events missed while disconnected are not all here.
  private applyEnvelopes(replica: TranscriptReplica, envelopes: TranscriptEnvelope<TranscriptEvent>[]): boolean {
    for (const envelope of envelopes) {
      if (replica.accept(envelope).type === 'snapshot_required') return false;
    }
    return true;
  }

  private pendingLoads = new Map<number, string | null | undefined>();
  // The session id of the load running per card, so a repeat request is recognised
  // as the load already in flight instead of being queued as a second fetch.
  private runningLoads = new Map<number, string | null>();

  setCacheScope(cardId: number, scope: TranscriptCacheScope): void {
    const previous = this.cacheScopes.get(cardId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(scope)) {
      this.replicas.delete(cardId);
      this.sessions.delete(cardId);
      this.historyPages.delete(cardId);
      this.historyMessages.delete(cardId);
      this.historyRows.delete(cardId);
      this.messageVersions.set(cardId, (this.messageVersions.get(cardId) ?? 0) + 1);
    }
    if (!previous || JSON.stringify(previous) !== JSON.stringify(scope)) {
      this.cacheScopes.set(cardId, scope);
      const session = this.sessions.get(cardId);
      if (session && !session.active) session.historyLoaded = false;
    }
  }

  clearCacheIdentity(): void {
    this.replicas.clear();
    this.cacheScopes.clear();
    this.historyPages.clear();
    this.historyMessages.clear();
    this.historyRows.clear();
    this.sessions.clear();
    this.subscribedCards.clear();
    for (const [id, version] of this.messageVersions) this.messageVersions.set(id, version + 1);
  }

  hasNewerHistory(cardId: number): boolean {
    return this.historyPages.get(cardId)?.hasNewer ?? false;
  }

  async loadNewerHistory(cardId: number): Promise<void> {
    await this.loadHistoryRange(cardId, 'newer');
  }

  hasOlderHistory(cardId: number): boolean {
    return this.historyPages.get(cardId)?.hasOlder ?? false;
  }

  async loadOlderHistory(cardId: number): Promise<void> {
    await this.loadHistoryRange(cardId, 'older');
  }

  private async loadHistoryRange(cardId: number, direction: 'older' | 'newer'): Promise<void> {
    const page = this.historyPages.get(cardId);
    const session = this.sessions.get(cardId);
    // A running card pages backwards too: its older rows come from the session file
    // and the live replica paints on top of them.
    if (!page?.before || !session || this.loadingCards.has(cardId)) {
      console.debug('[transcript] older page unavailable', cardId);
      return;
    }
    await this.trackDataRequest(cardId, () => this.doLoadHistoryRange(cardId, direction));
  }

  private async doLoadHistoryRange(cardId: number, direction: 'older' | 'newer'): Promise<void> {
    const page = this.historyPages.get(cardId) as TranscriptHistoryPage;
    this.loadingCards.add(cardId);
    const version = this.messageVersions.get(cardId) ?? 0;
    try {
      const scope = this.cacheScopes.get(cardId);
      const anchor = `${page.revision}:${direction}:${direction === 'older' ? page.before : page.after}`;
      const cached = scope ? await readTranscriptPage(scope, anchor) : undefined;
      const saved = cached?.records[0] as TranscriptHistoryPage | undefined;
      const result =
        saved?.revision === page.revision
          ? saved
          : ((await this.ws().emit('session:history-page', {
              cardId,
              page:
                direction === 'older'
                  ? { before: page.before, revision: page.revision }
                  : { after: page.after ?? undefined, prefix: page.prefix, revision: page.revision, anchorOnly: true },
            })) as TranscriptHistoryPage | undefined);
      if (!result || result.reset || this.historyStale(cardId, scope, version)) {
        console.debug('[transcript] discarded stale older page', cardId);
        return;
      }
      const pageMessages = result.records.map((record) => record.message);
      if (direction === 'older') {
        // Prepending older pages lets scroll-up accumulate history instead of
        // replacing the view. Keep the newest anchor so the window still ends
        // at the record the reader already had.
        const merged = [...pageMessages, ...(this.historyMessages.get(cardId) ?? [])];
        runInAction(() =>
          this.historyPages.set(cardId, {
            ...result,
            after: page.after,
            prefix: page.prefix,
            hasNewer: page.hasNewer,
          }),
        );
        this.ingestHistory(cardId, merged, result.sessionStart ?? page.sessionStart);
      } else {
        // Appending newer pages keeps the already-loaded older rows.
        const merged = [...(this.historyMessages.get(cardId) ?? []), ...pageMessages];
        runInAction(() =>
          this.historyPages.set(cardId, {
            ...result,
            before: page.before,
            hasOlder: page.hasOlder,
          }),
        );
        this.ingestHistory(cardId, merged, result.sessionStart ?? page.sessionStart);
      }
      if (scope && !cached)
        await writeTranscriptPage(scope, { anchor, revision: result.revision, records: [result] }, null);
    } finally {
      this.loadingCards.delete(cardId);
    }
  }

  // A running session streams while a history load is in flight, so a changed
  // version only invalidates the page once the session has stopped: until then the
  // live replica repaints over the history and the page is still the right window.
  private historyStale(cardId: number, scope: TranscriptCacheScope | undefined, version: number): boolean {
    return (
      this.cacheScopes.get(cardId) !== scope ||
      (!this.sessions.get(cardId)?.active && version !== (this.messageVersions.get(cardId) ?? 0))
    );
  }

  constructor() {
    makeAutoObservable<
      this,
      | 'stopIntervals'
      | 'loadingCards'
      | '_ws'
      | 'viewers'
      | 'runningLoads'
      | 'liveLoading'
      | 'liveBuffers'
      | 'paintCostMs'
      | 'cacheStats'
      | 'lastLiveWrite'
      | 'historyRows'
    >(this, {
      stopIntervals: false,
      loadingCards: false,
      _ws: false,
      viewers: false,
      runningLoads: false,
      // Make this observable and MobX stores a converted copy, so the array a load
      // buffers live events into is not the array it later drains: every event that
      // arrived while a snapshot was in flight was dropped, which left the replica
      // behind and made the next event ask for another whole snapshot.
      liveLoading: false,
      // Not observable for the same reason, and the paint cost only steers a timer.
      liveBuffers: false,
      paintCostMs: false,
      cacheStats: false,
      lastLiveWrite: false,
      historyRows: false,
    });
  }

  setWs(ws: WsClient) {
    this._ws = ws;
  }
  private ws(): WsClient {
    if (!this._ws) throw new Error('WsClient not set');
    return this._ws;
  }

  private getOrCreate(cardId: number): SessionState {
    if (!this.sessions.has(cardId)) {
      this.sessions.set(cardId, defaultSession());
    }
    return this.sessions.get(cardId)!;
  }

  getSession(cardId: number): SessionState | undefined {
    return this.sessions.get(cardId);
  }

  // Release an inactive card's conversation when its view unmounts. Reopening the
  // card reloads authoritative history from the server. Active off-screen sessions
  // remain subscribed so their streamed messages are not lost.
  evictSession(cardId: number): void {
    const s = this.sessions.get(cardId);
    if (!s || s.active) return;
    this.cacheStats.evictions += 1;
    this.sessions.delete(cardId);
    this.historyPages.delete(cardId);
    this.historyMessages.delete(cardId);
    this.historyRows.delete(cardId);
    this.replicas.delete(cardId);
    this.subscribedCards.delete(cardId);
  }

  /**
   * React to a card's column. Only running and review need a live stream: anything else
   * is history that a view fetches when it opens. Leaving those columns lets the card go,
   * including on a mid-turn move, because a move is the user saying they are done looking
   * at it. A socket never leaves a room on its own, so without this a client keeps every
   * card it has ever opened subscribed for the life of the socket.
   */
  handleCardColumn(cardId: number, column: string, previousColumn?: string): void {
    if (STREAMING_COLUMNS.has(column)) return;
    // Only a card that was streaming has anything to release, plus any card still in the
    // subscribed set - the board hydrates cards long after their last event.
    if (previousColumn !== undefined && !STREAMING_COLUMNS.has(previousColumn)) return;
    if (!this.subscribedCards.has(cardId) && !this.sessions.has(cardId)) return;
    this.unsubscribe(cardId);
  }

  /** Drop a card's stream and everything held for it. */
  unsubscribe(cardId: number): void {
    const wasSubscribed = this.subscribedCards.delete(cardId);
    this.sessions.delete(cardId);
    this.historyPages.delete(cardId);
    this.historyMessages.delete(cardId);
    this.historyRows.delete(cardId);
    this.replicas.delete(cardId);
    this.liveBuffers.delete(cardId);
    this.pendingLoads.delete(cardId);
    if (!wasSubscribed) return;
    this.ws()
      .emit('session:unsubscribe', { cardId })
      .catch((err: unknown) => console.warn('[ws] unsubscribe failed for card', cardId, err));
  }

  // Register this view so the store paints the transcript only while a view is
  // mounted. Off-screen cards stay subscribed but stop repainting.
  addViewer(cardId: number): void {
    const count = (this.viewers.get(cardId) ?? 0) + 1;
    this.viewers.set(cardId, count);
    if (count === 1 && this.replicas.has(cardId)) this.paintLive(cardId);
  }

  removeViewer(cardId: number): void {
    const count = (this.viewers.get(cardId) ?? 0) - 1;
    if (count > 0) this.viewers.set(cardId, count);
    else this.viewers.delete(cardId);
  }

  private hasViewer(cardId: number): boolean {
    return (this.viewers.get(cardId) ?? 0) > 0;
  }

  // ── Incoming server messages ────────────────────────────────────────────────

  getUserEchoSeq(cardId: number): number {
    return this.userEchoSeq.get(cardId) ?? 0;
  }

  isDataPending(cardId: number): boolean {
    return (this.dataRequests.get(cardId) ?? 0) > 0;
  }

  private trackDataRequest<T>(cardId: number, fn: () => Promise<T>): Promise<T> {
    runInAction(() => {
      this.dataRequests.set(cardId, (this.dataRequests.get(cardId) ?? 0) + 1);
    });
    const release = () => {
      runInAction(() => {
        const remaining = (this.dataRequests.get(cardId) ?? 1) - 1;
        if (remaining > 0) this.dataRequests.set(cardId, remaining);
        else this.dataRequests.delete(cardId);
      });
    };
    // Backstop for a request that never settles. Every emit carries its own ack
    // timeout, but this count gates the send button and the history load, so a wedge
    // here costs the whole card until the app is reloaded. The guard errs toward
    // releasing, and reports itself on the sampler line so a stuck request is visible
    // from a running app.
    const guard = setTimeout(() => {
      this.cacheStats.stuckReleases += 1;
      release();
    }, REQUEST_GUARD_MS);
    return fn().finally(() => {
      clearTimeout(guard);
      release();
    });
  }

  ingestSdkMessage(cardId: number, msg: unknown): void {
    this.messageVersions.set(cardId, (this.messageVersions.get(cardId) ?? 0) + 1);
    if (typeof msg === 'object' && msg !== null && 'type' in msg && (msg as SdkMessage).type === 'user') {
      this.userEchoSeq.set(cardId, (this.userEchoSeq.get(cardId) ?? 0) + 1);
    }
    runInAction(() => {
      const s = this.getOrCreate(cardId);
      const sdkMsg = msg as SdkMessage;
      if (
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'transcript_event' &&
        'envelope' in msg
      ) {
        const envelope = msg.envelope as TranscriptEnvelope<TranscriptEvent>;
        const pending = this.liveLoading.get(cardId);
        if (pending) {
          if (pending.length < 2048) pending.push(envelope);
          else pending.splice(0, pending.length, envelope);
          return;
        }
        const replica = this.replicas.get(cardId);
        if (!replica) {
          void this.loadLive(cardId);
          return;
        }
        // Buffer the event and let the paint tick apply it. Applying and repainting
        // per event kept the renderer at 66% of a core, over the iOS CPU limit that
        // kills the content process, for a transcript that only needs to look
        // current a few times a second.
        let buffer = this.liveBuffers.get(cardId);
        if (!buffer) this.liveBuffers.set(cardId, (buffer = []));
        if (buffer.length >= 2048) buffer.splice(0, buffer.length - 1);
        buffer.push(envelope);
        this.paintLive(cardId);
        this.maybeCacheLive(cardId);
        return;
      }
      if (this.replicas.has(cardId) && ['stream_event', 'assistant', 'user', 'result'].includes(sdkMsg.type)) return;

      // If content arrives for a session we think is inactive, flip it back
      if (!s.active && (sdkMsg.type === 'stream_event' || sdkMsg.type === 'assistant')) {
        s.active = true;
        s.status = 'running';
      }

      if (sdkMsg.type === 'system') {
        if (sdkMsg.subtype === 'bgc_started') {
          s.bgcInProgress = true;
        }
        // A failed BGC never splices, and an applied one ends the run's compaction: both
        // must clear the state bgc_started set, or the card shows a compaction that never
        // finishes.
        if (sdkMsg.subtype === 'bgc_failed' || sdkMsg.subtype === 'compact_boundary') {
          s.bgcInProgress = false;
        }
        // A manual `/compact` runs no normal turn, so it emits no result/session_exit
        // to clear the optimistic "running" state. compact_done is its terminal signal.
        if (sdkMsg.subtype === 'compact_started') {
          s.compactInProgress = true;
        }
        if (sdkMsg.subtype === 'compact_done') {
          s.compactInProgress = false;
          s.active = false;
          if (s.status === 'running' || s.status === 'starting') s.status = 'completed';
        }
      }

      if (sdkMsg.type === 'error') {
        s.active = false;
        s.status = 'errored';
        s.bgcInProgress = false;
        s.compactInProgress = false;
      }

      if (sdkMsg.type === 'result') {
        s.bgcInProgress = false;
      }

      s.accumulator.handleMessage(sdkMsg);
    });
  }

  // sessionStart rides along with a history page: record 0 is outside the window, so
  // the transcript would otherwise open mid-session with no start divider.
  ingestHistory(cardId: number, messages: unknown[], sessionStart?: TranscriptSessionStart): void {
    const history = messages as HistoryMessage[];
    this.historyMessages.set(cardId, history);
    runInAction(() => {
      const s = this.getOrCreate(cardId);
      this.renderHistory(cardId, s, history);
      if (sessionStart) s.sessionStart = sessionStart;
      s.historyLoaded = true;
    });
  }

  // The transcript is the history window with the live window below it. Paging older
  // history and the live replica own different regions, and either can arrive first,
  // so both are composed here rather than each path clearing the other.
  private renderHistory(cardId: number, s: SessionState, history: HistoryMessage[]): void {
    const live = this.replicas.get(cardId)?.displayState();
    this.historyRows.set(cardId, renderTranscriptHistory(s.accumulator, historyBeforeLive(history, live)));
    if (live) appendTranscriptLive(s.accumulator, live);
  }

  clearConversation(cardId: number): void {
    const s = this.sessions.get(cardId);
    if (!s) return;
    s.accumulator.clear();
    this.historyMessages.delete(cardId);
    this.historyRows.delete(cardId);
    s.historyLoaded = false;
    s.contextTokens = null;
    s.contextWindow = null;
  }

  handleContextUpdated(data: ContextUpdate) {
    runInAction(() => {
      const s = this.getOrCreate(data.cardId);
      s.contextTokens = data.contextTokens;
      s.contextWindow = data.contextWindow;
    });
  }

  handleAgentStatus(data: AgentStatus) {
    let justEnded = false;
    runInAction(() => {
      const s = this.getOrCreate(data.cardId);
      const wasActive = s.active;
      s.active = data.active;
      s.status = data.status;
      s.sessionId = data.sessionId;
      s.promptsSent = data.promptsSent;
      s.turnsCompleted = data.turnsCompleted;

      if (data.status === 'completed' || data.status === 'stopped' || data.status === 'errored') {
        s.bgcInProgress = false;
        s.compactInProgress = false;
        s.accumulator.clearSubagents();
        const stopInterval = this.stopIntervals.get(data.cardId);
        if (stopInterval !== undefined) {
          clearInterval(stopInterval);
          this.stopIntervals.delete(data.cardId);
        }
        this.stoppingCards.delete(data.cardId);
        // Pi appends the final assistant message to the session .jsonl only as the
        // run resolves — the same moment orcd emits session_exit. A session:load
        // during the finishing window therefore reads a transcript missing that
        // last message (the agent's closing summary). Now that the session has
        // ended the file is flushed, so reload once on the active→terminal edge to
        // backfill it. Gated to open cards; idempotent for already-complete ones.
        if (wasActive && this.subscribedCards.has(data.cardId)) justEnded = true;
      }
    });
    if (justEnded) {
      this.loadHistory(data.cardId, data.sessionId, { force: true }).catch(() => {});
    }
  }

  handleSessionExit(cardId: number): void {
    runInAction(() => {
      const s = this.getOrCreate(cardId);
      s.active = false;
      s.bgcInProgress = false;
      s.compactInProgress = false;
      if (s.status === 'running' || s.status === 'starting') {
        s.status = 'completed';
      }
      s.accumulator.clearSubagents();
      const stopInterval = this.stopIntervals.get(cardId);
      if (stopInterval !== undefined) {
        clearInterval(stopInterval);
        this.stopIntervals.delete(cardId);
      }
      this.stoppingCards.delete(cardId);
    });
  }

  // ── Mutations ───────────────────────────────────────────────────────────────

  async sendMessage(cardId: number, message: string, files?: FileRef[]): Promise<void> {
    const s = this.getOrCreate(cardId);

    // App slash commands (/done, /archive, /ready, /sleep, /delete) are
    // addressed to Orchestrel, not the model — the backend strips them and
    // applies the card action after sending. Echo only what the model will
    // receive so the bubble matches the transcript history. A command-only
    // message prompts nothing, so skip the echo and the optimistic running
    // flip; the card move arrives via the card:updated event. /delete is
    // terminal and /sleep parks the card, so neither prompts: surrounding text
    // is discarded with the command and nothing is echoed.
    const { text, action } = parseAppCommands(message);
    const hasPrompt = action !== 'delete' && action !== 'sleep' && (text.trim().length > 0 || (files?.length ?? 0) > 0);

    if (hasPrompt) {
      this.messageVersions.set(cardId, (this.messageVersions.get(cardId) ?? 0) + 1);
      s.accumulator.addUserMessage(text, true);

      // Optimistically set status to running
      runInAction(() => {
        s.active = true;
        s.status = 'running';
        s.promptsSent = (s.promptsSent ?? 0) + 1;
      });
    }

    try {
      await this.ws().emit('agent:send', { cardId, message, files });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[session] agent:send error for card ${cardId}: ${msg}, verifying status…`);
      this.requestStatus(cardId).catch(() => {});
    }
  }

  async compactSession(cardId: number): Promise<void> {
    const s = this.getOrCreate(cardId);
    if (s.bgcInProgress) {
      s.accumulator.addCompactMarker('Background compaction already in progress');
      return;
    }
    await this.ws().emit('agent:compact', { cardId });
  }

  stopSession(cardId: number): void {
    if (this.stoppingCards.has(cardId)) return;
    const s = this.sessions.get(cardId);
    if (s && (s.status === 'stopped' || s.status === 'completed' || s.status === 'errored')) return;

    runInAction(() => this.stoppingCards.add(cardId));

    // A stop that the server refuses must not poll forever. Cap the retries, then
    // clear the stopping state and ask for the real status instead.
    let attempts = 0;
    const sendStop = () => {
      attempts += 1;
      this.ws().socket.emit('agent:stop', { cardId }, () => {});
      if (attempts < STOP_ATTEMPTS) return;
      const interval = this.stopIntervals.get(cardId);
      if (interval !== undefined) clearInterval(interval);
      this.stopIntervals.delete(cardId);
      runInAction(() => this.stoppingCards.delete(cardId));
      this.requestStatus(cardId).catch(() => {});
    };
    this.stopIntervals.set(cardId, setInterval(sendStop, 1000));
    sendStop();
  }

  async requestStatus(cardId: number): Promise<void> {
    // requestStatus fires on every SessionView mount, including when history is
    // served from cache and loadHistory short-circuits. Mark the card subscribed
    // here so the "viewed card ⇒ subscribed" invariant holds regardless of the
    // cache path — otherwise resubscribeAll() skips it after a reconnect and the
    // socket silently stops receiving this card's live events.
    this.subscribedCards.add(cardId);
    await this.trackDataRequest(cardId, () => this.ws().emit('agent:status', { cardId }));
  }

  async loadHistory(cardId: number, sessionId?: string | null, opts?: { force?: boolean }): Promise<void> {
    this.cacheStats.cardLoads += 1;
    if (this.loadingCards.has(cardId)) {
      // A view re-runs its mount effect as the board and the account arrive, and can
      // ask again for the load that is already running. That repeat fetches nothing
      // new, so queue only a different session or a reload the caller asked for — a
      // reconnect, or a turn that just ended.
      if (opts?.force || (sessionId ?? null) !== this.runningLoads.get(cardId)) {
        this.pendingLoads.set(cardId, sessionId);
      }
      return;
    }
    await this.trackDataRequest(cardId, () => this.doLoadHistory(cardId, sessionId, opts));
  }

  private async doLoadHistory(cardId: number, sessionId?: string | null, opts?: { force?: boolean }): Promise<void> {
    this.loadingCards.add(cardId);
    this.runningLoads.set(cardId, sessionId ?? null);
    this.subscribedCards.add(cardId);
    try {
      const scope = this.cacheScopes.get(cardId);
      const version = this.messageVersions.get(cardId) ?? 0;
      if (this.replicas.has(cardId)) {
        // The replica already holds the live display. Repaint it instead of
        // refetching a snapshot from the server, and after a reconnect ask for the
        // events after its cursor: orcd replays only those.
        this.paintLive(cardId);
        if (opts?.force) void this.loadLive(cardId, this.replicas.get(cardId)!.currentCursor());
        return;
      }
      // A card with a session id pages its history even before this client has a
      // cache scope for it. The scope is only a cache key; without it the page
      // request still fetches 100 messages instead of the whole transcript.
      if (sessionId) {
        const stale = () => this.historyStale(cardId, scope, version);
        // The confirmed page stops where the session file stopped when it was read.
        // If a live replica was cached since, it continues further, so start from it
        // and let the resume request fetch only the short gap after its cursor.
        const live = scope ? await readTranscriptPage(scope, 'live') : undefined;
        if (scope) this.cacheStats.liveRead++;
        if (live) this.cacheStats.liveFound++;
        const entry = live?.records[0] as { cursor: TranscriptCursor; state: TranscriptState } | undefined;
        const liveApplied = Boolean(entry?.cursor && entry.state && !stale());
        if (liveApplied && entry) {
          const replica = new TranscriptReplica();
          replica.applySnapshot(entry.cursor, entry.state);
          this.replicas.set(cardId, replica);
          if (entry.state.start) {
            const start = entry.state.start;
            runInAction(() => {
              this.getOrCreate(cardId).sessionStart = start;
            });
          }
          this.cacheStats.liveHit++;
          this.paintLive(cardId);
          void this.loadLive(cardId, entry.cursor);
        }
        const cached = scope ? await readTranscriptPage(scope, 'latest') : undefined;
        if (scope) this.cacheStats.pageRead++;
        const saved = cached?.records[0] as TranscriptHistoryPage | undefined;
        const valid = saved?.sessionId === sessionId && Array.isArray(saved.records) ? saved : undefined;
        if (cached && valid) this.cacheStats.pageHit++;
        if (scope && !cached) this.cacheStats.pageMiss++;
        if (valid && !stale() && !liveApplied)
          this.ingestHistory(
            cardId,
            valid.records.map((record) => record.message),
            valid.sessionStart,
          );
        let page = (await this.ws()
          .emit('session:history-page', {
            cardId,
            page: valid?.after
              ? {
                  after: valid.after,
                  prefix: valid.prefix,
                  revision: valid.revision,
                }
              : {},
          })
          .catch((err: unknown) => {
            console.warn('[transcript] page load failed; retaining existing display', err);
            return undefined;
          })) as TranscriptHistoryPage | undefined;
        if (page && valid && !page.reset) {
          const records = [...valid.records, ...page.records].slice(-TRANSCRIPT_PAGE_SIZE);
          page = {
            ...page,
            records,
            before: records[0]?.id ?? null,
            after: records.at(-1)?.id ?? null,
            hasOlder: valid.hasOlder || valid.records.length + page.records.length > 120,
          };
        }
        if (page?.hasNewer && !stale()) {
          page = (await this.ws().emit('session:history-page', { cardId, page: {} })) as
            TranscriptHistoryPage | undefined;
        }
        if (page && page.sessionId === sessionId) {
          const confirmed = page;
          const records = page.records.map((record) => record.message);
          // The window is paging state, not display state: a live message landing
          // mid-request used to discard it, and the card fell back to the unpaged
          // whole-transcript load with no cursor, so scrolling up never asked again.
          runInAction(() => this.historyPages.set(cardId, confirmed));
          this.historyMessages.set(cardId, records as HistoryMessage[]);
          // Ingest only when current: the live replica repaints its own newest
          // window over this one on the next tick, and a newer streamed message
          // must not be replaced by a window that started before it arrived.
          if (!stale()) this.ingestHistory(cardId, records, page.sessionStart);
          if (scope && (!valid || cached?.revision !== page.revision)) {
            await writeTranscriptPage(
              scope,
              {
                anchor: 'latest',
                revision: page.revision,
                records: [page],
              },
              cached?.revision ?? null,
            );
          }
          return;
        }
      }
      const result = (await this.ws().emit('session:load', {
        cardId,
        ...(sessionId ? { sessionId } : {}),
      })) as { messages: unknown[] } | undefined;

      if (result?.messages && version === (this.messageVersions.get(cardId) ?? 0)) {
        this.ingestHistory(cardId, result.messages);
      }
    } finally {
      this.loadingCards.delete(cardId);
      this.runningLoads.delete(cardId);
      if (this.pendingLoads.has(cardId)) {
        const pending = this.pendingLoads.get(cardId);
        this.pendingLoads.delete(cardId);
        void this.loadHistory(cardId, pending).catch((err) => console.warn('[transcript] follow-up load failed', err));
      }
    }
  }

  async resubscribeAll(): Promise<void> {
    // A break in the stream may have skipped transcript events. Every card a view is
    // showing re-syncs: a card that kept its replica asks for the events after its
    // cursor and orcd replays only those, a card without one reloads its history.
    // The node decides from the cursor, so neither path pulls the whole transcript
    // unless the break was long enough that the events are no longer replayable.
    for (const cardId of this.subscribedCards) {
      this.requestStatus(cardId).catch((err) => console.warn('[ws] status request failed for card', cardId, err));

      // Resync only cards a view is showing. Unmounted cards reload when their view
      // mounts, so a reconnect must not refetch them all at once.
      const s = this.sessions.get(cardId);
      if (!s || !this.hasViewer(cardId)) continue;
      s.historyLoaded = false;
      this.loadHistory(cardId, s.sessionId, { force: true }).catch((err) =>
        console.warn('[ws] resubscribe failed for card', cardId, err),
      );
    }
  }
}
