import { makeAutoObservable, observable, runInAction } from 'mobx';
import type { AgentStatus, ContextUpdate, FileRef } from '../../src/shared/ws-protocol';
import { parseAppCommands } from '../../src/shared/slash-commands';
import { getWsClient } from '../lib/ws-client';
import type { SdkMessage } from '../lib/sdk-types';
import { TranscriptReplica } from '../../src/shared/transcript-reducer';
import type {
  TranscriptCursor,
  TranscriptEnvelope,
  TranscriptEvent,
  TranscriptState,
} from '../../src/shared/transcript-sync';
import type { TranscriptSnapshotMessage } from '../../src/shared/orcd-protocol';
import { TranscriptProjection } from '../lib/transcript-projection';
import { reportDiag } from '../lib/report-diag';
import { readTranscriptPage, writeTranscriptPage, type TranscriptCacheScope } from '../lib/transcript-cache';
import type { TranscriptHistoryPage, TranscriptSessionStart } from '../../src/shared/transcript-history';
import { loadNewestPage, loadPageRange } from '../lib/history-pages';
import { collectLiveRecordIds } from '../lib/live-window';

const STOP_ATTEMPTS = 5;
const LIVE_PAINT_MS = 250;
const LIVE_PAINT_MAX_MS = 2000;
const STREAMING_COLUMNS = new Set(['running', 'review']);
const TRANSCRIPT_OWNED_MESSAGES = new Set(['stream_event', 'assistant', 'user', 'result', 'status']);
const REQUEST_GUARD_MS = 90_000;
const LIVE_CACHE_MS = 5000;
const TAIL_CATCHUP_PAGES = 3;

export interface SessionState {
  active: boolean;
  status: 'starting' | 'running' | 'completed' | 'errored' | 'stopped';
  sessionId: string | null;
  promptsSent: number;
  turnsCompleted: number;
  transcript: TranscriptProjection;
  contextTokens: number | null;
  contextWindow: number | null;
  bgcInProgress: boolean;
  compactInProgress: boolean;
}

interface CardLoadRequest {
  sessionId: string | null;
  force: boolean;
}

interface LiveCacheEntry {
  cursor: TranscriptCursor;
  state: TranscriptState;
}

function isLiveCacheEntry(value: unknown): value is LiveCacheEntry {
  return typeof value === 'object' && value !== null && 'cursor' in value && 'state' in value;
}

