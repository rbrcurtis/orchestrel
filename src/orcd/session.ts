/* oxlint-disable orchestrel/log-before-early-return -- session lifecycle guards intentionally return existing state without noisy per-event logs */
import { randomUUID } from 'crypto';
import { AsyncTaskTracker, extractSubagentCompletions, extractSubagentLaunches } from './async-task-tracker';
import { getContextUsageFromPiEvent, mapPiEventToOrcdPayload, mapSubagentExecEvent } from './pi-events';
import { createPiRuntimeSession, type PiRuntimeSession } from './pi-runtime';
import { hasEnabledScheduledJobs } from '../shared/scheduled-jobs';
import { RingBuffer } from './ring-buffer';
import type { CompactionResult } from '@earendil-works/pi-coding-agent';
import type { ProviderConfig } from './config';
import type { SessionState } from './types';
import type {
  ContextUsageMessage,
  SessionErrorMessage,
  SessionExitMessage,
  SessionIdUpdateMessage,
  SessionResultMessage,
  StreamEventMessage,
  TurnCompleteMessage,
} from '../shared/orcd-protocol';
import type { TaskNotificationEvent, TaskProgressEvent, TaskStartedEvent } from './async-task-tracker';
import type { TranscriptCursor } from '../shared/transcript-sync';
import type { OrcdAuthor, RewindTarget } from '../shared/orcd-protocol';

/**
 * Provider error texts that mean "this request did not fit the model's window". They differ
 * per backend (vLLM names the window and the prompt size, llama.cpp and the hosted APIs word
 * it their own way), so match the shared phrasings the local engines emit. Pi has its own
 * copy of these patterns for its overflow recovery; orcd needs them because Pi's recovery
 * re-clamps to the same overshoot and gives up, leaving the run errored.
 */
const CONTEXT_OVERFLOW_PATTERN =
  /maximum context length|reduce the length of the (?:input prompt|messages)|input is too long|exceeds the context window|prompt (?:is )?too long|context[_ ]length[_ ]exceeded|exceeds the available context size/i;

/**
 * Prompt size quoted by an overflow error, when the backend names it (vLLM: "your prompt
 * contains at least 180656 input tokens"). A request that overflows reports no usage, so
 * this is the only measurement of the live context the session can get — it keeps the
 * forced compaction's `tokensBefore` and the threshold check honest.
 */
function overflowPromptTokens(error: string): number | null {
  const match = /prompt contains at least (\d+)|(\d+)\s+input tokens/i.exec(error);
  const tokens = Number(match?.[1] ?? match?.[2]);
  return Number.isFinite(tokens) && tokens > 0 ? tokens : null;
}

/** How long the agent must stay non-streaming before a resolved run is allowed to finalize. */
export const QUIET_MS = 2000;
/** Upper bound on that wait, so a wedged agent cannot hold the session open forever. */
export const QUIET_MAX_MS = 120_000;
const QUIET_POLL_MS = 100;
/**
 * Share of the context window at which a `length` stop counts as window exhaustion rather
 * than an ordinary output budget. Card 3711 died at 0.99 with `max_tokens` clamped to 2091
 * and then 1, so anything close to full has to be treated as exhaustion.
 */
const WINDOW_EXHAUSTION_RATIO = 0.9;

/**
 * Wait until the agent has been genuinely quiet for `quietMs`, not merely until the awaited
 * prompt() resolved.
 *
 * prompt() resolves when the turn loop settles, but Pi extensions can queue a follow-up turn from
 * a turn_end hook (`sendMessage(..., { triggerTurn: true })`) — the narration nudge does exactly
 * that. orcd used to finalize on the settle, unsubscribe, and report session_exit 'completed' while
 * Pi was still running: session 7f454d78 (card 3711, 2026-11-01) exited at 14:19:46 and then
 * rebuilt a jar, restarted the game server and issued four more tool calls in turns that reached
 * nobody, because the card had already been marked finished. Poll instead of sleeping once: a
 * follow-up turn starts within milliseconds of the settle, so any streaming observation restarts
 * the quiet window.
 *
 * Returns true when quiet was observed, false when `maxMs` elapsed with the agent still streaming.
 */
