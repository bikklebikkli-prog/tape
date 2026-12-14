// 素材の情報(名前・長さ・印・メモなど)を IndexedDB に保存する。音そのものは OPFS(store.js)
const DB_NAME = 'tape-field';
const DB_VER = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('takes')) db.createObjectStore('takes', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error('データベースが別のタブで使用中です'));
  });
  return dbp;
}

function tx(mode, fn) {
  return open().then((db) => new Promise((res, rej) => {
    const t = db.transaction('takes', mode);
    const st = t.objectStore('takes');
    let out;
    Promise.resolve(fn(st)).then((v) => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('保存が中断されました'));
  }));
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const putTake = (take) => tx('readwrite', (st) => req(st.put(take)));
export const getTake = (id) => tx('readonly', (st) => req(st.get(id)));
export const deleteTake = (id) => tx('readwrite', (st) => req(st.delete(id)));
export const listTakes = () => tx('readonly', (st) => req(st.getAll()))
  .then((all) => all.sort((a, b) => b.createdAt - a.createdAt));
