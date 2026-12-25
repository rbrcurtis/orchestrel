const SAMPLE_RATE = 24000;
const SAMPLE_BYTES = 4;

type AudioSession = { type: string };
type ActivePlayback = { player: MessageAudioPlayer; text: string };

let activePlayback: ActivePlayback | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function clearActivePlayback(player: MessageAudioPlayer): void {
  if (activePlayback?.player !== player) return;
  activePlayback = null;
  notifyListeners();
}

export function subscribeMessageAudio(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getActiveMessageAudioText(): string | null {
  return activePlayback?.text ?? null;
}

export function playMessageAudio(text: string): void {
  activePlayback?.player.stop();
  const player = new MessageAudioPlayer();
  activePlayback = { player, text };
  notifyListeners();
  void player.play(text).then(
    () => clearActivePlayback(player),
    (err: unknown) => {
      clearActivePlayback(player);
      console.warn('[audio] playback failed', err);
    },
  );
}

export function stopMessageAudio(text: string): void {
  if (activePlayback?.text !== text) return;
  const player = activePlayback.player;
  activePlayback = null;
  notifyListeners();
  player.stop();
}

class MessageAudioPlayer {
  private stopped = false;
  private abort = new AbortController();
  private context: AudioContext | null = null;
  private audioSession: AudioSession | null = null;
  private previousAudioSessionType: string | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private streamDone = false;
  private finishedCalled = false;
  private finish: () => void = () => undefined;
  private finished = new Promise<void>((resolve) => {
    this.finish = resolve;
  });

  private finishOnce(): void {
    if (this.finishedCalled) return;
    this.finishedCalled = true;
    this.finish();
  }

  async play(text: string): Promise<void> {
    try {
      const audioSession =
        typeof navigator === 'undefined'
          ? undefined
          : (navigator as Navigator & { audioSession?: AudioSession }).audioSession;
      if (audioSession) {
        this.audioSession = audioSession;
        this.previousAudioSessionType = audioSession.type;
        audioSession.type = 'playback';
      }
      const context = new AudioContext();
      this.context = context;
      await context.resume();
      const response = await fetch('/api/audio/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: this.abort.signal,
      });
      if (!response.ok) {
        const detail = await response.text();
        throw new Error(detail || `Audio request failed (${response.status})`);
      }
      if (!response.body) throw new Error('Audio stream unavailable');
      const reader = response.body.getReader();
      let remainder = new Uint8Array(0);
      let nextStart = 0;
      while (!this.stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value?.length) continue;
        let bytes = value;
        if (remainder.length) {
          bytes = new Uint8Array(remainder.length + value.length);
          bytes.set(remainder);
          bytes.set(value, remainder.length);
        }
        const usable = bytes.byteLength - (bytes.byteLength % SAMPLE_BYTES);
        remainder = bytes.slice(usable);
        if (usable === 0) continue;
        const samples = new Float32Array(bytes.slice(0, usable).buffer);
        const buffer = context.createBuffer(1, samples.length, SAMPLE_RATE);
        buffer.copyToChannel(samples, 0);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        const startAt = Math.max(context.currentTime, nextStart);
        source.start(startAt);
        nextStart = startAt + buffer.duration;
        this.sources.add(source);
        source.onended = () => {
          this.sources.delete(source);
          if (this.streamDone && this.sources.size === 0) this.finishOnce();
        };
      }
      this.streamDone = true;
      if (this.sources.size === 0) this.finishOnce();
      await this.finished;
    } catch (err) {
      if (!this.stopped) throw err;
    } finally {
      this.cleanup();
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch (err) {
        console.warn('[audio] failed to stop source', err);
      }
    }
    this.sources.clear();
    this.finishOnce();
    this.cleanup();
  }

  private cleanup(): void {
    if (this.audioSession && this.previousAudioSessionType !== null) {
      this.audioSession.type = this.previousAudioSessionType;
      this.audioSession = null;
      this.previousAudioSessionType = null;
    }
    const context = this.context;
    this.context = null;
    if (context && context.state !== 'closed') {
      void context.close().catch((err: unknown) => {
        console.warn('[audio] failed to close context', err);
      });
    }
  }
}
