"""渡す(書き出し)のテスト: python3 tests/export_test.py <リポジトリの場所>
フォルダ選択は、アプリ内の領域(OPFS)のフォルダを返す偽物に差し替えて確かめる"""
import http.server, threading, functools, sys, time
from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]
PORT = 8769
URL = f'http://127.0.0.1:{PORT}/field/index.html'

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()

fails = []
def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (' ' + str(info) if info != '' else ''))
    if not cond: fails.append(name)

# id, 秒, チャンネル, 周波数(L), 周波数(R), 振幅
MAKE = '''async ([id, code, secs, ch, fl, fr, amp, created]) => {
  const sr = 48000, n = Math.round(sr * secs);
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('takes', { create: true });
  const w = await (await dir.getFileHandle(id + '.f32', { create: true })).createWritable();
  const B = sr;
  for (let f = 0; f < n; f += B) {
    const len = Math.min(B, n - f), x = new Float32Array(len * ch);
    for (let i = 0; i < len; i++) for (let c = 0; c < ch; c++) x[i * ch + c] = amp * Math.sin(2 * Math.PI * (c ? fr : fl) * (f + i) / sr);
    await w.write(x);
  }
  await w.close();
  const db = await import('./lib/db.js');
  await db.putTake({ id, code, createdAt: created, mode: 'mat', sampleRate: sr, channels: ch, frames: n, markers: [], memo: 'テスト ' + id,
    status: 'done', degrade: 0, worked: id === 'tkA' });
  await db.putPeaks(id, new Uint8Array(Math.ceil(secs * 10)).fill(90));
}'''

# OPFS の中にフォルダを作り、それを「選んだフォルダ」として返す
MOCK = '''async (path) => {
  let d = await navigator.storage.getDirectory();
  for (const p of path) d = await d.getDirectoryHandle(p, { create: true });
  window.showDirectoryPicker = async () => d;
}'''

# 書き出したファイルを読んで、形式と音の大きさを調べる
INSPECT = '''async ([path, from, to]) => {
  let d = await navigator.storage.getDirectory();
  for (const p of path) d = await d.getDirectoryHandle(p);
  const names = []; for await (const [n] of d.entries()) names.push(n);
  const { decodeWav } = await import('./lib/wav.js');
  const out = {};
  for (const n of names.sort()) {
    if (!n.endsWith('.wav')) { out[n] = 'not wav'; continue; }
    const buf = await (await (await d.getFileHandle(n)).getFile()).arrayBuffer();
    const w = decodeWav(buf);
    const fr = w.planes[0].length;
    const a = Math.floor(fr * from), b = Math.floor(fr * to);
    const rms = w.planes.map((pl) => { let s = 0; for (let i = a; i < b; i++) s += pl[i] * pl[i]; return Math.sqrt(s / Math.max(1, b - a)); });
    let peak = 0; for (const pl of w.planes) for (let i = 0; i < pl.length; i++) peak = Math.max(peak, Math.abs(pl[i]));
    let diff = 0; if (w.planes.length === 2) for (let i = 0; i < fr; i++) diff = Math.max(diff, Math.abs(w.planes[0][i] - w.planes[1][i]));
    out[n] = { rate: w.sampleRate, ch: w.channels, bits: w.bits, frames: fr, rms, peak, diff, bytes: buf.byteLength };
  }
  return out;
}'''

def pick(page, ids):
    page.click('#x-none')
    for i in ids:
        page.click(f'.pick-row[data-id="{i}"]')

