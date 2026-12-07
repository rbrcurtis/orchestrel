const MAX_LINE = 4000;

export function reportDiag(line: string): void {
  try {
    navigator.sendBeacon(
      '/api/pwa-log',
      JSON.stringify({ msg: line.slice(0, MAX_LINE), ts: new Date().toISOString() }),
    );
  } catch {}
}
