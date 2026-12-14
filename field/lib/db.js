// 素材の情報(名前・長さ・印・メモなど)と波形の概略を IndexedDB に保存する。音そのものは OPFS(store.js)
// v2: 波形の概略を別の入れ物(peaks)に分け、一覧を軽くした
// v3: 設定(書き出しのプリセットや書き出し先のフォルダ)を入れる settings を足した
const DB_NAME = 'tape-field';
const DB_VER = 3;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = (ev) => {
      const db = r.result;
      if (!db.objectStoreNames.contains('takes')) db.createObjectStore('takes', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('peaks')) db.createObjectStore('peaks', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings');
      if (ev.oldVersion === 1) {
        // v1 では概略を素材の情報の中に持っていたので、移し替える
        const t = r.transaction;
        const takes = t.objectStore('takes');
        const peaks = t.objectStore('peaks');
        takes.openCursor().onsuccess = (e) => {
          const cur = e.target.result;
          if (!cur) return;
          const v = cur.value;
          if (v.peaks) {
            peaks.put({ id: v.id, data: Uint8Array.from(v.peaks) });
            delete v.peaks;
            cur.update(v);
          }
          cur.continue();
        };
      }
    };
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => { db.close(); dbp = null; try { self.dispatchEvent(new Event('field-db-old')); } catch (e) { /* 画面の外 */ } };
      db.onclose = () => { dbp = null; };
      res(db);
    };
    r.onerror = () => { dbp = null; rej(r.error || new Error('データベースを開けません')); };
    r.onblocked = () => { console.warn('古い版の画面が開いているため、データベースの更新を待っています'); };
  });
  return dbp;
}

function tx(stores, mode, fn) {
  return open().then((db) => new Promise((res, rej) => {
    const t = db.transaction(stores, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
    let out, err = null;
    Promise.resolve(fn(t)).then((v) => { out = v; }, (e) => { err = e; });
    t.oncomplete = () => (err ? rej(err) : res(out));
    t.onabort = () => rej(err || t.error || new Error('保存が中断されました'));
  }));
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = (e) => { e.preventDefault(); rej(r.error || new Error('保存に失敗しました')); }; });

export const putTake = (take) => tx(['takes'], 'readwrite', (t) => {
  const v = Object.assign({}, take);
  delete v.peaks;
  return req(t.objectStore('takes').put(v));
});
// 読んで書き直すのを1つの取引で行う(消された素材を書き戻さない)。fn が false を返したら書かない
export const updateTake = (id, fn) => tx(['takes'], 'readwrite', async (t) => {
  const s = t.objectStore('takes');
  const cur = await req(s.get(id));
  if (!cur || fn(cur) === false) return null;
  delete cur.peaks;
  await req(s.put(cur));
  return cur;
});
export const getTake = (id) => tx(['takes'], 'readonly', (t) => req(t.objectStore('takes').get(id)));
export const listTakes = () => tx(['takes'], 'readonly', (t) => req(t.objectStore('takes').getAll()))
  .then((all) => all.sort((a, b) => b.createdAt - a.createdAt));
export const putPeaks = (id, data) => tx(['peaks'], 'readwrite', (t) => req(t.objectStore('peaks').put({ id, data: Uint8Array.from(data || []) })));
export const getPeaks = (id) => tx(['peaks'], 'readonly', (t) => req(t.objectStore('peaks').get(id))).then((v) => (v ? v.data : new Uint8Array(0)));
export const deleteTake = (id) => tx(['takes', 'peaks'], 'readwrite', (t) => Promise.all([
  req(t.objectStore('takes').delete(id)), req(t.objectStore('peaks').delete(id))
]));

// 設定(フォルダの扱いはそのまま保存できる)
export const getSetting = (key) => tx(['settings'], 'readonly', (t) => req(t.objectStore('settings').get(key)));
export const putSetting = (key, value) => tx(['settings'], 'readwrite', (t) => req(t.objectStore('settings').put(value, key)));
