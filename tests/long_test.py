"""長い録音(10分)でメモリを使いすぎないかの試験: python3 tests/long_test.py <リポジトリの場所>"""
import http.server, threading, functools, sys, time
from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]
PORT = 8768

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
fails = []
def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (' ' + str(info) if info != '' else ''))
    if not cond: fails.append(name)

MIN = 10
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--enable-precise-memory-info'])
    page = b.new_page()
    page.goto(f'http://127.0.0.1:{PORT}/field/index.html')
    page.wait_for_function('window.__field')
    # 10分(48kHz モノ、約115MB)の「録音途中で落ちた」素材を作る
    page.evaluate('''async (min) => {
      const r = await navigator.storage.getDirectory(); const d = await r.getDirectoryHandle('takes', {create:true});
      const h = await d.getFileHandle('frlong.f32', {create:true}); const w = await h.createWritable();
      const sec = new Float32Array(48000); for (let i = 0; i < sec.length; i++) sec[i] = 0.3 * Math.sin(i * 0.05);
      for (let s = 0; s < min * 60; s++) await w.write(sec);
      await w.close();
      await new Promise((res, rej) => { const o = indexedDB.open('tape-field', 3); o.onsuccess = () => {
        const t = o.result.transaction('takes', 'readwrite');
        t.objectStore('takes').put({ id: 'frlong', code: 'FR_20261214_900', createdAt: Date.now(), mode: 'mat', sampleRate: 48000, channels: 1, frames: 0, markers: [], memo: '', status: 'recording', degrade: 0, worked: false });
        t.oncomplete = res; t.onerror = () => rej(t.error); }; });
    }''', MIN)
    heap0 = page.evaluate('performance.memory.usedJSHeapSize')
    page.reload(); page.wait_for_function('window.__field')
    for _ in range(80):
        t = page.evaluate("window.__field.getTake('frlong')")
        if t and t['status'] == 'done': break
        time.sleep(0.25)
    check('10分の素材を復元', t and t['status'] == 'done' and t['frames'] == 48000 * 60 * MIN, t and t['frames'])
    pk = page.evaluate("window.__field.getPeaks('frlong').then(a => a.length)")
    check('概略を少しずつ読んで作成', abs(pk - 60 * MIN * 10) <= 1, pk)
    page.click('.tab[data-go=shelf]'); page.wait_for_selector('.tapebtn')
    page.locator('.tapebtn').first.click(); page.wait_for_selector('#screen-edit:not([hidden])')
    page.click('#e-play'); time.sleep(1.0)
    dur = page.evaluate('window.__field.player.el.duration')
    check('10分をディスクから直接再生', abs(dur - 60 * MIN) < 0.1 and page.evaluate('window.__field.player.playing()'), dur)
    heap = page.evaluate('performance.memory.usedJSHeapSize')
    check('メモリ使用が小さい(50MB未満)', heap < 50e6, round(heap / 1e6, 1))
    b.close()
srv.shutdown()
print('\n結果:', '全て合格' if not fails else f'{len(fails)} 件失敗: {fails}')
sys.exit(1 if fails else 0)
