import { makeAutoObservable, observable } from 'mobx';
import { stripInjectedCommands } from '../../src/shared/slash-commands';
import type {
  SdkMessage,
  SdkTaskStarted,
  SdkTaskProgress,
  SdkTaskNotification,
  HistoryMessage,
} from './sdk-types';

const COMPACT_MARKER_DUPLICATE_WINDOW_MS = 10_000;

export class ContentBlock {
  type: 'text' | 'thinking' | 'tool_use';
  content: string;
  id?: string;
  name?: string;
  input?: string;
  output?: string;
  complete: boolean;
  isOpen = false;

  constructor(init: {
    type: 'text' | 'thinking' | 'tool_use';
    content: string;
    id?: string;
    name?: string;
    input?: string;
    output?: string;
    complete: boolean;
  }) {
    this.type = init.type;
    this.content = init.content;
    this.id = init.id;
    this.name = init.name;
    this.input = init.input;
    this.output = init.output;
    this.complete = init.complete;
    makeAutoObservable(this, { type: false, id: false, name: false });
  }
}

export interface TurnResult {
  subtype: string;
  errorMessage?: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  numTurns: number;
  durationMs: number;
  modelUsage?: Record<string, { inputTokens: number; outputTokens: number; costUsd: number }>;
}

export interface SubagentState {
  taskId: string;
  description: string;
  status: 'running' | 'completed' | 'failed';
  lastProgress: string;
}

export type ConversationEntry =
  | { kind: 'blocks'; blocks: ContentBlock[]; model?: string; timestamp?: number }
  /** Divider above a user prompt: when that turn began. Derived for display. */
  | { kind: 'turn_started'; timestamp?: number }
  | { kind: 'result'; data: TurnResult; timestamp?: number }
  | { kind: 'user'; content: string; optimistic?: boolean; entryId?: string; timestamp?: number }
  | { kind: 'system'; subtype: string; model?: string; timestamp?: number }
  | { kind: 'error'; message: string; timestamp?: number }
  | { kind: 'compact'; label?: string; timestamp?: number };

