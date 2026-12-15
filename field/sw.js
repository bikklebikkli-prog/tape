// FIELD のオフライン用。版ごとに1つのキャッシュを持ち、画面も JS も同じ版をそろえて出す。
// 入れ替えは画面側の「更新」ボタン(録音中は不可)で行う。CACHE は main.js の VERSION と同じ値にする(テストで確認)
const CACHE = 'field-0.7.2';
const FILES = [
  './', 'index.html', 'style.css', 'main.js', 'edit.js', 'dub.js', 'chain-ui.js', 'manifest.webmanifest',
  'lib/audio.js', 'lib/db.js', 'lib/store.js', 'lib/names.js', 'lib/wav.js',
  'lib/rec-worklet.js', 'lib/rec-worker.js', 'lib/render.js', 'lib/render-worker.js', 'lib/export-worker.js', 'lib/chain.js', 'lib/chain-worker.js',
  'lib/dsp/util.js', 'lib/dsp/time.js', 'lib/dsp/media.js', 'lib/dsp/struct.js',
  'icons/icon-192.png', 'icons/icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});
self.addEventListener('message', (e) => { if (e.data === 'skip') self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('field-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // 自分の版のキャッシュだけを見る(電波が弱くてもすぐ開ける)。無ければネットへ
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(req.mode === 'navigate' ? 'index.html' : req, { ignoreSearch: true });
    return hit || fetch(req);
  }));
});
