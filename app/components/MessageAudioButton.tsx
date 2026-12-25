import { useSyncExternalStore } from 'react';
import { Play, Square } from 'lucide-react';
import {
  getActiveMessageAudioText,
  playMessageAudio,
  stopMessageAudio,
  subscribeMessageAudio,
} from '~/lib/message-audio';

export function MessageAudioButton({ text }: { text: string }) {
  const playing = useSyncExternalStore(subscribeMessageAudio, getActiveMessageAudioText, () => null) === text;

  if (!text.trim()) return null;

  function handleClick() {
    if (playing) {
      stopMessageAudio(text);
      return;
    }
    playMessageAudio(text);
  }

  const label = playing ? 'Stop audio' : 'Play audio';
  return (
    <button
      type="button"
      onClick={handleClick}
      title={label}
      aria-label={label}
      className="self-start shrink-0 p-1 rounded text-muted-foreground hover:text-foreground"
    >
      {playing ? <Square className="size-3.5" /> : <Play className="size-3.5" />}
    </button>
  );
}
