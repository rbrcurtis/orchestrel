import { useEffect, useRef, useState } from 'react';
import { Play, Square } from 'lucide-react';
import { MessageAudioPlayer } from '~/lib/message-audio';

export function MessageAudioButton({ text }: { text: string }) {
  const playerRef = useRef<MessageAudioPlayer | null>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    return () => {
      playerRef.current?.stop();
      playerRef.current = null;
    };
  }, []);

  if (!text.trim()) return null;

  function handleClick() {
    const current = playerRef.current;
    if (current) {
      playerRef.current = null;
      current.stop();
      setPlaying(false);
      return;
    }
    const player = new MessageAudioPlayer();
    playerRef.current = player;
    setPlaying(true);
    void player.play(text).then(
      () => {
        if (playerRef.current !== player) return;
        playerRef.current = null;
        setPlaying(false);
      },
      (err: unknown) => {
        if (playerRef.current !== player) return;
        playerRef.current = null;
        setPlaying(false);
        console.warn('[audio] playback failed', err);
      },
    );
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
