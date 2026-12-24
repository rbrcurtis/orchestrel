import { makeAutoObservable } from 'mobx';
import { TranscriptReplica } from '../../src/shared/transcript-reducer';
import type { TranscriptCursor } from '../../src/shared/transcript-sync';
import type { TranscriptHistoryPage, TranscriptSessionStart } from '../../src/shared/transcript-history';
import { appendLiveWindow, renderTranscriptWindow } from './transcript-display';
import { MessageAccumulator, type ConversationEntry } from './message-accumulator';
import type { HistoryMessage } from './sdk-types';

const APP_LINE_LIMIT = 40;

export type WindowChange = 'head' | 'tail' | 'replace';

export class TranscriptProjection {
  accumulator = new MessageAccumulator();
  replica: TranscriptReplica | undefined;
  historyLoaded = false;
  sessionStart: TranscriptSessionStart | undefined;
  windowChange: WindowChange = 'replace';

  private records: HistoryMessage[] = [];
  private page: TranscriptHistoryPage | undefined;
  private appLines: ConversationEntry[] = [];
  private historyRowCount = 0;
  private renderedFirst: string | null = null;
  private renderedCount = 0;

  constructor() {
    makeAutoObservable<
      this,
      'records' | 'page' | 'appLines' | 'historyRowCount' | 'renderedFirst' | 'renderedCount'
    >(this, {
      records: false,
      page: false,
      appLines: false,
      historyRowCount: false,
      renderedFirst: false,
      renderedCount: false,
    });
  }

  get conversation(): ConversationEntry[] {
    return this.accumulator.conversation;
  }

  get subagents() {
    return this.accumulator.subagents;
  }

  get historyPage(): TranscriptHistoryPage | undefined {
    return this.page;
  }

  get hasOlderHistory(): boolean {
    return this.page?.hasOlder ?? false;
  }

  get hasNewerHistory(): boolean {
    return this.page?.hasNewer ?? false;
  }

  applyPage(page: TranscriptHistoryPage, sessionStart?: TranscriptSessionStart): void {
    this.records = page.records.map((record) => ({ ...(record.message as HistoryMessage), sequence: record.sequence }));
    this.page = page;
    if (sessionStart) this.sessionStart = sessionStart;
    this.render();
    this.historyLoaded = true;
  }

  setReplica(replica: TranscriptReplica): void {
    this.replica = replica;
    const start = replica.displayState().start;
    if (start) this.sessionStart = start;
  }

  detachReplica(): TranscriptCursor | undefined {
    const cursor = this.replica?.currentCursor();
    this.replica = undefined;
    this.windowChange = 'replace';
    return cursor;
  }

  rewindLocal(entryId: string | undefined, clearAll: boolean): void {
    const timestamp = [...this.accumulator.conversation].reverse().find((entry) => entry.kind === 'user')?.timestamp;
    const recordCut = clearAll ? 0 : entryId ? this.records.findIndex((record) => record.uuid.startsWith(`${entryId}:`)) : -1;
    if (this.replica) {
      const cursor = this.replica.currentCursor();
      const live = this.replica.displayState();
      const cut = clearAll ? 0 : entryId ? live.baseline.findIndex((entry) => entry.entryId === entryId) : -1;
      if (cursor) {
        const next = new TranscriptReplica();
        next.applySnapshot(cursor, {
          ...live,
          baseline: clearAll
            ? []
            : cut >= 0
              ? live.baseline.slice(0, cut)
              : entryId && recordCut >= 0
                ? []
                : live.baseline,
          overlay: [],
          events: [],
        });
        this.replica = next;
      } else if (clearAll) {
        this.replica = undefined;
      }
    }
    if (clearAll) {
      this.records = [];
      this.page = undefined;
      this.appLines = [];
    } else {
      if (recordCut >= 0) this.records = this.records.slice(0, recordCut);
      if (this.page) {
        const pageCut = entryId
          ? this.page.records.findIndex((record) => record.id.startsWith(`${entryId}:`))
          : -1;
        if (pageCut >= 0) {
          const records = this.page.records.slice(0, pageCut);
          this.page = { ...this.page, records, after: records.at(-1)?.id ?? null };
        }
      }
      if (timestamp != null) {
        this.appLines = this.appLines.filter((line) => line.timestamp == null || line.timestamp < timestamp);
      }
    }
    this.render();
    this.historyLoaded = true;
  }

  appendAppLine(line: ConversationEntry): void {
    this.appLines.push(line);
    if (this.appLines.length > APP_LINE_LIMIT) this.appLines.splice(0, this.appLines.length - APP_LINE_LIMIT);
    this.accumulator.appendEntries([line]);
  }

  render(): void {
    const first = this.records[0]?.uuid ?? null;
    if (this.renderedCount === 0 || this.records.length === 0) this.windowChange = 'replace';
    else if (first !== this.renderedFirst) this.windowChange = 'head';
    else if (this.records.length > this.renderedCount) this.windowChange = 'tail';
    else this.windowChange = 'replace';
    this.renderedFirst = first;
    this.renderedCount = this.records.length;
    this.historyRowCount = renderTranscriptWindow(this.accumulator, this.records, this.replica?.displayState());
    this.appendAppLines();
  }

  repaintLive(): void {
    const replica = this.replica;
    if (!replica) return;
    replica.trimVisible();
    this.accumulator.trimTo(this.historyRowCount);
    appendLiveWindow(this.accumulator, replica.displayState());
    this.appendAppLines();
  }

  clear(): void {
    this.records = [];
    this.page = undefined;
    this.appLines = [];
    this.replica = undefined;
    this.historyLoaded = false;
    this.sessionStart = undefined;
    this.historyRowCount = 0;
    this.renderedFirst = null;
    this.renderedCount = 0;
    this.windowChange = 'replace';
    this.accumulator.clear();
  }

  diag(): { records: number; page: boolean; live: number; rows: number; conv: number; loaded: boolean } {
    return {
      records: this.records.length,
      page: this.page !== undefined,
      live: this.replica?.displayState().baseline.length ?? 0,
      rows: this.historyRowCount,
      conv: this.conversation.length,
      loaded: this.historyLoaded,
    };
  }

  private appendAppLines(): void {
    if (this.appLines.length === 0) return;
    this.accumulator.appendEntries(this.appLines);
  }
}
