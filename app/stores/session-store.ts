import { makeAutoObservable, observable, runInAction } from 'mobx';
import type { AgentStatus, ContextUpdate, FileRef } from '../../src/shared/ws-protocol';
import { parseAppCommands } from '../../src/shared/slash-commands';
import { getWsClient } from '../lib/ws-client';
import type { SdkMessage, HistoryMessage } from '../lib/sdk-types';
import { TranscriptReplica } from '../../src/shared/transcript-reducer';
import type {
  TranscriptCursor,
  TranscriptEnvelope,
  TranscriptEvent,
  TranscriptState,
} from '../../src/shared/transcript-sync';
import type { TranscriptSnapshotMessage } from '../../src/shared/orcd-protocol';
import { appendLiveWindow, renderTranscriptWindow } from '../lib/transcript-display';
import { collectLiveRecordIds } from '../lib/live-window';
import { MessageAccumulator, type ConversationEntry } from '../lib/message-accumulator';
import { reportDiag } from '../lib/report-diag';
import { readTranscriptPage, writeTranscriptPage, type TranscriptCacheScope } from '../lib/transcript-cache';
import type { TranscriptHistoryPage, TranscriptSessionStart } from '../../src/shared/transcript-history';
import { TRANSCRIPT_PAGE_SIZE } from '../../src/shared/transcript-history';

const STOP_ATTEMPTS = 5;
const LIVE_PAINT_MS = 250;
const LIVE_PAINT_MAX_MS = 2000;
const STREAMING_COLUMNS = new Set(['running', 'review']);
const TRANSCRIPT_OWNED_MESSAGES = new Set(['stream_event', 'assistant', 'user', 'result', 'status']);
const REQUEST_GUARD_MS = 90_000;
const LIVE_CACHE_MS = 5000;
const APP_LINE_LIMIT = 40;

export type WindowChange = 'head' | 'tail' | 'replace';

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
  sessionStart?: TranscriptSessionStart;
}