function defaultSession(): SessionState {
  return {
    active: false,
    status: 'stopped',
    sessionId: null,
    promptsSent: 0,
    turnsCompleted: 0,
    transcript: new TranscriptProjection(),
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
  userEchoSeq = observable.map<number, number>();
  cacheStats = {
    pageHits: 0,
    pageMisses: 0,
    liveHits: 0,
    liveWrites: 0,
    paints: 0,
    evictions: 0,
    cardLoads: 0,
    stuckReleases: 0,
  };

  private stopIntervals = new Map<number, NodeJS.Timeout>();
  private cacheScopes = new Map<number, TranscriptCacheScope>();
  private liveBuffers = new Map<number, TranscriptEnvelope<TranscriptEvent>[]>();
  private liveRequestCards = new Set<number>();
  private liveRenderStale = new Set<number>();
  private scheduledPaints = new Set<number>();
  private viewers = new Map<number, number>();
  private cardLoads = observable.map<number, CardLoadRequest>();
  private queuedLoads = new Map<number, CardLoadRequest>();
  private pendingDataRequests = observable.map<number, number>();
  private paintCostMs = 0;
  private lastLiveWrite = new Map<number, number>();
  private liveFrames = new Map<number, number>();
  private liveDrops = new Map<number, number>();

  diagStats(): Record<string, number> {
    return {
      cards: this.cacheScopes.size,
      replicas: [...this.sessions.values()].filter((session) => session.transcript.replica).length,
      viewers: this.viewers.size,
      liveBuffers: this.liveBuffers.size,
      paints: this.cacheStats.paints,
      evictions: this.cacheStats.evictions,
      cardLoads: this.cacheStats.cardLoads,
      paintCostMs: Math.round(this.paintCostMs * 10) / 10,
      stuckReleases: this.cacheStats.stuckReleases,
    };
  }

  constructor() {
    makeAutoObservable<
      this,
      | 'stopIntervals'
      | 'cacheScopes'
      | 'viewers'
      | 'liveBuffers'
      | 'liveRequestCards'
      | 'liveRenderStale'
      | 'scheduledPaints'
      | 'paintCostMs'
      | 'lastLiveWrite'
      | 'queuedLoads'
      | 'liveFrames'
      | 'liveDrops'
    >(this, {
      stopIntervals: false,
      cacheScopes: false,
      viewers: false,
      liveBuffers: false,
      liveRequestCards: false,
      liveRenderStale: false,
      scheduledPaints: false,
      paintCostMs: false,
      lastLiveWrite: false,
      queuedLoads: false,
      liveFrames: false,
      liveDrops: false,
    });
  }

  private getOrCreate(cardId: number): SessionState {
    if (!this.sessions.has(cardId)) this.sessions.set(cardId, defaultSession());
    return this.sessions.get(cardId)!;
  }

  getSession(cardId: number): SessionState | undefined {
    return this.sessions.get(cardId);
  }

  private projection(cardId: number): TranscriptProjection | undefined {
    return this.sessions.get(cardId)?.transcript;
  }

  private repaintLiveWindow(cardId: number): void {
    if (this.scheduledPaints.has(cardId)) return;
    this.scheduledPaints.add(cardId);
    setTimeout(
      () => {
        this.scheduledPaints.delete(cardId);
        this.drainLiveBuffer(cardId);
        const session = this.sessions.get(cardId);
        const projection = session?.transcript;
        if (!session || !projection?.replica || !this.hasViewer(cardId)) return;
        const started = performance.now();
        runInAction(() => {
          if (this.liveRenderStale.delete(cardId)) projection.render();
          else projection.repaintLive();
          projection.historyLoaded = true;
        });
        const cost = performance.now() - started;
        this.paintCostMs = this.paintCostMs ? this.paintCostMs * 0.5 + cost * 0.5 : cost;
        this.cacheStats.paints += 1;
      },
      Math.min(Math.max(LIVE_PAINT_MS, this.paintCostMs * 4), LIVE_PAINT_MAX_MS),
    );
  }

  private drainLiveBuffer(cardId: number): void {
    if (this.liveRequestCards.has(cardId)) return;
    const buffer = this.liveBuffers.get(cardId);
    if (!buffer?.length) return;
    const events = buffer.splice(0, buffer.length);
    const replica = this.projection(cardId)?.replica;
    if (!replica) {
      void this.loadLive(cardId);
      return;
    }
    if (!this.applyTranscriptEnvelopes(cardId, replica, events)) {
      this.projection(cardId)?.detachReplica();
      void this.loadLive(cardId);
      return;
    }
    if (events.some((envelope) => envelope.event.type === 'baseline_replaced')) this.liveRenderStale.add(cardId);
  }

  private cacheLiveReplicaThrottled(cardId: number): void {
    if (!this.cacheScopes.has(cardId)) return;
    const now = Date.now();
    if (now - (this.lastLiveWrite.get(cardId) ?? 0) < LIVE_CACHE_MS) return;
    this.lastLiveWrite.set(cardId, now);
    this.drainLiveBuffer(cardId);
    this.writeLiveCache(cardId);
  }

  private writeLiveCache(cardId: number): void {
    const scope = this.cacheScopes.get(cardId);
    const replica = this.projection(cardId)?.replica;
    if (!scope || !replica) return;
    const { cursor, state } = replica.snapshot();
    if (!cursor) return;
    const revision = `${cursor.streamId}:${cursor.sequence}`;
    this.cacheStats.liveWrites += 1;
    void (async () => {
      const existing = await readTranscriptPage(scope, 'live');
      await writeTranscriptPage(
        scope,
        { anchor: 'live', revision, payload: { cursor, state } },
        existing?.revision ?? null,
      );
    })().catch(() => {});
  }

  private applyTranscriptEnvelopes(
    cardId: number,
    replica: TranscriptReplica,
    envelopes: TranscriptEnvelope<TranscriptEvent>[],
  ): boolean {
    for (const envelope of envelopes) {
      if (replica.accept(envelope).type === 'snapshot_required') {
        this.liveDrops.set(cardId, (this.liveDrops.get(cardId) ?? 0) + envelopes.length);
        return false;
      }
    }
    return true;
  }

  private resetLiveCounters(cardId: number): void {
    this.liveFrames.set(cardId, 0);
    this.liveDrops.set(cardId, 0);
  }

  private reportLive(cardId: number, trace: string): void {
    const projection = this.projection(cardId)?.diag();
    reportDiag(
      `live ${trace} card=${cardId} frames=${this.liveFrames.get(cardId) ?? 0} drops=${this.liveDrops.get(cardId) ?? 0} replica=${projection?.live ?? 0} rows=${projection?.rows ?? 0} conv=${projection?.conv ?? 0} viewers=${this.viewers.get(cardId) ?? 0} loaded=${projection?.loaded ?? false}`,
    );
  }

  private reportPage(cardId: number, page: TranscriptHistoryPage): void {
    const projection = this.projection(cardId)?.diag();
    reportDiag(
      `page card=${cardId} records=${page.records.length} reset=${page.reset} live=${projection?.live ?? 0} rows=${projection?.rows ?? 0} conv=${projection?.conv ?? 0}`,
    );
  }

  private async loadLive(cardId: number, cursor?: TranscriptCursor): Promise<void> {
    if (this.liveRequestCards.has(cardId)) return;
    await this.trackDataRequest(cardId, () => this.doLoadLive(cardId, cursor));
  }

  private async doLoadLive(cardId: number, cursor?: TranscriptCursor): Promise<void> {
    this.liveRequestCards.add(cardId);
    let resync = false;
    const scope = this.cacheScopes.get(cardId);
    const captured = this.takeLiveBuffer(cardId);
    try {
      const reply = (await getWsClient().emit('session:transcript', {
        cardId,
        ...(cursor ? { cursor } : {}),
      })) as { snapshot?: TranscriptSnapshotMessage['snapshot']; replayed?: boolean } | undefined;
      if (this.cacheScopes.get(cardId) !== scope) return;
      const events = [...captured, ...this.takeLiveBuffer(cardId)];
      if (reply?.replayed) {
        const projection = this.projection(cardId);
        const replica = projection?.replica;
        if (projection && replica && this.applyTranscriptEnvelopes(cardId, replica, events)) {
          this.liveRenderStale.add(cardId);
          this.repaintLiveWindow(cardId);
          this.cacheLiveReplicaThrottled(cardId);
          return;
        }
        projection?.detachReplica();
        this.liveBuffers.delete(cardId);
        resync = true;
        return;
      }
      const snapshot = reply?.snapshot;
      if (!snapshot) {
        this.reportLive(cardId, `no-snapshot buffered=${events.length}`);
        return;
      }
      const replica = new TranscriptReplica();
      replica.applySnapshot(snapshot.cursor, snapshot.state);
      if (!this.applyTranscriptEnvelopes(cardId, replica, events)) {
        this.reportLive(cardId, `snapshot-rejected buffered=${events.length}`);
        return;
      }
      this.getOrCreate(cardId).transcript.setReplica(replica);
      this.liveRenderStale.add(cardId);
      this.repaintLiveWindow(cardId);
      this.cacheLiveReplicaThrottled(cardId);
    } catch (err) {
      console.warn('[transcript] live snapshot failed', err);
    } finally {
      this.liveRequestCards.delete(cardId);
      if (resync) void this.loadLive(cardId);
    }
  }

  private takeLiveBuffer(cardId: number): TranscriptEnvelope<TranscriptEvent>[] {
    const buffer = this.liveBuffers.get(cardId);
    if (!buffer?.length) return [];
    return buffer.splice(0, buffer.length);
  }

  private async restoreLiveReplica(cardId: number, scope: TranscriptCacheScope): Promise<void> {
    const cached = await readTranscriptPage(scope, 'live');
    const entry = cached?.payload;
    if (!isLiveCacheEntry(entry)) return;
    const projection = this.getOrCreate(cardId).transcript;
    if (projection.replica) return;
    const replica = new TranscriptReplica();
    if (replica.applySnapshot(entry.cursor, entry.state).type === 'snapshot_required') return;
    this.cacheStats.liveHits += 1;
    projection.setReplica(replica);
    this.liveRenderStale.add(cardId);
  }

  assignCacheScope(cardId: number, scope: TranscriptCacheScope): void {
    const previous = this.cacheScopes.get(cardId);
    if (
      previous &&
      previous.userId === scope.userId &&
      previous.nodeName === scope.nodeName &&
      previous.sessionId === scope.sessionId
    )
      return;
    this.cacheScopes.set(cardId, scope);
    if (!previous) return;
    this.sessions.get(cardId)?.transcript.clear();
    this.sessions.delete(cardId);
    this.liveRenderStale.add(cardId);
  }

  clearCacheIdentity(): void {
    for (const session of this.sessions.values()) session.transcript.clear();
    this.cacheScopes.clear();
    this.sessions.clear();
    this.subscribedCards.clear();
  }

  async loadNewerHistory(cardId: number): Promise<void> {
    await this.loadHistoryRange(cardId, 'newer');
  }

  async loadOlderHistory(cardId: number): Promise<void> {
    await this.loadHistoryRange(cardId, 'older');
  }

  private async loadHistoryRange(cardId: number, direction: 'older' | 'newer'): Promise<void> {
    const page = this.projection(cardId)?.historyPage;
    if (!page || !this.sessions.has(cardId) || this.cardLoads.has(cardId)) {
      console.debug('[transcript] page unavailable', cardId, direction);
      return;
    }
    await this.trackDataRequest(cardId, () => this.doLoadHistoryRange(cardId, direction, page));
  }

  private async doLoadHistoryRange(
    cardId: number,
    direction: 'older' | 'newer',
    page: TranscriptHistoryPage,
  ): Promise<void> {
    const scope = this.cacheScopes.get(cardId);
    try {
      const result = await loadPageRange(cardId, page, direction, scope);
      if (!result || this.cacheScopes.get(cardId) !== scope) {
        console.debug('[transcript] discarded stale page', cardId, direction);
        return;
      }
      const existing = page.records;
      const records = direction === 'older' ? [...result.records, ...existing] : [...existing, ...result.records];
      this.applyPage(
        cardId,
        {
          ...result,
          records,
          ...(direction === 'older'
            ? { after: page.after, prefix: page.prefix, hasNewer: page.hasNewer }
            : { before: page.before, hasOlder: page.hasOlder }),
        },
        result.sessionStart ?? page.sessionStart,
      );
    } finally {
      this.stepCardLoad(cardId);
    }
  }

  private applyPage(
    cardId: number,
    page: TranscriptHistoryPage,
    sessionStart?: TranscriptSessionStart,
  ): void {
    runInAction(() => {
      this.getOrCreate(cardId).transcript.applyPage(page, sessionStart);
    });
    this.reportPage(cardId, page);
  }

  releaseCard(cardId: number): void {
    const session = this.sessions.get(cardId);
    if (!session || session.active) return;
    this.cacheStats.evictions += 1;
    this.forgetCard(cardId);
    this.subscribedCards.delete(cardId);
  }

  private forgetCard(cardId: number): void {
    this.sessions.get(cardId)?.transcript.clear();
    this.sessions.delete(cardId);
    this.liveFrames.delete(cardId);
    this.liveDrops.delete(cardId);
  }

  handleCardColumn(cardId: number, column: string, previousColumn?: string): void {
    if (previousColumn === 'running' && column !== 'running') {
      this.reportLive(cardId, `left-running ${column}`);
      this.resetLiveCounters(cardId);
      if (this.hasViewer(cardId)) {
        this.requestStatus(cardId).catch((err: unknown) =>
          console.warn('[ws] status refresh failed for card', cardId, err),
        );
      }
    }
    if (STREAMING_COLUMNS.has(column)) return;
    if (previousColumn !== undefined && !STREAMING_COLUMNS.has(previousColumn)) return;
    if (!this.subscribedCards.has(cardId) && !this.sessions.has(cardId)) return;
    this.dropCardStream(cardId);
  }

  private dropCardStream(cardId: number): void {
    const wasSubscribed = this.subscribedCards.delete(cardId);
    this.forgetCard(cardId);
    this.liveBuffers.delete(cardId);
    this.queuedLoads.delete(cardId);
    if (!wasSubscribed) return;
    getWsClient()
      .emit('session:unsubscribe', { cardId })
      .catch((err: unknown) => console.warn('[ws] unsubscribe failed for card', cardId, err));
  }

  addViewer(cardId: number): void {
    const count = (this.viewers.get(cardId) ?? 0) + 1;
    this.viewers.set(cardId, count);
    if (count === 1 && this.projection(cardId)?.replica) this.repaintLiveWindow(cardId);
  }

  removeViewer(cardId: number): void {
    const count = (this.viewers.get(cardId) ?? 0) - 1;
    if (count > 0) this.viewers.set(cardId, count);
    else this.viewers.delete(cardId);
  }

  private hasViewer(cardId: number): boolean {
    return (this.viewers.get(cardId) ?? 0) > 0;
  }

  getUserEchoSeq(cardId: number): number {
    return this.userEchoSeq.get(cardId) ?? 0;
  }

  isDataPending(cardId: number): boolean {
    return (this.pendingDataRequests.get(cardId) ?? 0) > 0;
  }

  private trackDataRequest<T>(cardId: number, fn: () => Promise<T>): Promise<T> {
    runInAction(() => {
      this.pendingDataRequests.set(cardId, (this.pendingDataRequests.get(cardId) ?? 0) + 1);
    });
    const release = () => {
      runInAction(() => {
        const remaining = (this.pendingDataRequests.get(cardId) ?? 1) - 1;
        if (remaining > 0) this.pendingDataRequests.set(cardId, remaining);
        else this.pendingDataRequests.delete(cardId);
      });
    };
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
    if (typeof msg !== 'object' || msg === null || !('type' in msg)) return;
    const raw = msg as { type: string; envelope?: TranscriptEnvelope<TranscriptEvent> };
    if (raw.type === 'user') this.userEchoSeq.set(cardId, (this.userEchoSeq.get(cardId) ?? 0) + 1);
    this.liveFrames.set(cardId, (this.liveFrames.get(cardId) ?? 0) + 1);
    if (raw.type === 'transcript_event' && raw.envelope) {
      this.bufferTranscriptEvent(cardId, raw.envelope);
      return;
    }
    runInAction(() => {
      const session = this.getOrCreate(cardId);
      this.applyControlMessage(cardId, session, msg as SdkMessage);
    });
  }

  private bufferTranscriptEvent(cardId: number, envelope: TranscriptEnvelope<TranscriptEvent>): void {
    let buffer = this.liveBuffers.get(cardId);
    if (!buffer) this.liveBuffers.set(cardId, (buffer = []));
    if (buffer.length >= 2048) buffer.splice(0, buffer.length - 1);
    buffer.push(envelope);
    if (!this.projection(cardId)?.replica && !this.liveRequestCards.has(cardId)) {
      void this.loadLive(cardId);
      return;
    }
    this.repaintLiveWindow(cardId);
    this.cacheLiveReplicaThrottled(cardId);
  }

  private applyControlMessage(cardId: number, session: SessionState, sdkMsg: SdkMessage): void {
    if (sdkMsg.type === 'system') {
      if (sdkMsg.subtype === 'bgc_started') session.bgcInProgress = true;
      if (sdkMsg.subtype === 'bgc_failed' || sdkMsg.subtype === 'compact_boundary') session.bgcInProgress = false;
      if (sdkMsg.subtype === 'compact_started') session.compactInProgress = true;
      if (sdkMsg.subtype === 'compact_done') {
        session.compactInProgress = false;
        session.active = false;
        if (session.status === 'running' || session.status === 'starting') session.status = 'completed';
      }
    }
    if (sdkMsg.type === 'error') {
      session.active = false;
      session.status = 'errored';
      session.bgcInProgress = false;
      session.compactInProgress = false;
    }
    if (sdkMsg.type === 'result') session.bgcInProgress = false;
    if (!TRANSCRIPT_OWNED_MESSAGES.has(sdkMsg.type)) {
      const appended = session.transcript.accumulator.handleMessage(sdkMsg);
      if (appended.length > 0) {
        session.transcript.accumulator.trimTo(session.transcript.conversation.length - appended.length);
        for (const entry of appended) this.projection(cardId)?.appendAppLine(entry);
        if (this.hasViewer(cardId)) this.repaintLiveWindow(cardId);
      }
    }
    if (!session.active && (sdkMsg.type === 'stream_event' || sdkMsg.type === 'assistant')) {
      session.active = true;
      session.status = 'running';
    }
  }

  handleContextUpdated(data: ContextUpdate) {
    runInAction(() => {
      const session = this.getOrCreate(data.cardId);
      session.contextTokens = data.contextTokens;
      session.contextWindow = data.contextWindow;
    });
  }

  handleAgentStatus(data: AgentStatus) {
    let justEnded = false;
    let terminalStatus: string | null = null;
    const known = this.sessions.has(data.cardId);
    runInAction(() => {
      const session = this.getOrCreate(data.cardId);
      const wasActive = session.active;
      const turnsAdvanced = data.turnsCompleted > session.turnsCompleted;
      session.active = data.active;
      session.status = data.status;
      session.sessionId = data.sessionId;
      session.promptsSent = data.promptsSent;
      session.turnsCompleted = data.turnsCompleted;

      if (data.status === 'completed' || data.status === 'stopped' || data.status === 'errored') {
        session.bgcInProgress = false;
        session.compactInProgress = false;
        session.transcript.accumulator.clearSubagents();
        const stopInterval = this.stopIntervals.get(data.cardId);
        if (stopInterval !== undefined) {
          clearInterval(stopInterval);
          this.stopIntervals.delete(data.cardId);
        }
        this.stoppingCards.delete(data.cardId);
        if (known && (wasActive || turnsAdvanced) && this.subscribedCards.has(data.cardId)) justEnded = true;
        terminalStatus = data.status;
      }
    });
    if (terminalStatus) {
      this.reportLive(data.cardId, `turn-end ${terminalStatus}`);
      this.resetLiveCounters(data.cardId);
    }
    if (justEnded) {
      this.drainLiveBuffer(data.cardId);
      this.writeLiveCache(data.cardId);
      this.loadHistory(data.cardId, data.sessionId, true).catch(() => {});
    }
  }

  handleSessionExit(cardId: number): void {
    runInAction(() => {
      const session = this.getOrCreate(cardId);
      session.active = false;
      session.bgcInProgress = false;
      session.compactInProgress = false;
      if (session.status === 'running' || session.status === 'starting') session.status = 'completed';
      session.transcript.accumulator.clearSubagents();
      const stopInterval = this.stopIntervals.get(cardId);
      if (stopInterval !== undefined) {
        clearInterval(stopInterval);
        this.stopIntervals.delete(cardId);
      }
      this.stoppingCards.delete(cardId);
    });
    this.drainLiveBuffer(cardId);
    this.writeLiveCache(cardId);
  }

  async sendMessage(cardId: number, message: string, files?: FileRef[]): Promise<void> {
    const session = this.getOrCreate(cardId);
    const { text, action } = parseAppCommands(message);
    const hasPrompt = action !== 'delete' && action !== 'sleep' && (text.trim().length > 0 || (files?.length ?? 0) > 0);

    if (hasPrompt) {
      session.transcript.accumulator.addUserMessage(text, true);
      runInAction(() => {
        session.active = true;
        session.status = 'running';
        session.promptsSent = (session.promptsSent ?? 0) + 1;
      });
    }

    try {
      await getWsClient().emit('agent:send', { cardId, message, files });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(`[session] agent:send error for card ${cardId}: ${detail}, verifying status…`);
      this.requestStatus(cardId).catch(() => {});
    }
  }

  async compactSession(cardId: number): Promise<void> {
    const session = this.getOrCreate(cardId);
    if (session.bgcInProgress) {
      this.projection(cardId)?.appendAppLine({
        kind: 'compact',
        label: 'Background compaction already in progress',
        timestamp: Date.now(),
      });
      if (this.hasViewer(cardId)) this.repaintLiveWindow(cardId);
      return;
    }
    await getWsClient().emit('agent:compact', { cardId });
  }

  stopSession(cardId: number): void {
    if (this.stoppingCards.has(cardId)) return;
    const session = this.sessions.get(cardId);
    if (session && (session.status === 'stopped' || session.status === 'completed' || session.status === 'errored'))
      return;

    runInAction(() => this.stoppingCards.add(cardId));

    let attempts = 0;
    const sendStop = () => {
      attempts += 1;
      getWsClient().socket.emit('agent:stop', { cardId }, () => {});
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

  refreshCard(cardId: number, sessionId?: string | null): void {
    this.requestStatus(cardId).catch((err: unknown) => console.warn('[ws] status refresh failed', cardId, err));
    const id = sessionId ?? this.sessions.get(cardId)?.sessionId;
    if (!id) return;
    this.loadHistory(cardId, id, true).catch((err: unknown) =>
      console.warn('[transcript] refresh failed', cardId, err),
    );
  }

  async requestStatus(cardId: number): Promise<void> {
    this.subscribedCards.add(cardId);
    await this.trackDataRequest(cardId, () => getWsClient().emit('agent:status', { cardId }));
  }

  async loadHistory(cardId: number, sessionId?: string | null, force = false): Promise<void> {
    this.cacheStats.cardLoads += 1;
    if (this.cardLoads.has(cardId)) {
      this.queuedLoads.set(cardId, {
        sessionId: sessionId ?? null,
        force: force || (this.queuedLoads.get(cardId)?.force ?? false),
      });
      return;
    }
    await this.trackDataRequest(cardId, () => this.doLoadHistory(cardId, sessionId, force));
  }

  private async doLoadHistory(cardId: number, sessionId?: string | null, force = false): Promise<void> {
    this.cardLoads.set(cardId, { sessionId: sessionId ?? null, force });
    this.subscribedCards.add(cardId);
    const scope = this.cacheScopes.get(cardId);
    try {
      if (!this.projection(cardId)?.replica && scope) await this.restoreLiveReplica(cardId, scope);
      const replica = this.projection(cardId)?.replica;
      if (replica) {
        runInAction(() => this.projection(cardId)?.render());
        if (force) void this.loadLive(cardId, replica.currentCursor());
      }
      if (!sessionId) return;
      const shown = this.projection(cardId)?.historyPage;
      const page =
        (shown?.sessionId === sessionId ? await this.extendHistoryTail(cardId, shown, sessionId, scope) : undefined) ??
        (await loadNewestPage(cardId, sessionId, scope));
      if (!page || this.cacheScopes.get(cardId) !== scope) return;
      const projection = this.projection(cardId);
      const live = projection?.replica;
      const newest = page.records.at(-1)?.id;
      const covered = live && newest ? collectLiveRecordIds(live.displayState()).has(newest) : false;
      if (projection && live && newest && !covered) {
        const cursor = projection.detachReplica();
        this.liveRenderStale.add(cardId);
        void this.loadLive(cardId, cursor);
      }
      if (page !== shown) this.applyPage(cardId, page, page.sessionStart);
    } finally {
      this.stepCardLoad(cardId);
    }
  }

  private async extendHistoryTail(
    cardId: number,
    start: TranscriptHistoryPage,
    sessionId: string,
    scope: TranscriptCacheScope | undefined,
  ): Promise<TranscriptHistoryPage | undefined> {
    let page = start;
    let fetched = 0;
    while (page.hasNewer && fetched < TAIL_CATCHUP_PAGES) {
      const result = await loadPageRange(cardId, page, 'newer', scope);
      if (!result || this.cacheScopes.get(cardId) !== scope) return undefined;
      page = {
        ...result,
        records: [...page.records, ...result.records],
        before: page.before,
        prefix: page.prefix,
        hasOlder: page.hasOlder,
      };
      fetched += 1;
    }
    if (page.hasNewer) return loadNewestPage(cardId, sessionId, scope);
    const newest = await loadNewestPage(cardId, sessionId, scope);
    if (!newest || this.cacheScopes.get(cardId) !== scope) return undefined;
    const first = newest.records[0]?.id;
    const spliceAt = first ? page.records.findIndex((record) => record.id === first) : -1;
    if (spliceAt < 0) return newest;
    const records = [...page.records.slice(0, spliceAt), ...newest.records];
    const unchanged =
      records.length === page.records.length && records.every((record, index) => record.id === page.records[index]?.id);
    if (unchanged) return start;
    return {
      ...newest,
      records,
      before: page.before,
      prefix: page.prefix,
      hasOlder: page.hasOlder,
    };
  }

  private stepCardLoad(cardId: number): void {
    this.cardLoads.delete(cardId);
    const queued = this.queuedLoads.get(cardId);
    if (!queued) return;
    this.queuedLoads.delete(cardId);
    void this.loadHistory(cardId, queued.sessionId, queued.force).catch((err) =>
      console.warn('[transcript] follow-up load failed', err),
    );
  }

  async resubscribeAll(): Promise<void> {
    for (const cardId of this.subscribedCards) {
      this.requestStatus(cardId).catch((err) => console.warn('[ws] status request failed for card', cardId, err));
      const session = this.sessions.get(cardId);
      if (!session || !this.hasViewer(cardId)) continue;
      session.transcript.historyLoaded = false;
      this.loadHistory(cardId, session.sessionId, true).catch((err) =>
        console.warn('[ws] resubscribe failed for card', cardId, err),
      );
    }
  }
}
