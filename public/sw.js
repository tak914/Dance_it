/* Service worker de Dance It! (TV y Control).
   Es mínimo a propósito: el juego funciona por WebSocket con el servidor,
   así que solo guardamos los iconos y las páginas para abrir más rápido. */
const CACHE = 'danceit-v1';
const SHELL = ['/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  // Videos, sonidos y la API van siempre directo a la red (incluye peticiones Range)
  if (/^\/(api|videos|sounds)\b/.test(url.pathname)) return;

  // Páginas: primero la red (para recibir actualizaciones), si no hay red usa la copia guardada
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Iconos: primero la copia guardada
  if (url.pathname.startsWith('/icons/')) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
  }
});
