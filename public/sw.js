const CACHE = 'orchestrel-__SW_VERSION__';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request);
    if (res.ok && !res.redirected) cache.put(request, res.clone()).catch(() => {});
    return res;
  } catch {
    return (await cache.match(request)) || Response.error();
  }
}

function staleWhileRevalidate(request, event) {
  return caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(request);
    const refresh = fetch(request)
      .then((res) => {
        if (res.ok && !res.redirected) cache.put(request, res.clone()).catch(() => {});
        return res;
      })
      .catch(() => undefined);
    if (cached) {
      event.waitUntil(refresh);
      return cached;
    }
    return (await refresh) || Response.error();
  });
}

self.addEventListener('fetch', (e) => {
  const { request } = e;
  const url = new URL(request.url);

  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/@') || url.pathname.startsWith('/__vite')) return;
  if (url.pathname === '/manifest.json') return;

  if (request.mode === 'navigate') {
    e.respondWith(networkFirst(request));
    return;
  }
  e.respondWith(staleWhileRevalidate(request, e));
});