def dub(page, timeout=60000):
    page.evaluate("document.getElementById('x-results').innerHTML = ''")
    page.click('#x-go')
    page.wait_for_function("!window.__field.dubState.running && document.getElementById('x-results').children.length > 0", timeout=timeout)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox', '--enable-precise-memory-info', '--js-flags=--expose-gc'])
    ctx = b.new_context(viewport={'width': 393, 'height': 851}, device_scale_factor=2.75)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)))
    page.on('console', lambda m: errors.append('console: ' + m.text) if m.type == 'error' else None)
    page.goto(URL)
    page.wait_for_function("document.getElementById('rec-code').textContent.startsWith('FR_2')", timeout=10000)
    page.evaluate(MAKE, ['tkA', 'FR_20261215_001', 3, 1, 1000, 1000, 0.5, 5])
    page.evaluate(MAKE, ['tkB', 'FR_20261215_002', 50, 1, 440, 440, 0.3, 4])
    page.evaluate(MAKE, ['tkC', 'FR_20261215_003', 2, 2, 440, 2000, 0.4, 3])
    page.evaluate(MAKE, ['tkD', 'FR_20261215_004', 2, 1, 9000, 9000, 0.5, 2])   # 12k では通らない高さ
    page.evaluate(MAKE, ['tkE', 'FR_20261215_005', 2, 1, 3000, 3000, 0.5, 1])   # 12k でも通る高さ
    page.evaluate(MAKE, ['tkF', 'FR_20261215_006', 1, 1, 500, 500, 1.5, 0])     # 大きすぎる
    date = page.evaluate("(() => { const d = new Date(); return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); })()")

    page.click('.tab[data-go=dub]'); page.wait_for_selector('.pick-row')
    check('6本並ぶ', page.locator('.pick-row').count() == 6)
    check('選ぶまでダビングできない', page.is_disabled('#x-go'))

    # ---- MPC: 44.1kHz / 24bit / ステレオ ----
    page.click('.preset[data-p="mpc"]')
    page.evaluate(MOCK, ['usb'])
    pick(page, ['tkA', 'tkC'])
    check('選んだ数と長さ', page.text_content('#x-count').startswith('2本'), page.text_content('#x-count'))
    page.click('#x-pick'); time.sleep(0.3)
    check('書き出し先が表示される', page.text_content('#x-path') == f'usb / FieldRec / {date} /', page.text_content('#x-path'))
    t0 = time.time(); dub(page)
    r = page.evaluate(INSPECT, [['usb', 'FieldRec', date], 0.2, 0.8])
    a = r.get('FR_20261215_001.wav', {}); c = r.get('FR_20261215_003.wav', {})
    check('MPC: 44.1kHz・24bit・ステレオ', a.get('rate') == 44100 and a.get('bits') == 24 and a.get('ch') == 2, a)
    check('MPC: 長さ(3秒 → 132300)', a.get('frames') == 132300, a.get('frames'))
    check('MPC: 1kHz の大きさが保たれる(±1%)', abs(a['rms'][0] * 2 ** 0.5 - 0.5) < 0.005, a['rms'])
    check('MPC: モノはLRに同じ音', a.get('diff') == 0)
    check('MPC: ステレオは左右別のまま', c.get('ch') == 2 and c.get('diff') > 0.1 and abs(c['rms'][1] * 2 ** 0.5 - 0.4) < 0.005, c)
    check('結果の一覧', page.locator('#x-results .ok').count() == 2)

    # 同じものをもう一度 → 上書きせず -2
    dub(page)
    r = page.evaluate(INSPECT, [['usb', 'FieldRec', date], 0.2, 0.8])
    check('同じ名前は -2 を付けて上書きしない', 'FR_20261215_001-2.wav' in r and 'FR_20261215_001.wav' in r, list(r))

    # ---- Lofi 直接: 12kHz で折り返しが出ない ----
    page.click('.preset[data-p="lofiDirect"]')
    page.evaluate(MOCK, ['card'])
    page.evaluate("navigator.storage.getDirectory().then((d) => d.getDirectoryHandle('card', { create: true })).then((d) => d.getDirectoryHandle('Lofi-12XT', { create: true }))")
    page.click('#x-pick'); time.sleep(0.3)
    check('Lofi 直接の書き出し先', page.text_content('#x-path') == f'card / Lofi-12XT / System / Pool / Audio / FR_{date} /', page.text_content('#x-path'))
    page.click('#x-rate button[data-v="12000"]')
    check('Lofi 直接は 16bit・モノだけ', page.is_disabled('#x-bits button') and page.is_disabled('#x-ch button'))
    pick(page, ['tkD', 'tkE'])
    dub(page)
    r = page.evaluate(INSPECT, [['card', 'Lofi-12XT', 'System', 'Pool', 'Audio', 'FR_' + date], 0.2, 0.8])
    d_ = r.get('FR_20261215_004.wav', {}); e_ = r.get('FR_20261215_005.wav', {})
    check('12kHz・16bit・モノ', e_.get('rate') == 12000 and e_.get('bits') == 16 and e_.get('ch') == 1 and e_.get('frames') == 24000, e_)
    check('3kHz は通る', abs(e_['rms'][0] * 2 ** 0.5 - 0.5) < 0.01, e_['rms'])
    check('9kHz は消える(折り返しなし、-60dB 以下)', d_['rms'][0] * 2 ** 0.5 < 0.0005, d_['rms'])

    # ---- Lofi 直接: 43秒を超えるもの ----
    page.click('#x-rate button[data-v="24000"]')
    pick(page, ['tkB', 'tkA'])
    check('長さの警告', not page.is_hidden('#x-warn') and '43秒' in page.text_content('#x-warn-t'), page.text_content('#x-warn-t'))
    page.click('#x-long button[data-v="skip"]')
    check('外すと1本', page.text_content('#x-go') == 'ダビングする(1本)', page.text_content('#x-go'))
    page.click('#x-long button[data-v="cut"]')
    dub(page)
    r = page.evaluate(INSPECT, [['card', 'Lofi-12XT', 'System', 'Pool', 'Audio', 'FR_' + date], 0.2, 0.8])
    bb = r.get('FR_20261215_002.wav', {})
    check('頭の43秒だけ(24kHz)', bb.get('frames') == 43 * 24000 and bb.get('rate') == 24000, bb.get('frames'))

    # ---- Lofi 変換経由: 48k / 24bit / 元のまま ----
    page.click('.preset[data-p="lofiConv"]')
    page.click('#x-pick'); time.sleep(0.3)
    check('Lofi 変換経由の書き出し先', page.text_content('#x-path') == 'card / Lofi-12XT / Convert /', page.text_content('#x-path'))
    pick(page, ['tkC', 'tkB'])
    check('40秒の警告', '40秒' in page.text_content('#x-warn-t'))
    page.screenshot(path='/tmp/dub.png', full_page=True)
    dub(page)
    r = page.evaluate(INSPECT, [['card', 'Lofi-12XT', 'Convert'], 0.2, 0.8])
    cc = r.get('FR_20261215_003.wav', {}); bb = r.get('FR_20261215_002.wav', {})
    check('48k・24bit・ステレオは左右そのまま(変換なし)', cc.get('rate') == 48000 and cc.get('bits') == 24 and cc.get('ch') == 2 and cc.get('frames') == 96000, cc)
    check('40秒に切る', bb.get('frames') == 40 * 48000 and bb.get('ch') == 1, bb.get('frames'))

    # MPC に回す
    pick(page, ['tkB'])
    page.click('#x-to-mpc')
    check('「MPC に回す」でプリセットが変わる', page.evaluate('window.__field.dubState.preset') == 'mpc' and page.is_hidden('#x-warn'), (page.evaluate('window.__field.dubState.preset'), page.is_hidden('#x-warn'), page.text_content('#x-warn-t')))

    # ---- Lofi-12XT が無いフォルダ ----
    page.click('.preset[data-p="lofiConv"]')
    page.evaluate(MOCK, ['phone'])
    page.click('#x-pick'); time.sleep(0.3)
    check('Lofi-12XT が無いと知らせる', 'Lofi-12XT フォルダが見つかりません' in page.text_content('#x-pathnote'))
    pick(page, ['tkA'])
    dub(page)
    r = page.evaluate(INSPECT, [['phone', 'Lofi-12XT', 'Convert'], 0.2, 0.8])
    check('中に Lofi-12XT/Convert を作って入れる', 'FR_20261215_001.wav' in r, list(r))

    # ---- 大きすぎる音は下げる ----
    page.click('.preset[data-p="mpc"]')
    pick(page, ['tkF'])
    dub(page)
    r = page.evaluate(INSPECT, [['usb', 'FieldRec', date], 0.2, 0.8])
    f_ = r.get('FR_20261215_006.wav', {})
    check('大きすぎる音は 0.98 以下に下げる(割れない)', f_.get('peak', 9) <= 0.98 and f_.get('peak') > 0.9, f_.get('peak'))
    check('下げた量を表示', 'dB 下げた' in page.text_content('#x-results'))
    page.click('#x-tame')
    dub(page)
    check('オフなら音割れを数えて知らせる', '音割れ' in page.text_content('#x-results'), page.text_content('#x-results'))
    page.click('#x-tame')

    # ---- 共有 ----
    page.evaluate('''() => { window.__shared = null; navigator.canShare = () => true; navigator.share = async (d) => { window.__shared = d.files.map((f) => [f.name, f.size, f.type]); }; }''')
    pick(page, ['tkA', 'tkE'])
    page.click('#x-share')
    page.wait_for_selector('#x-share-now:not([hidden])', timeout=30000)
    check('共有はもう一度押してから開く(押した直後でないと開けないため)', page.evaluate('window.__shared') is None)
    page.click('#x-share-now')
    page.wait_for_function('window.__shared !== null', timeout=30000)
    sh = page.evaluate('window.__shared')
    check('共有シートに WAV が2つ', len(sh) == 2 and all(x[2] == 'audio/wav' and x[1] > 1000 for x in sh), sh)

    check('共有のあとボタンが消える', page.is_hidden('#x-share-now'))
    # 共有は 50MB まで
    pick(page, ['tkB', 'tkA'])
    page.click('.preset[data-p="mpc"]'); pick(page, ['tkB'])
    page.evaluate(MAKE, ['tkG', 'FR_20261215_007', 200, 1, 300, 300, 0.3, -1])
    page.click('.tab[data-go=rec]'); page.click('.tab[data-go=dub]'); page.wait_for_selector('.pick-row[data-id="tkG"]')
    pick(page, ['tkG'])
    page.click('#x-share'); time.sleep(0.5)
    check('50MB を超える共有は断ってフォルダへ案内', '50MB' in page.text_content('#toast') and not page.evaluate('window.__field.dubState.running'), page.text_content('#toast'))

    # 2度押ししても1回だけ
    pick(page, ['tkA'])
    page.evaluate("document.getElementById('x-results').innerHTML = ''")
    page.evaluate("() => { const b = document.getElementById('x-go'); b.click(); b.click(); }")
    page.wait_for_function("!window.__field.dubState.running && document.getElementById('x-results').children.length > 0", timeout=30000)
    time.sleep(0.5)
    r = page.evaluate(INSPECT, [['usb', 'FieldRec', date], 0.2, 0.8])
    n1 = len([k for k in r if k.startswith('FR_20261215_001')])
    check('2度押ししてもダビングは1回', n1 == 3, sorted(r))

    # ---- 設定を覚えている ----
    page.click('.preset[data-p="lofiDirect"]')
    page.click('#x-rate button[data-v="12000"]')
    page.click('.preset[data-p="mpc"]'); page.click('#x-rate button[data-v="48000"]'); page.click('#x-bits button[data-v="16"]')
    time.sleep(0.3)
    page.reload(); page.wait_for_function("document.getElementById('rec-code').textContent.startsWith('FR_2')", timeout=10000)
    page.click('.tab[data-go=dub]'); page.wait_for_selector('.pick-row'); time.sleep(0.5)
    check('プリセットの値と最後の機材を覚えている', page.evaluate('window.__field.dubState.preset') == 'mpc' and page.get_attribute('#x-rate button[data-v="48000"]', 'aria-pressed') == 'true' and page.get_attribute('#x-bits button[data-v="16"]', 'aria-pressed') == 'true')
    check('フォルダも覚えている', page.text_content('#x-path') == f'usb / FieldRec / {date} /', page.text_content('#x-path'))
    page.click('#x-rate button[data-v="44100"]'); page.click('#x-bits button[data-v="24"]')

    # ---- 長い素材(10分)を途中でやめる・速さ ----
    page.evaluate(MAKE, ['tkL', 'FR_20261215_009', 600, 1, 220, 220, 0.3, 9])
    page.click('.tab[data-go=rec]'); page.click('.tab[data-go=dub]'); page.wait_for_selector('.pick-row[data-id="tkL"]')
    pick(page, ['tkL'])
    page.click('#x-go'); time.sleep(1.5)
    page.click('#x-cancel')
    page.wait_for_function("!window.__field.dubState.running", timeout=30000)
    r = page.evaluate(INSPECT, [['usb', 'FieldRec', date], 0.2, 0.8])
    check('やめると書きかけが残らない', 'FR_20261215_009.wav' not in r and '中止' in page.text_content('#x-results'), (list(r), page.text_content('#x-results')))
    page.evaluate('gc()'); heap0 = page.evaluate('performance.memory.usedJSHeapSize / 1048576')
    t0 = time.time(); dub(page, timeout=300000); el = time.time() - t0
    page.evaluate('gc()'); heap = page.evaluate('performance.memory.usedJSHeapSize / 1048576')
    check('10分を書き出してもメモリが増えない(+20MB未満)', heap - heap0 < 20, (round(heap0, 1), round(heap, 1)))
    r = page.evaluate(INSPECT, [['usb', 'FieldRec', date], 0.4, 0.5])
    L = r.get('FR_20261215_009.wav', {})
    check('10分 → 44.1k ステレオ 24bit', L.get('frames') == 600 * 44100 and abs(L['rms'][0] * 2 ** 0.5 - 0.3) < 0.003, (L.get('frames'), L.get('rms')))
    print(f'  (10分の書き出し: {el:.1f}秒)')

    check('エラーなし', not errors, errors)
    b.close()
srv.shutdown()
print('結果: ' + ('全て合格' if not fails else f'{len(fails)} 件失敗: {fails}'))
sys.exit(1 if fails else 0)
