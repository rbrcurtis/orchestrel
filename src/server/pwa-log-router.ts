import express, { type Router } from 'express';

const MAX_LINE = 4000;

export function createPwaLogRouter(): Router {
  const router = express.Router();

  router.post('/api/pwa-log', (req, res) => {
    const body = req.body as { msg?: unknown; ts?: unknown } | undefined;
    const msg = (typeof body?.msg === 'string' ? body.msg : '').replace(/\s+/g, ' ').trim();
    if (msg) {
      const ts = typeof body?.ts === 'string' ? body.ts.replace(/\s+/g, ' ') : new Date().toISOString();
      console.log(`[pwa ${ts}] ${msg.slice(0, MAX_LINE)}`);
    }
    res.status(204).end();
  });

  return router;
}
