// Service worker de Compartir (app independiente).
//  - Guarda la app en el dispositivo: abre siempre, con o sin internet.
//  - Recibe lo que se comparte desde otras apps de Android (menú "Compartir") y lo guarda.
importScripts('./store.js');

const CACHE = 'compartir-movil-v12';
const SHELL = ['./', './store.js', './sync.js', './qrcode.js', './manifest.webmanifest',
               './icon-192.png', './icon-512.png', './icon-maskable.png', './icon.svg'];
const BASE = new URL('./', self.location).href;

self.addEventListener('install', (e) => {
  // cache: 'reload' = siempre de GitHub, nunca una copia vieja del navegador.
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

// Con internet abre siempre la versión más reciente; sin internet (o si tarda), la guardada.
async function fresh(event, key) {
  const cache = await caches.open(CACHE);
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(key, { cache: 'no-cache', signal: ctl.signal });
    clearTimeout(timer);
    if (r.ok) { event.waitUntil(cache.put(key, r.clone())); return r; }
  } catch (e) { /* sin internet */ }
  return (await cache.match(key, { ignoreSearch: true })) || fetch(key);
}

// Responde con la copia guardada y la actualiza en segundo plano (si hay internet).
async function fromCache(event, key) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(key, { ignoreSearch: true });
  const update = fetch(key, { cache: 'no-cache' }).then((r) => {
    if (r.ok) cache.put(key, r.clone());
    return r;
  });
  if (hit) { event.waitUntil(update.catch(() => {})); return hit; }
  return update;
}

async function handleShare(request) {
  let saved = 0, fail = 0;
  try {
    const form = await request.formData();
    const title = String(form.get('title') || '').trim();
    const parts = [form.get('text'), form.get('url')].filter((v) => typeof v === 'string' && v.trim());
    // Muchas apps repiten el enlace dentro del texto: evita duplicados.
    const uniq = parts.filter((v, i) => !parts.some((o, j) => j !== i && o.includes(v) && (o !== v || j < i)));
    const t = Date.now();
    if (uniq.length || title) {
      try {
        await Store.put('items', { id: newId(), type: 'text', title, cat: '', text: uniq.join('\n'), t, u: t });
        saved++;
      } catch (e) { fail++; }
    }
    for (const f of form.getAll('files')) {
      if (!(f instanceof File)) continue;
      try {
        await Store.putFile({ id: newId(), type: 'file', name: f.name || 'archivo', title: '', cat: '',
                              mime: f.type || '', size: f.size, t, u: t,
                              localOnly: f.size > 50 * 1024 * 1024 || undefined }, f);
        saved++;
      } catch (e) { fail++; }
    }
  } catch (e) {
    fail++;
  }
  if (saved) await Store.put('kv', true, 'syncDirty').catch(() => {});  // la app lo enviará al abrirse
  return Response.redirect(`${BASE}?guardados=${saved}&fallidos=${fail}`, 303);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.href.startsWith(BASE)) return;
  const rel = './' + url.pathname.slice(new URL(BASE).pathname.length);
  if (req.method === 'POST' && rel === './compartir') return event.respondWith(handleShare(req));
  if (req.method !== 'GET') return;
  if (rel === './' || rel === './index.html') return event.respondWith(fresh(event, './'));
  if (rel === './store.js' || rel === './sync.js') return event.respondWith(fresh(event, rel));
  if (SHELL.includes(rel)) return event.respondWith(fromCache(event, rel));
});