function normalizeTimestamp(timestamp: number | string | undefined): number | undefined {
  if (timestamp == null) return undefined;
  if (typeof timestamp === 'number') return timestamp < 1e12 ? timestamp * 1000 : timestamp;
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function summarizeToolResult(result: string): string {
  const line = result.trim().split('\n').find(Boolean) ?? 'Done';
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

function displayUserContent(content: string): string {
  const stripped = stripInjectedCommands(content);
  if (stripped !== content) return stripped;
  return content.replace(/<skill name="([a-z0-9-]+)"[^>]*>[\s\S]*?<\/skill>/g, (_block, name: string) => `/${name}`);
}

function textFromToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content
    .map((block) => {
      if (typeof block !== 'object' || block === null) return '';
      const text = (block as { text?: unknown }).text;
      return typeof text === 'string' ? text : '';
    })
    .filter(Boolean)
    .join('\n');
}

export class MessageAccumulator {
  conversation: ConversationEntry[] = [];
  subagents = new Map<string, SubagentState>();
  private historyPendingResultTimestamp?: number;
  private historyTurnCount = 0;
  private toolBlocks = new Map<string, ContentBlock>();
  private renderedBlocks = new Map<string, ContentBlock>();
  private staleRenderedBlocks = new Map<string, ContentBlock>();

  constructor() {
    makeAutoObservable<
      this,
      'historyPendingResultTimestamp' | 'historyTurnCount' | 'toolBlocks' | 'renderedBlocks' | 'staleRenderedBlocks'
    >(this, {
      conversation: observable.shallow,
      subagents: observable,
      historyPendingResultTimestamp: false,
      historyTurnCount: false,
      toolBlocks: false,
      renderedBlocks: false,
      staleRenderedBlocks: false,
    });
  }

  handleMessage(msg: SdkMessage): ConversationEntry[] {
    const start = this.conversation.length;
    switch (msg.type) {
      case 'task_started':
        this.handleTaskStarted(msg);
        break;
      case 'task_progress':
        this.handleTaskProgress(msg);
        break;
      case 'task_notification':
        this.handleTaskNotification(msg);
        break;
      case 'system':
        if (msg.subtype === 'init') {
          this.conversation.push({
            kind: 'system',
            subtype: 'init',
            model: msg.model,
            timestamp: msg.timestamp ?? Date.now(),
          });
        } else if (msg.subtype === 'compact_boundary') {
          const label = msg.source === 'orchestrel-bgc' ? 'Background compaction applied' : undefined;
          this.conversation.push({ kind: 'compact', label, timestamp: msg.timestamp });
        } else if (msg.subtype === 'bgc_started') {
          this.conversation.push({ kind: 'compact', label: 'Background compaction started', timestamp: msg.timestamp });
        } else if (msg.subtype === 'bgc_failed') {
          this.conversation.push({
            kind: 'compact',
            label: msg.message ? `Background compaction failed: ${msg.message}` : 'Background compaction failed',
            timestamp: msg.timestamp,
          });
        } else if (msg.subtype === 'compact_started') {
          this.conversation.push({ kind: 'compact', label: 'Context compacting', timestamp: msg.timestamp });
        } else if (msg.subtype === 'compact_done') {
          this.conversation.push({ kind: 'compact', label: 'Context compacted', timestamp: msg.timestamp });
        }
        break;
      case 'error':
        this.conversation.push({ kind: 'error', message: msg.message, timestamp: msg.timestamp });
        break;
    }
    return this.conversation.slice(start);
  }

  addUserMessage(content: string, optimistic = false): void {
    this.conversation.push({ kind: 'user', content, optimistic, timestamp: optimistic ? Date.now() : undefined });
  }

  handleHistoryMessage(msg: HistoryMessage): void {
    switch (msg.type) {
      case 'user': {
        const timestamp = normalizeTimestamp(msg.timestamp);
        const separator = msg.uuid?.indexOf(':') ?? -1;
        const entryId = separator > 0 ? msg.uuid.slice(0, separator) : undefined;
        const { content } = msg.message;
        if (typeof content === 'string') {
          this.finalizePendingHistoryTurn();
          this.conversation.push({ kind: 'user', content: displayUserContent(content), entryId, timestamp });
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
              this.attachToolOutput(block.tool_use_id, textFromToolResultContent(block.content));
            }
          }
          const text = content
            .filter((b) => b.type === 'text')
            .map((b) => (b as { text?: string }).text ?? '')
            .join('\n');
          if (text) {
            this.finalizePendingHistoryTurn();
            this.conversation.push({ kind: 'user', content: displayUserContent(text), entryId, timestamp });
          }
        }
        break;
      }
      case 'assistant': {
        const assistantTimestamp = normalizeTimestamp(msg.timestamp);
        const blocks: ContentBlock[] = [];
        for (const [index, b] of msg.message.content.entries()) {
          if (b.type === 'tool_use') {
            const inp = b.input as Record<string, unknown> | undefined;
            if (!inp || Object.keys(inp).length === 0) continue;
          }
          const key = `${msg.uuid}:${index}`;
          const block =
            this.renderedBlocks.get(key) ??
            this.staleRenderedBlocks.get(key) ??
            new ContentBlock({ type: b.type, content: '', complete: true });
          this.staleRenderedBlocks.delete(key);
          this.renderedBlocks.set(key, block);
          block.type = b.type;
          block.content =
            b.type === 'tool_use' ? (b.name ?? '') : b.type === 'thinking' ? (b.thinking ?? '') : (b.text ?? '');
          block.id = b.type === 'tool_use' ? b.id : undefined;
          block.name = b.type === 'tool_use' ? b.name : undefined;
          block.input = b.type === 'tool_use' && b.input !== undefined ? JSON.stringify(b.input) : undefined;
          block.output = undefined;
          block.complete = true;
          if (block.type === 'tool_use' && block.id) this.toolBlocks.set(block.id, block);
          blocks.push(block);
        }
        if (blocks.length > 0) {
          this.backfillHistoryInitModel(msg.message.model);
          this.conversation.push({ kind: 'blocks', blocks, model: msg.message.model, timestamp: assistantTimestamp });
          if (assistantTimestamp != null) this.historyPendingResultTimestamp = assistantTimestamp;
        }
        break;
      }
      case 'system':
        if (msg.subtype === 'init') {
          this.finalizePendingHistoryTurn();
          this.conversation.push({
            kind: 'system',
            subtype: 'init',
            model: msg.model,
            timestamp: normalizeTimestamp(msg.timestamp),
          });
        } else if (msg.subtype === 'compact_boundary') {
          const timestamp = normalizeTimestamp(msg.timestamp);
          this.finalizePendingHistoryTurn();
          const label = msg.source === 'orchestrel-bgc' ? 'Background compaction applied' : undefined;
          this.conversation.push({ kind: 'compact', label, timestamp });
        } else if (msg.subtype === 'bgc_started') {
          this.finalizePendingHistoryTurn();
          this.conversation.push({
            kind: 'compact',
            label: 'Background compaction started',
            timestamp: normalizeTimestamp(msg.timestamp),
          });
        } else if (msg.subtype === 'bgc_failed') {
          this.finalizePendingHistoryTurn();
          this.conversation.push({
            kind: 'compact',
            label: msg.message ? `Background compaction failed: ${msg.message}` : 'Background compaction failed',
            timestamp: normalizeTimestamp(msg.timestamp),
          });
        } else if (msg.subtype === 'compact_started') {
          this.finalizePendingHistoryTurn();
          this.conversation.push({
            kind: 'compact',
            label: 'Context compacting',
            timestamp: normalizeTimestamp(msg.timestamp),
          });
        } else if (msg.subtype === 'compact_done') {
          this.finalizePendingHistoryTurn();
          this.conversation.push({
            kind: 'compact',
            label: 'Context compacted',
            timestamp: normalizeTimestamp(msg.timestamp),
          });
        }
        break;
    }
  }

  private attachToolOutput(toolUseId: string, output: string): void {
    const block = this.toolBlocks.get(toolUseId);
    if (block) block.output = output;
  }

  private handleTaskStarted(msg: SdkTaskStarted): void {
    this.subagents.set(msg.task_id, {
      taskId: msg.task_id,
      description: msg.description,
      status: 'running',
      lastProgress: '',
    });
  }

  private handleTaskProgress(msg: SdkTaskProgress): void {
    const sub = this.subagents.get(msg.task_id);
    if (sub) sub.lastProgress = msg.data;
  }

  private handleTaskNotification(msg: SdkTaskNotification): void {
    const sub = this.subagents.get(msg.task_id);
    if (sub) {
      sub.status = msg.status;
      if (msg.result) sub.lastProgress = summarizeToolResult(msg.result);
      setTimeout(() => this.subagents.delete(msg.task_id), 2000);
    }
  }

  flushHistory(): void {
    this.finalizePendingHistoryTurn();
  }

  clearSubagents(): void {
    this.subagents.clear();
  }

  private finalizePendingHistoryTurn(): void {
    if (this.historyPendingResultTimestamp == null) return;
    this.historyTurnCount += 1;
    this.conversation.push({
      kind: 'result',
      timestamp: this.historyPendingResultTimestamp,
      data: {
        subtype: 'success',
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        numTurns: this.historyTurnCount,
        durationMs: 0,
      },
    });
    this.historyPendingResultTimestamp = undefined;
  }

  private backfillHistoryInitModel(model: string | undefined): void {
    if (!model) return;
    const initEntry = this.conversation.find(
      (entry): entry is Extract<ConversationEntry, { kind: 'system' }> =>
        entry.kind === 'system' && entry.subtype === 'init',
    );
    if (initEntry && !initEntry.model) initEntry.model = model;
  }

  clear(): void {
    this.conversation = [];
    this.toolBlocks.clear();
    this.clearSubagents();
    this.historyPendingResultTimestamp = undefined;
    this.historyTurnCount = 0;
    this.staleRenderedBlocks = this.renderedBlocks;
    this.renderedBlocks = new Map();
  }

  appendEntries(entries: ConversationEntry[]): void {
    for (const entry of entries) {
      const duplicate = this.conversation.some((existing) => {
        if (existing.kind !== entry.kind) return false;
        if (existing.kind === 'compact' && entry.kind === 'compact') {
          if (existing.label !== entry.label) return false;
          if (existing.timestamp == null || entry.timestamp == null) return existing.timestamp === entry.timestamp;
          return Math.abs(existing.timestamp - entry.timestamp) <= COMPACT_MARKER_DUPLICATE_WINDOW_MS;
        }
        if (existing.timestamp !== entry.timestamp) return false;
        if (existing.kind === 'error' && entry.kind === 'error') return existing.message === entry.message;
        return existing.kind === 'system' && entry.kind === 'system' && existing.subtype === entry.subtype;
      });
      if (duplicate) continue;
      const timestamp = entry.timestamp;
      const at =
        timestamp == null
          ? -1
          : this.conversation.findIndex((existing) => existing.timestamp != null && existing.timestamp > timestamp);
      if (at < 0) this.conversation.push(entry);
      else this.conversation.splice(at, 0, entry);
    }
  }

  trimTo(rows: number): void {
    if (this.conversation.length <= rows) return;
    this.conversation = this.conversation.slice(0, rows);
    this.historyPendingResultTimestamp = undefined;
    this.historyTurnCount = 0;
  }
}
