import express, { type Router } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { toSpeakableText } from '../shared/to-speakable-text';

export function createAudioRouter(): Router {
  const router = express.Router();

  router.post('/api/audio/stream', async (req, res) => {
    const body = req.body as { text?: unknown } | undefined;
    const text = typeof body?.text === 'string' ? toSpeakableText(body.text) : '';
    if (!text) {
      console.warn('[audio] missing text');
      res.status(400).json({ error: 'No text to synthesize' });
      return;
    }

    const baseUrl = process.env.KOKORO_URL?.trim();
    if (!baseUrl) {
      console.error('[audio] KOKORO_URL is not configured');
      res.status(503).json({ error: 'Audio generation is not configured' });
      return;
    }

    const controller = new AbortController();
    res.on('close', () => controller.abort());

    try {
      console.log(`[audio] synthesizing ${text.length} chars`);
      const upstream = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/audio/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'ming', text, voice: 'night-anchor', speed: 1, format: 'pcm' }),
        signal: controller.signal,
      });
      if (!upstream.ok) {
        await upstream.text().catch((err: unknown) => {
          console.error('[audio] failed to read upstream error', err instanceof Error ? err.message : String(err));
          return '';
        });
        console.error(`[audio] upstream status ${upstream.status}`);
        res.status(502).json({ error: 'Audio generation failed' });
        return;
      }
      if (!upstream.body) {
        console.error('[audio] upstream returned no body');
        res.status(502).json({ error: 'Audio generation failed' });
        return;
      }
      res.status(200);
      res.setHeader('Content-Type', 'audio/pcm');
      res.setHeader('Cache-Control', 'no-store');
      await pipeline(Readable.fromWeb(upstream.body as NodeReadableStream<Uint8Array>), res);
    } catch (err) {
      console.error('[audio] request failed:', err instanceof Error ? err.message : String(err));
      if (!res.headersSent) {
        res.status(502).json({ error: 'Audio generation failed' });
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });

  return router;
}
