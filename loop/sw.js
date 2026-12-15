// LOOP のオフライン用。版ごとに1つのキャッシュ。FIELD と共通の部品(データベース・棚・音の計算)も一緒に持つ
// CACHE は main.js の VERSION と同じ値にする(テストで確認)
const CACHE = 'loop-0.1.1';
const FILES = [
  './', 'index.html', 'style.css', 'main.js', 'manifest.webmanifest',
  'lib/engine-worklet.js', 'lib/rec-worker.js', 'lib/library.js',
  '../field/lib/db.js', '../field/lib/store.js', '../field/lib/dsp/util.js', '../field/lib/chain.js', '../field/lib/names.js',
  'icons/icon-192.png', 'icons/icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});
self.addEventListener('message', (e) => { if (e.data === 'skip') self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('loop-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // FIELD の部品(データベースなど)は FIELD の版に合わせたいので、つながるときは新しいものを使う
  if (new URL(req.url).pathname.includes('/field/')) {
    e.respondWith(caches.open(CACHE).then(async (c) => {
      try { const r = await fetch(req, { cache: 'no-cache' }); if (r.ok) c.put(req, r.clone()); return r; }
      catch (err) { return (await c.match(req, { ignoreSearch: true })) || Response.error(); }
    }));
    return;
  }
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(req.mode === 'navigate' ? 'index.html' : req, { ignoreSearch: true });
    return hit || fetch(req);
  }));
});