export async function waitForQuiet(
  isStreaming: () => boolean,
  {
    quietMs = QUIET_MS,
    maxMs = QUIET_MAX_MS,
    pollMs = QUIET_POLL_MS,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
  }: {
    quietMs?: number;
    maxMs?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<boolean> {
  const deadline = now() + maxMs;
  let quietSince = now();
  let streaming = isStreaming();
  while (streaming || now() - quietSince < quietMs) {
    if (now() >= deadline) return false;
    await sleep(pollMs);
    streaming = isStreaming();
    if (streaming) quietSince = now();
  }
  return true;
}

export type SessionEventCallback = (
  msg:
    | StreamEventMessage
    | SessionResultMessage
    | TurnCompleteMessage
    | SessionErrorMessage
    | SessionExitMessage
    | ContextUsageMessage
    | SessionIdUpdateMessage,
) => void;

export class OrcdSession {
  readonly id: string;
  state: SessionState = 'running';
  readonly cwd: string;
  model: string;
  provider: string;
  readonly contextWindow: number | undefined;
  summarizeThreshold: number;
  providerConfig: ProviderConfig | undefined;
  /** All orcd providers, so a live model switch can register the target provider's Pi runtime. */
  readonly providers: Record<string, ProviderConfig> | undefined;
  /** A model switch requested mid-turn; applied at the next run start (Pi cannot switch mid-stream). */
  private pendingModel: { provider: string; model: string; providerConfig: ProviderConfig } | null = null;
  readonly buffer: RingBuffer<unknown>;

  /** Highest context token count reported since the last compaction spliced the transcript. */
  lastContextTokens = 0;
  lastContextWindow = 0;
  private contextEpoch = 0;

  private readonly asyncTasks = new AsyncTaskTracker();
  private readonly lastSubagentProgress = new Map<string, string>();
  private readonly beforeExitHooks: Array<() => Promise<void>> = [];
  private readonly asyncTaskPollMs: number;
  private readonly scheduledJobPollMs: number;
  /** The acting user's preference file body. Handed to Pi as an appended
   * system-prompt section, so it holds for the whole session. */
  private readonly prefs: string | undefined;

  private piSession: PiRuntimeSession | null = null;
  private disposePromise: Promise<void> | null = null;
  private disposed = false;
  private initEmitted = false;
  private running = false;
  private skipBeforeExitHooks = false;
  private runEpoch = 0;
  private exitFinalized = false;
  private runError: string | null = null;
  private lastStopReason: string | null = null;
  private windowExhausted = false;
  compactedThisRun = false;
  private readonly turnEndHooks: Array<() => void> = [];
  /**
   * An overflow error held back from the UI while its run-end compaction is in flight.
   * Set only for requests that did not fit the window: those are recoverable, and the
   * card should see the standard compaction line instead of an error the agent then
   * worked around. Re-emitted if no splice lands (nothing to compact, summarizer
   * failure, retry cap).
   */
  private suppressedOverflowError: string | null = null;
  private currentUnsubscribe: (() => void) | null = null;
  private readonly cancelGraceMs: number;
  private subscribers = new Set<SessionEventCallback>();
  private fullCompacting = false;
  private onFork: ((oldId: string, newId: string) => void) | undefined;
  private forkedTo: string | undefined;

  constructor(opts: {
    cwd: string;
    model: string;
    provider: string;
    bufferSize?: number;
    sessionId?: string;
    contextWindow?: number;
    summarizeThreshold?: number;
    providerConfig?: ProviderConfig;
    providers?: Record<string, ProviderConfig>;
    onFork?: (oldId: string, newId: string) => void;
    prefs?: string;
    asyncTaskPollMsForTesting?: number;
    scheduledJobPollMsForTesting?: number;
    cancelGraceMsForTesting?: number;
  }) {
    this.id = opts.sessionId ?? randomUUID();
    this.cwd = opts.cwd;
    this.model = opts.model;
    this.provider = opts.provider;
    this.contextWindow = opts.contextWindow;
    this.summarizeThreshold = opts.summarizeThreshold ?? 0;
    this.providerConfig = opts.providerConfig;
    this.providers = opts.providers;
    this.prefs = opts.prefs;
    this.buffer = new RingBuffer(opts.bufferSize ?? 1000);
    this.onFork = opts.onFork;
    this.asyncTaskPollMs = opts.asyncTaskPollMsForTesting ?? 1000;
    this.scheduledJobPollMs = opts.scheduledJobPollMsForTesting ?? 15_000;
    this.cancelGraceMs = opts.cancelGraceMsForTesting ?? 4000;
  }

  onBeforeExit(cb: () => Promise<void>): void {
    this.beforeExitHooks.push(cb);
  }

  /**
   * Run `cb` at every Pi turn boundary: after the turn's assistant message and all of its
   * tool results are appended, and before the next request goes out. No request is in
   * flight there, which is what makes it a safe moment to splice a prepared compaction
   * into a session that never goes idle.
   */
  onTurnEnd(cb: () => void): void {
    this.turnEndHooks.push(cb);
  }

  /**
   * True when the last run stopped on the output cap because the window was already full.
   * A `length` stop is normally just a token budget, so it only counts as exhaustion when
   * the live context is at the window's edge; the flag is latched at run end because a
   * splice that lands afterwards resets `lastContextTokens` to 0.
   */
  endedOnWindowExhaustion(): boolean {
    return !this.running && this.windowExhausted;
  }

  private async runBeforeExitHooks(): Promise<void> {
    if (this.skipBeforeExitHooks) {
      this.skipBeforeExitHooks = false;
      return;
    }
    for (const cb of this.beforeExitHooks) await cb();
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
  }

  private emitSyntheticTaskEvent(event: TaskStartedEvent | TaskProgressEvent | TaskNotificationEvent): void {
    const msg: StreamEventMessage = {
      type: 'stream_event',
      sessionId: this.id,
      eventIndex: this.buffer.push(event),
      event,
    };
    for (const cb of this.subscribers) cb(msg);
  }

  private recordAsyncAgentLaunches(event: unknown): void {
    for (const launch of extractSubagentLaunches(event)) {
      const started = this.asyncTasks.recordLaunch(launch);
      if (started) this.emitSyntheticTaskEvent(started);
    }
  }

  /**
   * Turn the pi-subagents extension's `Agent` tool_execution_* events into the
   * subagent line-item lifecycle the UI renders (task_started/progress/notification).
   * Progress frames are deduped on the activity text so spinner-only ticks don't
   * flood the stream.
   */
  private recordPiSubagentEvent(event: unknown): void {
    const taskEvent = mapSubagentExecEvent(event);
    if (!taskEvent) return;

    if (taskEvent.type === 'task_progress') {
      if (this.lastSubagentProgress.get(taskEvent.task_id) === taskEvent.data) return;
      this.lastSubagentProgress.set(taskEvent.task_id, taskEvent.data);
    } else if (taskEvent.type === 'task_notification') {
      this.lastSubagentProgress.delete(taskEvent.task_id);
    }

    this.emitSyntheticTaskEvent(taskEvent);
  }

  private recordAsyncTaskNotification(event: unknown): void {
    for (const completion of extractSubagentCompletions(event)) {
      const taskEvent = this.asyncTasks.recordNotification(completion);
      if (taskEvent) this.emitSyntheticTaskEvent(taskEvent);
    }
  }

  private async waitForAsyncTasks(): Promise<void> {
    while (this.state !== 'stopped' && this.state !== 'errored') {
      if (this.asyncTasks.hasPending()) {
        await new Promise((resolve) => setTimeout(resolve, this.asyncTaskPollMs));
        continue;
      }
      if (this.piSession?.isStreaming()) {
        await this.piSession.waitForIdle();
        continue;
      }
      break;
    }
  }

  private async waitForScheduledJobs(): Promise<void> {
    while (this.state !== 'stopped' && hasEnabledScheduledJobs(this.cwd)) {
      await new Promise((resolve) => setTimeout(resolve, this.scheduledJobPollMs));
    }
  }

  subscribe(cb: SessionEventCallback): void {
    this.subscribers.add(cb);
  }

  unsubscribe(cb: SessionEventCallback): void {
    this.subscribers.delete(cb);
  }

  /**
   * Replay buffered events to a subscriber (for reconnection).
   */
  replay(afterEventIndex: number | undefined, cb: SessionEventCallback): void {
    const events = this.buffer.since(afterEventIndex ?? -1);
    for (const { index, item } of events) {
      cb({
        type: 'stream_event',
        sessionId: this.id,
        eventIndex: index,
        event: item,
      });
    }
  }

  private async getOrCreatePiSession(effort: string | undefined): Promise<PiRuntimeSession> {
    if (this.disposed) throw new Error(`session ${this.id.slice(0, 8)} disposed`);
    if (this.piSession) return this.piSession;

    const session = await createPiRuntimeSession({
      cwd: this.cwd,
      providerId: this.provider,
      modelId: this.model,
      sessionId: this.id,
      effort,
      provider: this.providerConfig,
      providers: this.providers,
      prefs: this.prefs,
    });
    this.piSession = session;

    if (session.id !== this.id && session.id !== this.forkedTo) {
      this.forkedTo = session.id;
      this.onFork?.(this.id, session.id);
      const upd: SessionIdUpdateMessage = {
        type: 'session_id_update',
        sessionId: this.id,
        newSessionId: session.id,
      };
      for (const cb of this.subscribers) cb(upd);
      console.log(`[orcd:${this.id.slice(0, 8)}] pi session id: ${this.id.slice(0, 8)} → ${session.id.slice(0, 8)}`);
    }

    return session;
  }

  /** Context window for the active model — Pi usage events don't carry one. */
  private resolveContextWindow(): number | undefined {
    const fromConfig = this.providerConfig?.models[this.model]?.contextWindow;
    if (fromConfig && fromConfig > 0) return fromConfig;
    return this.contextWindow && this.contextWindow > 0 ? this.contextWindow : undefined;
  }

  getTranscriptSnapshot() {
    return this.piSession?.getTranscriptSnapshot() ?? null;
  }

  replayTranscript(cursor: TranscriptCursor | undefined) {
    return this.piSession?.replayTranscript(cursor);
  }

  private recordTurnStopReason(message: unknown): void {
    if (!this.isRecord(message) || message.role !== 'assistant') return;
    if (typeof message.stopReason === 'string') {
      this.lastStopReason = message.stopReason;
      this.windowExhausted =
        message.stopReason === 'length' && this.contextSaturation() >= WINDOW_EXHAUSTION_RATIO;
    }
  }

  private contextSaturation(): number {
    const window = this.lastContextWindow || this.resolveContextWindow() || 0;
    if (window <= 0) return 0;
    return this.lastContextTokens / window;
  }

  private emitMappedPiEvent(event: unknown): void {
    const contextEpoch = this.contextEpoch;
    const stopReason =
      this.isRecord(event) && this.isRecord(event.message) && typeof event.message.stopReason === 'string'
        ? event.message.stopReason
        : null;
    if (this.isRecord(event) && event.type === 'turn_end') {
      this.recordTurnStopReason(event.message);
      if (stopReason !== 'error' && stopReason !== 'aborted') {
        for (const cb of this.turnEndHooks) cb();
      }
    }
    if (this.isRecord(event) && event.type === 'compaction_start') {
      if (event.reason === 'manual') this.emitCompactStarted();
      else this.emitBgcStarted();
      return;
    }
    if (this.isRecord(event) && event.type === 'compaction_end') {
      if (event.reason === 'manual') this.emitCompactDone();
      else this.emitCompactBoundary();
      return;
    }
    const usage = getContextUsageFromPiEvent(event, this.resolveContextWindow());
    const payload = mapPiEventToOrcdPayload(event);
    const eventIndex = this.buffer.push(payload);

    const payloadType = this.isRecord(payload) && typeof payload.type === 'string' ? payload.type : 'unknown';
    if (process.env.ORCD_LOG_EVENTS === '1') {
      console.log(`[orcd:${this.id.slice(0, 8)}] ${JSON.stringify(payload)}`);
    } else {
      console.log(`[orcd:${this.id.slice(0, 8)}] event ${payloadType}`);
    }
    this.recordAsyncAgentLaunches(event);
    this.recordAsyncTaskNotification(event);
    this.recordPiSubagentEvent(event);

    if (this.isRecord(payload) && payload.type === 'result') {
      const msg: SessionResultMessage = {
        type: 'result',
        sessionId: this.id,
        eventIndex,
        result: payload,
      };
      for (const cb of this.subscribers) cb(msg);

      if (payload.subtype === 'error_during_execution') {
        this.runError =
          typeof payload.errorMessage === 'string' && payload.errorMessage.trim()
            ? payload.errorMessage
            : 'Turn failed';
      }

      const turnMsg: TurnCompleteMessage = {
        type: 'turn_complete',
        sessionId: this.id,
        eventIndex,
        hasPendingAsyncTasks: this.asyncTasks.hasPending(),
      };
      for (const cb of this.subscribers) cb(turnMsg);
    } else {
      const msg: StreamEventMessage = {
        type: 'stream_event',
        sessionId: this.id,
        eventIndex,
        event: payload,
      };
      for (const cb of this.subscribers) cb(msg);
    }

    if (!usage || this.contextEpoch !== contextEpoch) return;

    const carriedTokens = usage.contextWindow === this.lastContextWindow ? this.lastContextTokens : 0;
    this.lastContextTokens = Math.max(carriedTokens, usage.contextTokens);
    this.lastContextWindow = usage.contextWindow;
    const msg: ContextUsageMessage = {
      type: 'context_usage',
      sessionId: this.id,
      contextTokens: this.lastContextTokens,
      contextWindow: this.lastContextWindow,
    };
    for (const cb of this.subscribers) cb(msg);
  }

  /**
   * Start or resume a session.
   */
  async run(opts: { prompt: string; resume?: boolean; effort?: string; author?: OrcdAuthor }): Promise<void> {
    const log = (msg: string) => console.log(`[orcd:${this.id.slice(0, 8)}] ${msg}`);

    if (this.running) {
      if (!opts.prompt.trim()) {
        log('session running; ignoring empty overlapping prompt');
      } else if (this.piSession) {
        log('session running; queueing overlapping prompt as followUp');
        if (opts.effort) await this.piSession.setEffort(opts.effort);
        await this.piSession.prompt(opts.prompt, { streamingBehavior: 'followUp', author: opts.author });
      } else {
        log('session running but no pi session yet; dropping overlapping prompt');
      }
      return;
    }

    this.running = true;
    const epoch = ++this.runEpoch;
    this.exitFinalized = false;
    this.runError = null;
    this.suppressedOverflowError = null;
    this.lastStopReason = null;
    this.windowExhausted = false;
    this.compactedThisRun = false;
    try {
      const session = await this.getOrCreatePiSession(opts.effort);
      if (opts.effort) await session.setEffort(opts.effort);
      await this.applyPendingModel(session);
      if (!this.initEmitted) {
        this.initEmitted = true;
        this.emitSessionInit();
      }
      const unsubscribe = session.subscribe((event) => {
        if (this.state !== 'stopped') this.emitMappedPiEvent(event);
      });
      this.currentUnsubscribe = () => {
        if (session === this.piSession) unsubscribe();
      };

      log(`started (resume=${!!opts.resume}, model=${this.model})`);
      if (opts.prompt.trim()) {
        const promptOpts = opts.resume
          ? { streamingBehavior: 'followUp' as const, author: opts.author }
          : opts.author
            ? { author: opts.author }
            : undefined;
        await session.prompt(opts.prompt, promptOpts);
      } else {
        log('empty prompt; session resumed without running a turn');
      }

      if (this.state !== 'stopped' && this.state !== 'errored' && this.piSession) {
        const pi = this.piSession;
        const quiet = await waitForQuiet(() => pi.isStreaming());
        if (!quiet) {
          log('agent still streaming after the quiet window; finalizing anyway');
        } else {
          log('agent quiet; run complete');
        }
      }

      if (this.state !== 'stopped' && this.runError) {
        this.state = 'errored';
        if (CONTEXT_OVERFLOW_PATTERN.test(this.runError)) {
          this.suppressedOverflowError = this.runError;
          this.lastContextTokens = overflowPromptTokens(this.runError) ?? this.lastContextTokens;
          log(`context overflowed at ${this.lastContextTokens} tokens; compacting instead of failing the turn`);
        } else {
          log(`error: ${this.runError}`);
          const errMsg: SessionErrorMessage = {
            type: 'error',
            sessionId: this.id,
            error: this.runError,
          };
          for (const cb of this.subscribers) cb(errMsg);
        }
      }

      if (
        this.state !== 'stopped' &&
        this.state !== 'errored' &&
        (this.asyncTasks.hasPending() || this.piSession?.isStreaming())
      ) {
        log('waiting for background work to settle before session_exit');
        await this.waitForAsyncTasks();
      }

      if (this.state !== 'stopped' && this.state !== 'errored' && hasEnabledScheduledJobs(this.cwd)) {
        log('enabled scheduled jobs present; staying alive until they fire');
        await this.waitForScheduledJobs();
      }

      if (this.state !== 'stopped' && this.state !== 'errored') {
        this.state = 'completed';
      }
      log(`exited (state=${this.state})`);
    } catch (err) {
      log(`caught error in run loop: ${err instanceof Error ? err.message : err}`);
      const errStr = String(err);
      if (errStr.includes('abort') || errStr.includes('AbortError')) {
        this.state = 'stopped';
        log('stopped');
      } else {
        this.state = 'errored';
        if (CONTEXT_OVERFLOW_PATTERN.test(errStr)) {
          this.runError = errStr;
          this.suppressedOverflowError = errStr;
          this.lastContextTokens = overflowPromptTokens(errStr) ?? this.lastContextTokens;
          log(`context overflowed at ${this.lastContextTokens} tokens; compacting instead of failing the turn`);
        } else {
          log(`error: ${errStr}`);
          const msg: SessionErrorMessage = {
            type: 'error',
            sessionId: this.id,
            error: errStr,
          };
          for (const cb of this.subscribers) cb(msg);
        }
      }
    } finally {
      await this.finalizeExit(epoch);
    }
  }

  /**
   * Re-instantiate the session WITHOUT running a turn, purely to re-arm the
   * in-process pi-subagents scheduler (its timer lives only in orcd memory and
   * is lost on restart). Binding extensions arms enabled jobs; we then hold the
   * session open via waitForScheduledJobs so the card stays parked and isActive
   * stays true until the job fires. No prompt, no model call. No-op if a turn is
   * already live (the scheduler is already armed).
   */
  async warm(): Promise<void> {
    if (this.running) {
      console.log(`[orcd:${this.id.slice(0, 8)}] warm: session already active, skipping`);
      return;
    }
    this.running = true;
    const epoch = ++this.runEpoch;
    this.exitFinalized = false;
    this.lastStopReason = null;
    this.windowExhausted = false;
    this.compactedThisRun = false;
    const log = (msg: string) => console.log(`[orcd:${this.id.slice(0, 8)}] ${msg}`);
    try {
      const session = await this.getOrCreatePiSession(undefined);
      if (!this.initEmitted) {
        this.initEmitted = true;
        this.emitSessionInit();
      }
      const unsubscribe = session.subscribe((event) => {
        if (this.state !== 'stopped') this.emitMappedPiEvent(event);
      });
      this.currentUnsubscribe = () => {
        if (session === this.piSession) unsubscribe();
      };

      log(`warmed (model=${this.model}); holding for scheduled jobs`);
      if (this.state !== 'stopped' && hasEnabledScheduledJobs(this.cwd)) {
        await this.waitForScheduledJobs();
      }
      if (this.state !== 'stopped') this.state = 'completed';
      log(`warm exited (state=${this.state})`);
    } catch (err) {
      log(`warm error: ${err instanceof Error ? err.message : String(err)}`);
      this.state = 'errored';
      const msg: SessionErrorMessage = { type: 'error', sessionId: this.id, error: String(err) };
      for (const cb of this.subscribers) cb(msg);
    } finally {
      await this.finalizeExit(epoch);
    }
  }

  /**
   * Emit session_exit and tear down the run's subscription — exactly once per
   * run() invocation. Called from run()'s finally on natural completion AND from
   * cancel() when abort() can't unwind a wedged turn (e.g. a tool blocked on a
   * native read that won't observe the abort signal). Idempotent and epoch-
   * guarded: a stale call from an abandoned run can't fire session_exit for, or
   * detach the subscription of, a newer resumed turn.
   */
  private async finalizeExit(epoch: number): Promise<void> {
    if (epoch !== this.runEpoch || this.exitFinalized) return;
    this.exitFinalized = true;
    this.running = false;
    this.windowExhausted =
      this.windowExhausted ||
      (this.lastStopReason === 'length' && this.contextSaturation() >= WINDOW_EXHAUSTION_RATIO);
    if (this.windowExhausted) {
      console.log(
        `[orcd:${this.id.slice(0, 8)}] run stopped on the output cap at ${this.contextSaturation().toFixed(2)} of the window; treating it as exhaustion`,
      );
    }
    await this.runBeforeExitHooks();
    const exitMsg: SessionExitMessage = {
      type: 'session_exit',
      sessionId: this.id,
      state: this.state as 'completed' | 'errored' | 'stopped',
    };
    for (const cb of this.subscribers) cb(exitMsg);
    this.currentUnsubscribe?.();
    this.currentUnsubscribe = null;
  }

  /**
   * Send a follow-up message (resume into existing session).
   */
  async sendMessage(prompt: string, effort?: string, author?: OrcdAuthor): Promise<void> {
    if (!this.running) this.state = 'running';
    await this.run({ prompt, resume: true, effort, author });
  }

  /**
   * Change thinking budget mid-session.
   */
  async setEffort(effort: string): Promise<void> {
    if (!this.piSession) {
      console.log(`[orcd:${this.id.slice(0, 8)}] setEffort(${effort}): no active pi session, skipping`);
      return;
    }
    await this.piSession.setEffort(effort);
    console.log(`[orcd:${this.id.slice(0, 8)}] effort → ${effort}`);
  }

  /**
   * Switch the provider/model a resident session runs. Applied immediately when
   * the session is idle or has no live runtime yet; deferred to the next run
   * start when a turn is streaming, because Pi writes the model_change into the
   * session tree and must not do that mid-turn. Same-conversation switch: Pi
   * appends a model_change entry and keeps the transcript.
   */
  async setModel(provider: string, model: string, providerConfig: ProviderConfig): Promise<void> {
    if (provider === this.provider && model === this.model) return;
    const old = `${this.provider}/${this.model}`;
    if (!this.piSession) {
      this.provider = provider;
      this.model = model;
      this.providerConfig = providerConfig;
      console.log(`[orcd:${this.id.slice(0, 8)}] model ${old} → ${provider}/${model} (no runtime yet)`);
      return;
    }
    if (this.running) {
      this.pendingModel = { provider, model, providerConfig };
      console.log(`[orcd:${this.id.slice(0, 8)}] model ${old} → ${provider}/${model} deferred to run end`);
      return;
    }
    await this.piSession.setModel(provider, model);
    this.provider = provider;
    this.model = model;
    this.providerConfig = providerConfig;
    console.log(`[orcd:${this.id.slice(0, 8)}] model ${old} → ${provider}/${model}`);
  }

  /** Apply a deferred model switch at the start of a fresh run. */
  private async applyPendingModel(session: PiRuntimeSession): Promise<void> {
    const pending = this.pendingModel;
    if (!pending) return;
    this.pendingModel = null;
    const old = `${this.provider}/${this.model}`;
    await session.setModel(pending.provider, pending.model);
    this.provider = pending.provider;
    this.model = pending.model;
    this.providerConfig = pending.providerConfig;
    console.log(`[orcd:${this.id.slice(0, 8)}] model ${old} → ${pending.provider}/${pending.model} (deferred apply)`);
  }

  setSummarizeThreshold(threshold: number): void {
    this.summarizeThreshold = threshold;
    console.log(`[orcd:${this.id.slice(0, 8)}] summarize threshold → ${threshold}`);
  }

  /**
   * Cancel the running turn without disposing its reusable Pi runtime.
   */
  async cancel(): Promise<void> {
    this.state = 'stopped';
    const epoch = this.runEpoch;
    if (this.piSession) {
      await this.piSession.abort();
    }
    const step = 50;
    for (let waited = 0; this.running && epoch === this.runEpoch && waited < this.cancelGraceMs; waited += step) {
      await new Promise((resolve) => setTimeout(resolve, step));
    }
    if (this.running && epoch === this.runEpoch) {
      console.log(`[orcd:${this.id.slice(0, 8)}] cancel: run loop wedged after abort; forcing session_exit`);
      await this.finalizeExit(epoch);
    }
  }

  async rewindLastUser(target: RewindTarget): Promise<void> {
    if (this.running) {
      this.skipBeforeExitHooks = true;
      await this.cancel();
    }
    if (this.piSession) {
      if (!this.piSession.rewindLastUser(target) && !target.initial) {
        throw new Error('user message not found in session history');
      }
    } else {
      const { rewindPiSessionLastUser } = await import('../lib/pi-session-history');
      const rewound = await rewindPiSessionLastUser(this.id, this.cwd, target);
      if (!rewound && !target.initial) throw new Error('user message not found in session history');
    }
    this.contextEpoch += 1;
    this.lastContextTokens = 0;
    this.windowExhausted = false;
    this.lastStopReason = null;
    this.compactedThisRun = false;
  }

  /** Shut down extensions and permanently release this session's runtime. */
  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = (async () => {
      this.disposed = true;
      await this.cancel();
      this.currentUnsubscribe?.();
      this.currentUnsubscribe = null;
      const piSession = this.piSession;
      this.piSession = null;
      if (piSession) await piSession.dispose();
      this.subscribers.clear();
    })();
    return this.disposePromise;
  }

  /** True when no turn is currently streaming — safe to splice a compaction. */
  isIdle(): boolean {
    return !this.running;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /** True when the live context is at or past this session's summarize threshold. */
  needsCompaction(): boolean {
    const window = this.lastContextWindow || this.resolveContextWindow();
    if (this.summarizeThreshold <= 0 || !window || window <= 0) return false;
    return this.lastContextTokens / window >= this.summarizeThreshold;
  }

  /**
   * True when the last run failed because the request did not fit the model's window.
   *
   * An overflowed request reports no usage, so `lastContextTokens` still holds the size of
   * the last *successful* request — often below the summarize threshold even though the live
   * context is over it. The threshold check therefore cannot see this failure, and the run
   * ends errored with the conversation still too big; the caller has to compact on the error
   * itself rather than on the usage.
   */
  needsOverflowCompaction(): boolean {
    if (this.endedOnWindowExhaustion()) return true;
    return this.state === 'errored' && this.runError !== null && CONTEXT_OVERFLOW_PATTERN.test(this.runError);
  }

  /**
   * Re-emit an overflow error that recovery could not handle. No-op when nothing was
   * suppressed, so callers can invoke it unconditionally after a compaction attempt.
   */
  emitSuppressedOverflowError(): void {
    const message = this.suppressedOverflowError;
    if (!message) return;
    this.suppressedOverflowError = null;
    console.log(`[orcd:${this.id.slice(0, 8)}] recovery could not compact; surfacing the overflow error`);
    const msg: SessionErrorMessage = { type: 'error', sessionId: this.id, error: message };
    for (const cb of this.subscribers) cb(msg);
  }

  /** Run an out-of-band BGC summary. Parallel-safe; null = nothing to compact. */
  async prepareBgCompaction(signal: AbortSignal, onStart?: () => void): Promise<CompactionResult | null> {
    const session = await this.getOrCreatePiSession(undefined);
    return session.prepareBgCompaction(this.lastContextTokens, signal, onStart);
  }

  /** Splice a prepared BGC compaction into the session tree. Call only when idle. */
  applyBgCompaction(result: CompactionResult): boolean {
    if (!this.piSession) return false;
    const applied = this.piSession.applyBgCompaction(result);
    if (!applied) return false;
    this.emitCompactBoundary();
    return true;
  }

  /**
   * Broadcast a synthetic compact_boundary stream_event so downstream
   * listeners can reset contextTokens immediately.
   */
  emitCompactBoundary(): void {
    this.emitSyntheticSystemEvent('compact_boundary');
    this.forgetContextSize();
  }

  emitBgcStarted(): void {
    this.emitSyntheticSystemEvent('bgc_started');
  }

  /**
   * Marks that an errored run is being resumed by the automated BGC continue. The BE
   * received session_exit for the errored run (which untracked the session and parked
   * the card in review), so this tells it to re-track the session and move the card
   * back to running.
   */
  emitAutoContinue(): void {
    this.emitSyntheticSystemEvent('auto_continue');
  }

  /**
   * Terminal marker for a BGC attempt that announced itself and then produced no splice
   * (summarization failed, or the prepared cut was superseded). Downstream holds a
   * "compacting" state from bgc_started until compact_boundary, so a failure needs its own
   * event or the card looks like it is still compacting, forever.
   */
  emitBgcFailed(reason: string): void {
    this.emitSyntheticSystemEvent('bgc_failed', 'orchestrel-bgc', reason);
  }

  /** Foreground full-compaction (`/compact`) lifecycle — distinct from BGC so the
   *  UI shows a "Compacting" marker and returns the session to idle on done.
   *  Idempotent: runFullCompaction emits these explicitly (a manual `/compact`
   *  runs session.compact() outside a run(), so no Pi event subscription is
   *  attached to map compaction_start/end), but an active-run subscription may
   *  ALSO map Pi's manual compaction events — dedup so the UI sees one pair. */
  emitCompactStarted(): void {
    if (this.fullCompacting) return;
    this.fullCompacting = true;
    this.emitSyntheticSystemEvent('compact_started', 'orchestrel-compact');
  }

  emitCompactDone(): void {
    if (!this.fullCompacting) return;
    this.fullCompacting = false;
    this.emitSyntheticSystemEvent('compact_done', 'orchestrel-compact');
    this.forgetContextSize();
  }

  /**
   * A spliced compaction makes every token count seen so far describing nothing: the
   * transcript it measured is gone. Until the next usage report the size is unknown, so
   * a stale high count must not keep re-triggering a summary or holding the meter there.
   */
  private forgetContextSize(): void {
    this.contextEpoch += 1;
    this.lastContextTokens = 0;
    this.compactedThisRun = true;
  }

  /**
   * Emit a synthetic `system`/`init` event so the UI renders its "Session started
   * · <model>" line. The Claude Agent SDK emitted this natively; Pi does not, so
   * orcd synthesizes it once per session lifecycle (first run). The history path
   * synthesizes its own init from the persisted session context (see
   * pi-session-history), so reopening a card stays consistent.
   */
  private emitSessionInit(): void {
    const model = this.providerConfig?.models[this.model]?.modelID ?? this.model;
    const event = {
      type: 'system',
      subtype: 'init',
      session_id: this.id,
      model,
      timestamp: Date.now(),
    };
    const eventIndex = this.buffer.push(event);
    const msg: StreamEventMessage = {
      type: 'stream_event',
      sessionId: this.id,
      eventIndex,
      event,
    };
    for (const cb of this.subscribers) cb(msg);
  }

  private emitSyntheticSystemEvent(
    subtype: 'compact_boundary' | 'bgc_started' | 'bgc_failed' | 'compact_started' | 'compact_done' | 'auto_continue',
    source = 'orchestrel-bgc',
    message?: string,
  ): void {
    const event = {
      type: 'system',
      subtype,
      session_id: this.id,
      source,
      timestamp: Date.now(),
      ...(message ? { message } : {}),
    };
    const eventIndex = this.buffer.push(event);
    const msg: StreamEventMessage = {
      type: 'stream_event',
      sessionId: this.id,
      eventIndex,
      event,
    };
    for (const cb of this.subscribers) cb(msg);
  }
}
