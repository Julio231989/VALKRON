/* VALKRON v22 (unificado: Valkron + Gambito) — Service Worker offline-first
   Reglas:
   1. La app y Gambito SIEMPRE abren desde la caché, al instante, haya o no señal. La red solo refresca en segundo plano.
   2. Las navegaciones a /gambito/ reciben Gambito; todo lo demás, Valkron.
   3. A cada documento propio se le añaden COOP/COEP para habilitar el aislamiento de origen cruzado
      (crossOriginIsolated): permite que el motor de voz use varios hilos del procesador.
      Si algo fallara por esto, poner AISLAR = false y publicar: la app vuelve al modo de un hilo.
   4. Nunca se interceptan el Apps Script (script.google.com / googleusercontent.com) ni Hugging Face (modelos de voz). */
const VERSION = 'v23';
const CACHE_NAME = 'valkron-shell-v23';            // debe coincidir con APP_VERSION de index.html
const VOZ_CACHE = 'voz-local-v2';                       // no empieza por «valkron-»: las limpiezas de versión no la tocan
const AISLAR = true;
const REQUIRED = ['./index.html', './config.js', './manifest.webmanifest', './gambito/index.html'];
const OPTIONAL = ['./vendor/chart.umd.js', './vendor/xlsx.full.min.js',
                  './icon-192.png', './icon-512.png', './icon-192-maskable.png', './icon-512-maskable.png', './apple-touch-icon.png', './favicon-32.png',
                  './fonts/space-grotesk-latin-500-normal.woff2', './fonts/space-grotesk-latin-600-normal.woff2', './fonts/space-grotesk-latin-700-normal.woff2',
                  './fonts/ibm-plex-mono-latin-400-normal.woff2', './fonts/ibm-plex-mono-latin-500-normal.woff2', './fonts/ibm-plex-mono-latin-600-normal.woff2'];
const SHELL_FILES = REQUIRED.concat(OPTIONAL);
const BASE = new URL('./', self.location).pathname;     // p. ej. «/» o «/valkron/»
const ruta = (f) => BASE + f.replace('./', '');

function conTimeout(req, ms, init) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  return fetch(req, Object.assign({ signal: ctl.signal }, init || {})).finally(() => clearTimeout(t));
}
function aislar(res) {
  if (!AISLAR || !res || res.type === 'opaque' || res.status === 0) return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'credentialless');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const guardar = async (f) => {
      const res = await conTimeout(new Request(f, { cache: 'reload' }), 20000);
      if (!res.ok) throw new Error(f + ' → ' + res.status);
      await cache.put(f, res);
    };
    await Promise.all(REQUIRED.map(guardar));            // si falla, no se instala y la versión anterior sigue sirviendo
    await Promise.allSettled(OPTIONAL.map(guardar));
  })());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const nueva = await caches.open(CACHE_NAME);
    if ((await nueva.match('./index.html')) && (await nueva.match('./gambito/index.html')) && (await nueva.match('./vendor/chart.umd.js'))) {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE_NAME && (k.startsWith('valkron-') || k === 'voz-local-v1')).map((k) => caches.delete(k)));
    }
    await self.clients.claim();
  })());
});

function refrescar(event, key, req, esHtml) {
  event.waitUntil((async () => {
    try {
      const res = await conTimeout(req, 10000, { cache: 'reload' });
      const tipo = res ? (res.headers.get('content-type') || '') : '';
      if (res && res.ok && (!esHtml || /text\/html/.test(tipo))) { const c = await caches.open(CACHE_NAME); await c.put(key, res.clone()); }
    } catch (e) { /* sin red: se queda la copia guardada */ }
  })());
}

const RESPUESTA_SIN_SHELL = () => new Response(
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<body style="background:#141210;color:#e8e4db;font-family:system-ui;padding:24px"><h2>Valkron</h2>' +
  '<p>Aún no hay una copia local de la app y no hay conexión. Ábrela una vez con señal para guardarla.</p>' +
  '<p><a style="color:#c96a54" href="">Reintentar</a></p>',
  { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;                                        // los POST al Apps Script pasan directos
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;                         // Apps Script, Hugging Face, etc.: sin interceptar

  // 1) Navegaciones (app principal o iframe de Gambito): caché primero, nunca esperar a la red.
  if (req.mode === 'navigate') {
    const clave = url.pathname.startsWith(ruta('./gambito/')) ? './gambito/index.html' : './index.html';
    event.respondWith((async () => {
      const cached = await caches.match(clave, { ignoreSearch: true });
      if (cached) { refrescar(event, clave, new Request(clave), true); return aislar(cached); }
      try {
        const r = await conTimeout(new Request(clave), 4000);
        if (r.ok && /text\/html/.test(r.headers.get('content-type') || '')) {
          const copia = r.clone();
          event.waitUntil((async () => { try { const c = await caches.open(CACHE_NAME); await c.put(clave, copia);
            await Promise.allSettled(SHELL_FILES.filter((f) => f !== clave).map(async (f) => { if (!(await c.match(f))) { const x = await conTimeout(new Request(f, { cache: 'reload' }), 20000); if (x.ok) await c.put(f, x); } })); } catch (e) {} })());
        }
        return aislar(r);
      } catch (e) { return aislar(RESPUESTA_SIN_SHELL()); }
    })());
    return;
  }

  // 2) Motor de voz (/voz/): caché «voz-local-v2» primero; si no está, red (y se guarda).
  if (url.pathname.startsWith(ruta('./voz/'))) {
    event.respondWith((async () => {
      const c = await caches.open(VOZ_CACHE);
      const clave = './voz/' + url.pathname.slice(ruta('./voz/').length);
      const cached = await c.match(clave, { ignoreSearch: true });
      if (cached) return aislar(cached);
      const res = await fetch(req);
      if (res.ok) { try { await c.put(clave, res.clone()); } catch (e) {} }
      return aislar(res);
    })());
    return;
  }

  // 3) Archivos del shell: caché primero + refresco silencioso.
  const f = SHELL_FILES.find((x) => url.pathname === ruta(x));
  if (!f) return;
  event.respondWith((async () => {
    const cached = await caches.match(f, { ignoreSearch: true });
    if (cached) { refrescar(event, f, new Request(f), false); return aislar(cached); }
    try {
      const res = await conTimeout(req, 6000);
      if (res.ok) { const c = await caches.open(CACHE_NAME); c.put(f, res.clone()); }
      return aislar(res);
    } catch (e) { return new Response('', { status: 504 }); }
  })());
});

self.addEventListener('message', (e) => { if (e.data === 'VERSION') e.source && e.source.postMessage({ tipo: 'SW_VERSION', version: VERSION }); });

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const lista = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of lista) { if ('focus' in c) return c.focus(); }
    if (self.clients.openWindow) return self.clients.openWindow('./index.html');
  })());
});