interface CardHistoryWindow {
  records: HistoryMessage[];
  page?: TranscriptHistoryPage;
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
  private historyWindows = new Map<number, CardHistoryWindow>();
  private historyRowCount = new Map<number, number>();
  private renderedHistories = new Map<number, { first: string | null; count: number }>();
  private windowChanges = new Map<number, WindowChange>();
  private appLines = new Map<number, ConversationEntry[]>();
  private replicas = new Map<number, TranscriptReplica>();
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
      replicas: this.replicas.size,
      historyWindows: this.historyWindows.size,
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
      | 'viewers'
      | 'liveBuffers'
      | 'liveRequestCards'
      | 'liveRenderStale'
      | 'scheduledPaints'
      | 'paintCostMs'
      | 'lastLiveWrite'
      | 'historyRowCount'
    >(this, {
      stopIntervals: false,
      viewers: false,
      liveBuffers: false,
      liveRequestCards: false,
      liveRenderStale: false,
      scheduledPaints: false,
      paintCostMs: false,
      lastLiveWrite: false,
      historyRowCount: false,
    });
  }

  windowChange(cardId: number): WindowChange {
    return this.windowChanges.get(cardId) ?? 'replace';
  }

  private renderCardTranscript(cardId: number): void {
    const session = this.sessions.get(cardId);
    if (!session) return;
    const records = this.historyWindows.get(cardId)?.records ?? [];
    const rendered = this.renderedHistories.get(cardId);
    const first = records[0]?.uuid ?? null;
    const windowChange: WindowChange =
      !rendered || rendered.count === 0 || records.length === 0
        ? 'replace'
        : first === rendered.first
          ? 'tail'
          : 'head';
    this.windowChanges.set(cardId, windowChange);
    this.renderedHistories.set(cardId, { first, count: records.length });
    const live = this.replicas.get(cardId)?.displayState();
    this.historyRowCount.set(cardId, renderTranscriptWindow(session.accumulator, records, live));
    this.appendAppLines(cardId);
    this.liveRenderStale.delete(cardId);
  }

  private appendAppLines(cardId: number): void {
    const session = this.sessions.get(cardId);
    const lines = this.appLines.get(cardId);
    if (!session || !lines?.length) return;
    session.accumulator.appendEntries([...lines]);
  }

  private repaintLiveWindow(cardId: number): void {
    if (this.scheduledPaints.has(cardId)) return;
    this.scheduledPaints.add(cardId);
    setTimeout(
      () => {
        this.scheduledPaints.delete(cardId);
        this.drainLiveBuffer(cardId);
        const session = this.sessions.get(cardId);
        const replica = this.replicas.get(cardId);
        if (!session || !replica || !this.hasViewer(cardId)) return;
        const started = performance.now();
        runInAction(() => {
          replica.trimVisible();
          if (this.liveRenderStale.has(cardId)) {
            this.renderCardTranscript(cardId);
          } else {
            session.accumulator.trimTo(this.historyRowCount.get(cardId) ?? 0);
            appendLiveWindow(session.accumulator, replica.displayState());
            this.appendAppLines(cardId);
          }
          session.historyLoaded = true;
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
    const replica = this.replicas.get(cardId);
    if (!replica) {
      void this.loadLive(cardId);
      return;
    }
    if (!this.applyTranscriptEnvelopes(cardId, replica, events)) {
      this.replicas.delete(cardId);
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
    const replica = this.replicas.get(cardId);
    if (!scope || !replica) return;
    const { cursor, state } = replica.snapshot();
    if (!cursor) return;
    const revision = `${cursor.streamId}:${cursor.sequence}`;
    this.cacheStats.liveWrites += 1;
    void (async () => {
      const existing = await readTranscriptPage(scope, 'live');
      await writeTranscriptPage(
        scope,
        { anchor: 'live', revision, records: [{ cursor, state }], sessionId: scope.sessionId },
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
    const session = this.sessions.get(cardId);
    reportDiag(
      `live ${trace} card=${cardId} frames=${this.liveFrames.get(cardId) ?? 0} drops=${this.liveDrops.get(cardId) ?? 0} replica=${this.replicas.has(cardId)} rows=${this.historyRowCount.get(cardId) ?? 0} conv=${session?.accumulator.conversation.length ?? 0} viewers=${this.viewers.get(cardId) ?? 0} loaded=${session?.historyLoaded ?? false}`,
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
        const replica = this.replicas.get(cardId);
        if (replica && this.applyTranscriptEnvelopes(cardId, replica, events)) {
          this.liveRenderStale.add(cardId);
          this.repaintLiveWindow(cardId);
          this.cacheLiveReplicaThrottled(cardId);
          return;
        }
        this.replicas.delete(cardId);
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
      this.replicas.set(cardId, replica);
      this.liveRenderStale.add(cardId);
      if (snapshot.state.start) {
        const start = snapshot.state.start;
        runInAction(() => {
          this.getOrCreate(cardId).sessionStart = start;
        });
      }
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
    const entry = cached?.records[0];
    if (!isLiveCacheEntry(entry)) return;
    const replica = new TranscriptReplica();
    if (replica.applySnapshot(entry.cursor, entry.state).type === 'snapshot_required') return;
    if (this.replicas.has(cardId)) return;
    this.cacheStats.liveHits += 1;
    this.replicas.set(cardId, replica);
    this.liveRenderStale.add(cardId);
    const start = entry.state.start;
    if (start) {
      runInAction(() => {
        this.getOrCreate(cardId).sessionStart = start;
      });
    }
  }

  assignCacheScope(cardId: number, scope: TranscriptCacheScope): void {
    const previous = this.cacheScopes.get(cardId);
    if (previous && sameScope(previous, scope)) return;
    this.cacheScopes.set(cardId, scope);
    if (!previous) return;
    this.replicas.delete(cardId);
    this.sessions.delete(cardId);
    this.historyWindows.delete(cardId);
    this.historyRowCount.delete(cardId);
    this.renderedHistories.delete(cardId);
    this.windowChanges.delete(cardId);
    this.appLines.delete(cardId);
    this.liveRenderStale.add(cardId);
  }

  clearCacheIdentity(): void {
    this.replicas.clear();
    this.cacheScopes.clear();
    this.historyWindows.clear();
    this.historyRowCount.clear();
    this.renderedHistories.clear();
    this.windowChanges.clear();
    this.appLines.clear();
    this.sessions.clear();
    this.subscribedCards.clear();
  }

  canPageNewer(cardId: number): boolean {
    return this.historyWindows.get(cardId)?.page?.hasNewer ?? false;
  }

  canPageOlder(cardId: number): boolean {
    return this.historyWindows.get(cardId)?.page?.hasOlder ?? false;
  }

  async loadNewerHistory(cardId: number): Promise<void> {
    await this.loadHistoryRange(cardId, 'newer');
  }

  async loadOlderHistory(cardId: number): Promise<void> {
    await this.loadHistoryRange(cardId, 'older');
  }

  private async loadHistoryRange(cardId: number, direction: 'older' | 'newer'): Promise<void> {
    const page = this.historyWindows.get(cardId)?.page;
    if (!page?.before || !this.sessions.has(cardId) || this.cardLoads.has(cardId)) {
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
    const anchor = `${page.revision}:${direction}:${direction === 'older' ? page.before : page.after}`;
    try {
      const cached = scope ? await readTranscriptPage(scope, anchor) : undefined;
      const saved = cached?.records[0] as TranscriptHistoryPage | undefined;
      const result =
        saved?.revision === page.revision
          ? saved
          : ((await getWsClient().emit('session:history-page', {
              cardId,
              page:
                direction === 'older'
                  ? { before: page.before, revision: page.revision }
                  : { after: page.after ?? undefined, prefix: page.prefix, revision: page.revision, anchorOnly: true },
            })) as TranscriptHistoryPage | undefined);
      if (!result || result.reset || this.pageBelongsToAnotherScope(cardId, scope)) {
        console.debug('[transcript] discarded stale page', cardId, direction);
        return;
      }
      const existing = this.historyWindows.get(cardId)?.page?.records ?? [];
      const records = direction === 'older' ? [...result.records, ...existing] : [...existing, ...result.records];
      this.ingestHistoryWindow(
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
      if (scope && !cached)
        await writeTranscriptPage(scope, { anchor, revision: result.revision, records: [result] }, null);
    } finally {
      this.stepCardLoad(cardId);
    }
  }

  private pageBelongsToAnotherScope(cardId: number, scope: TranscriptCacheScope | undefined): boolean {
    return this.cacheScopes.get(cardId) !== scope;
  }

  private ingestHistoryWindow(
    cardId: number,
    page: TranscriptHistoryPage,
    sessionStart?: TranscriptSessionStart,
  ): void {
    const records = page.records.map((record) => record.message) as HistoryMessage[];
    const live = this.replicas.get(cardId)?.displayState();
    this.ingestRecords(cardId, records, page, sessionStart);
    reportDiag(
      `page card=${cardId} records=${records.length} reset=${page.reset} live=${live?.baseline.length ?? 0} rows=${this.historyRowCount.get(cardId) ?? 0} conv=${this.sessions.get(cardId)?.accumulator.conversation.length ?? 0}`,
    );
  }

  private ingestHistory(cardId: number, messages: unknown[], sessionStart?: TranscriptSessionStart): void {
    this.ingestRecords(cardId, messages as HistoryMessage[], undefined, sessionStart);
  }

  private ingestRecords(
    cardId: number,
    records: HistoryMessage[],
    page: TranscriptHistoryPage | undefined,
    sessionStart: TranscriptSessionStart | undefined,
  ): void {
    this.historyWindows.set(cardId, { records, page });
    runInAction(() => {
      const session = this.getOrCreate(cardId);
      this.renderCardTranscript(cardId);
      if (sessionStart) session.sessionStart = sessionStart;
      session.historyLoaded = true;
    });
  }

  private appendAppLine(cardId: number, line: ConversationEntry): void {
    const lines = this.appLines.get(cardId) ?? [];
    lines.push(line);
    this.appLines.set(cardId, lines.slice(-APP_LINE_LIMIT));
    this.sessions.get(cardId)?.accumulator.appendEntries([line]);
  }

  private getOrCreate(cardId: number): SessionState {
    if (!this.sessions.has(cardId)) this.sessions.set(cardId, defaultSession());
    return this.sessions.get(cardId)!;
  }

  getSession(cardId: number): SessionState | undefined {
    return this.sessions.get(cardId);
  }

  releaseCard(cardId: number): void {
    const session = this.sessions.get(cardId);
    if (!session || session.active) return;
    this.cacheStats.evictions += 1;
    this.forgetCard(cardId);
    this.subscribedCards.delete(cardId);
  }

  private forgetCard(cardId: number): void {
    this.sessions.delete(cardId);
    this.historyWindows.delete(cardId);
    this.historyRowCount.delete(cardId);
    this.renderedHistories.delete(cardId);
    this.windowChanges.delete(cardId);
    this.appLines.delete(cardId);
    this.replicas.delete(cardId);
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
    if (count === 1 && this.replicas.has(cardId)) this.repaintLiveWindow(cardId);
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
    if (!this.replicas.has(cardId) && !this.liveRequestCards.has(cardId)) {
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
      const appended = session.accumulator.handleMessage(sdkMsg);
      if (appended.length > 0) {
        session.accumulator.trimTo(session.accumulator.conversation.length - appended.length);
        for (const entry of appended) this.appendAppLine(cardId, entry);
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
        session.accumulator.clearSubagents();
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
      session.accumulator.clearSubagents();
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
      session.accumulator.addUserMessage(text, true);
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
      this.appendAppLine(cardId, {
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
      if (!this.replicas.has(cardId) && scope) await this.restoreLiveReplica(cardId, scope);
      if (this.replicas.has(cardId)) {
        runInAction(() => this.renderCardTranscript(cardId));
        if (force) void this.loadLive(cardId, this.replicas.get(cardId)!.currentCursor());
      }
      if (sessionId) await this.loadLatestPage(cardId, sessionId, scope);
      else await this.loadWholeTranscript(cardId, sessionId);
    } finally {
      this.stepCardLoad(cardId);
    }
  }

  private async loadLatestPage(
    cardId: number,
    sessionId: string,
    scope: TranscriptCacheScope | undefined,
  ): Promise<void> {
    const cached = scope ? await readTranscriptPage(scope, 'latest') : undefined;
    const saved = cached?.records[0] as TranscriptHistoryPage | undefined;
    const valid = saved?.sessionId === sessionId && Array.isArray(saved.records) ? saved : undefined;
    if (cached) {
      if (valid) this.cacheStats.pageHits += 1;
      else this.cacheStats.pageMisses += 1;
    }
    const page = (await getWsClient()
      .emit('session:history-page', {
        cardId,
        page: valid?.after ? { after: valid.after, prefix: valid.prefix, revision: valid.revision } : {},
      })
      .catch((err: unknown) => {
        console.warn('[transcript] page load failed; retaining existing display', err);
        return undefined;
      })) as TranscriptHistoryPage | undefined;
    if (this.pageBelongsToAnotherScope(cardId, scope)) return;
    if (!page || page.sessionId !== sessionId) return;

    const confirmed = this.mergeCachedPage(page, valid);
    this.dropReplicaBehindPage(cardId, confirmed);
    this.ingestHistoryWindow(cardId, confirmed, confirmed.sessionStart);
    if (scope && (!valid || cached?.revision !== confirmed.revision)) {
      await writeTranscriptPage(
        scope,
        { anchor: 'latest', revision: confirmed.revision, records: [confirmed] },
        cached?.revision ?? null,
      );
    }
  }

  private mergeCachedPage(
    page: TranscriptHistoryPage,
    valid: TranscriptHistoryPage | undefined,
  ): TranscriptHistoryPage {
    if (!valid || page.reset) return page;
    const records = [...valid.records, ...page.records].slice(-TRANSCRIPT_PAGE_SIZE);
    return {
      ...page,
      records,
      before: records[0]?.id ?? null,
      after: records.at(-1)?.id ?? null,
      hasOlder: valid.hasOlder || valid.records.length + page.records.length > TRANSCRIPT_PAGE_SIZE,
    };
  }

  private dropReplicaBehindPage(cardId: number, page: TranscriptHistoryPage): void {
    const replica = this.replicas.get(cardId);
    const newest = page.records.at(-1)?.id;
    if (!replica || !newest) return;
    if (collectLiveRecordIds(replica.displayState()).has(newest)) return;
    const cursor = replica.currentCursor();
    this.replicas.delete(cardId);
    this.liveRenderStale.add(cardId);
    void this.loadLive(cardId, cursor);
  }

  private async loadWholeTranscript(cardId: number, sessionId?: string | null): Promise<void> {
    const result = (await getWsClient().emit('session:load', {
      cardId,
      ...(sessionId ? { sessionId } : {}),
    })) as { messages: unknown[] } | undefined;
    if (result?.messages) this.ingestHistory(cardId, result.messages);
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
      session.historyLoaded = false;
      this.loadHistory(cardId, session.sessionId, true).catch((err) =>
        console.warn('[ws] resubscribe failed for card', cardId, err),
      );
    }
  }
}

function sameScope(a: TranscriptCacheScope, b: TranscriptCacheScope): boolean {
  return a.userId === b.userId && a.nodeName === b.nodeName && a.sessionId === b.sessionId;
}
