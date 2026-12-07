import express, { type Router } from 'express';

const MAX_LINE = 4000;

export function createPwaLogRouter(): Router {
  const router = express.Router();

  router.post('/api/pwa-log', express.text({ type: 'text/plain', limit: '16kb' }), (req, res) => {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
    let payload: { msg?: unknown; ts?: unknown } = {};
    try {
      payload = JSON.parse(raw) as { msg?: unknown; ts?: unknown };
    } catch (err) {
      console.warn('[pwa-log] unparseable body', err instanceof Error ? err.message : err);
    }
    const msg = (typeof payload.msg === 'string' ? payload.msg : '').replace(/\s+/g, ' ').trim();
    if (msg) {
      const ts = typeof payload.ts === 'string' ? payload.ts.replace(/\s+/g, ' ') : new Date().toISOString();
      console.log(`[pwa ${ts}] ${msg.slice(0, MAX_LINE)}`);
    }
    res.status(204).end();
  });

  return router;
}
