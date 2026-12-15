"""いじる画面の操作テスト(つまみ・細かく動かす・拡大・微調整・ループ): python3 tests/edit_test.py <リポジトリの場所>"""
import http.server, threading, functools, sys, time
from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]
PORT = 8768
URL = f'http://127.0.0.1:{PORT}/field/index.html'

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()

fails = []
def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (' ' + str(info) if info != '' else ''))
    if not cond: fails.append(name)

MAKE = '''async ([id, secs, created]) => {
  const sr = 48000, n = sr * secs;
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('takes', { create: true });
  const w = await (await dir.getFileHandle(id + '.f32', { create: true })).createWritable();
  const x = new Float32Array(sr);
  for (let k = 0; k < secs; k++) {
    for (let i = 0; i < sr; i++) x[i] = 0.4 * Math.sin(2 * Math.PI * (110 + 20 * k) * i / sr);
    await w.write(x);
  }
  await w.close();
  const db = await import('./lib/db.js');
  await db.putTake({ id, code: 'FR_20261215_0' + id.slice(-2), createdAt: created, mode: 'mat', sampleRate: sr, channels: 1,
    frames: n, markers: [], memo: id, status: 'done', degrade: 0, worked: false });
  const pk = new Uint8Array(secs * 10).fill(100);
  await db.putPeaks(id, pk);
}'''
ST = 'window.__field.editState'
PL = 'window.__field.player'

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox', '--autoplay-policy=no-user-gesture-required'])
    ctx = b.new_context(viewport={'width': 393, 'height': 851}, device_scale_factor=2.75)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)))
    page.on('console', lambda m: errors.append('console: ' + m.text) if m.type == 'error' else None)
    page.goto(URL)
    page.wait_for_function("document.getElementById('rec-code').textContent.startsWith('FR_2')", timeout=10000)
    page.evaluate(MAKE, ['tk10', 10, 2000])
    page.evaluate(MAKE, ['tk70', 70, 1000])
    page.click('.tab[data-go=shelf]'); page.wait_for_selector('.tapebtn')
    page.locator('.tapebtn').first.click(); page.wait_for_selector('#screen-edit:not([hidden])'); time.sleep(0.3)
    check('10秒の素材が開く', page.evaluate(ST + '.take.id') == 'tk10')
    sr = 48000; N = 10 * sr

    # つまみは画面の端から離れている(端からのスワイプで戻らないように)
    bl = page.locator('#e-h-l').bounding_box(); br = page.locator('#e-h-r').bounding_box()
    check('左つまみが画面左端から18px以上内側', bl['x'] >= 18, bl['x'])
    check('右つまみが画面右端から18px以上内側', 393 - (br['x'] + br['width']) >= 18, 393 - (br['x'] + br['width']))
    ed = page.locator('#e-editor').bounding_box(); W = ed['width']
    row = page.locator('#e-tabs').bounding_box()
    y = row['y'] + row['height'] / 2

    # 帯の中ほどから引いても、近い方(左)が相対で動く
    page.mouse.move(ed['x'] + W * 0.3, y); page.mouse.down()
    page.mouse.move(ed['x'] + W * 0.3 + 40, y, steps=5); page.mouse.up()
    t0 = page.evaluate(ST + '.trim[0]')
    check('帯のどこを引いても近いつまみが相対で動く', abs(t0 - 40 / W * N) < N * 0.01, (t0, 40 / W * N))

    # 下に引くと細かく(×1/16)
    page.mouse.move(ed['x'] + W * 0.9, y); page.mouse.down()
    page.mouse.move(ed['x'] + W * 0.9, y + 130, steps=4)
    page.mouse.move(ed['x'] + W * 0.9 - 80, y + 130, steps=8)
    txt = page.text_content('#e-range')
    page.mouse.up()
    t1 = page.evaluate(ST + '.trim[1]')
    check('下に引くと×1/16で細かく動く', abs((N - t1) - 80 / W * N / 16) < N * 0.002, (N - t1, 80 / W * N / 16))
    check('細かさが表示される', '×1/16' in txt, txt)

    # 微調整: 始まりを 0.1秒・0.01秒
    page.click('#e-pick button[data-p="0"]')
    before = page.evaluate(ST + '.trim[0]')
    page.click('.nudge[data-d="0.1"]'); page.click('.nudge[data-d="0.01"]'); page.click('.nudge[data-d="-0.01"]')
    time.sleep(0.2)
    check('微調整 +0.1秒(4800サンプル)', page.evaluate(ST + '.trim[0]') - before == 4800, page.evaluate(ST + '.trim[0]') - before)

    # 拡大・区間に寄る・表示を動かす
    page.click('#e-z-in'); time.sleep(0.4)
    v = page.evaluate(ST + '.view')
    check('＋で表示が1/4', abs((v[1] - v[0]) - N / 4) <= 2, v)
    page.click('#e-z-fit'); time.sleep(0.4)
    v = page.evaluate(ST + '.view'); tr = page.evaluate(ST + '.trim')
    check('区間に寄ると区間が収まる', v[0] <= tr[0] and v[1] >= tr[1] and (v[1] - v[0]) < N, (v, tr))
    page.click('#e-z-in'); page.click('#e-z-in'); time.sleep(0.6)
    v = page.evaluate(ST + '.view')
    span = v[1] - v[0]
    page.mouse.move(ed['x'] + W * 0.6, ed['y'] + 50); page.mouse.down(); page.mouse.move(ed['x'] + W * 0.2, ed['y'] + 50, steps=6); page.mouse.up()
    v2 = page.evaluate(ST + '.view')
    check('波形を横に引くと表示が動く', abs((v2[0] - v[0]) - 0.4 * span) < span * 0.03, (v, v2))
    check('細かい波形に置き換わる(400列)', page.evaluate("document.querySelector('#e-wave path').getAttribute('d').split('M').length") > 300)
    page.screenshot(path='/tmp/edit_zoom.png')

    # 表示の外につまみを引くと、表示がついてくる
    page.click('#e-z-all'); time.sleep(0.2)
    # 「ここ」: カーソルの位置を終わりに
    page.mouse.click(ed['x'] + W * 0.5, ed['y'] + 50)
    cur = page.evaluate(ST + '.cursor')
    page.click('#e-pick button[data-p="1"]'); page.click('#e-here'); time.sleep(0.2)
    check('「ここ」で終わりをカーソル位置に', page.evaluate(ST + '.trim[1]') == cur, (cur, page.evaluate(ST + '.trim[1]')))

    # ループ再生(つなぎ目なし): 0.5秒の区間を2秒鳴らしても止まらず、区間の中にいる
    page.evaluate(ST + '.trim = [48000, 72000]'); page.evaluate(ST + '.cursor = 48000')
    page.click('#e-loop')
    page.click('#e-play'); time.sleep(2.0)
    pos = page.evaluate('window.__field.player.position()')
    check('ループ中は鳴り続ける', page.evaluate('window.__field.player.playing()') and page.evaluate(ST + '.loopKind') == 'seamless', page.evaluate(ST + '.loopKind'))
    check('ループの位置は区間の中', 1.0 <= pos <= 1.5, pos)
    # ループ中に区間を変えると追従
    page.click('#e-pick button[data-p="1"]'); page.click('.nudge[data-d="0.1"]'); time.sleep(0.6)
    check('区間を変えるとループし直す', page.evaluate('window.__field.player.loop && window.__field.player.loop.dur') and abs(page.evaluate('window.__field.player.loop.dur') - 0.6) < 0.01, page.evaluate('window.__field.player.loop && window.__field.player.loop.dur'))
    page.click('#e-play'); time.sleep(0.2)
    check('止めると止まる', not page.evaluate('window.__field.player.playing()') and page.text_content('#e-play') == 'PLAY')
    # ループをオフ: 区間の終わりで止まる
    page.click('#e-loop'); page.evaluate(ST + '.cursor = 48000')
    page.click('#e-play'); time.sleep(1.2)
    check('ループなしは区間の終わりで止まる', not page.evaluate('window.__field.player.playing()'))

    # 60秒を超える区間のループ(頭に戻る方式)
    page.click('#e-back'); page.wait_for_selector('#screen-shelf:not([hidden])')
    page.locator('.tapebtn').nth(1).click(); page.wait_for_selector('#screen-edit:not([hidden])'); time.sleep(0.3)
    check('70秒の素材が開く', page.evaluate(ST + '.take.id') == 'tk70')
    page.evaluate(ST + '.trim = [0, 48000 * 65]'); page.evaluate(ST + '.cursor = 48000 * 64')
    page.click('#e-loop')
    page.click('#e-play'); time.sleep(2.0)
    pos = page.evaluate('window.__field.player.position()')
    check('長い区間のループは頭に戻る', page.evaluate('window.__field.player.playing()') and pos < 2.0 and page.evaluate(ST + '.loopKind') == 'seek', (pos, page.evaluate(ST + '.loopKind')))
    page.click('#e-play')
    page.click('#e-loop')
    page.screenshot(path='/tmp/edit_full.png', full_page=True)

    # 録音タブに移ると止まる
    page.click('#e-play'); time.sleep(0.3)
    page.click('.tab[data-go=rec]'); time.sleep(0.3)
    check('画面を移ると再生が止まる', not page.evaluate('window.__field.player.playing()'))

    # ---- 0.7.0: 再生が途中で止まる問題・ルーラー・キー ----
    page.click('.tab[data-go=shelf]'); page.wait_for_selector('.tapebtn')
    page.locator('.tapebtn[data-id="tk10"]').click(); page.wait_for_selector('#screen-edit:not([hidden])'); time.sleep(0.3)
    page.evaluate("window.__wl = 0; Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async () => { window.__wl++; const l = new EventTarget(); l.release = async () => {}; return l; } } })")
    page.evaluate(ST + '.trim = [0, 48000 * 2]'); page.evaluate(ST + '.cursor = 0'); page.evaluate(ST + '.loop = false')
    page.click('#e-play'); time.sleep(0.4)
    check('再生中は画面を消さない(wake lock)', page.evaluate('window.__wl') >= 1, page.evaluate('window.__wl'))
    check('再生中は PAUSE と表示', page.text_content('#e-play') == 'PAUSE')
    # 再生中に終わりを伸ばすと、古い終わりで止まらない
    page.click('#e-pick button[data-p="1"]')
    for _ in range(30): page.click('.nudge[data-d="0.1"]')
    time.sleep(2.2)
    check('終わりを伸ばすと、そのまま鳴り続ける', page.evaluate(PL + '.playing()') and page.evaluate(PL + '.position()') > 2.1, page.evaluate(PL + '.position()'))
    # 一時停止 → 続きから
    page.click('#e-play'); pos = page.evaluate(ST + '.cursor') / 48000
    check('PAUSE で止めた位置を覚える', 2.0 < pos < 5.0, pos)
    page.click('#e-play'); time.sleep(0.3)
    check('PLAY で続きから', page.evaluate(PL + '.position()') >= pos - 0.05, page.evaluate(PL + '.position()'))
    page.click('#e-stop'); time.sleep(0.2)
    check('STOP で止めて区間の頭へ', not page.evaluate(PL + '.playing()') and page.evaluate(ST + '.cursor') == page.evaluate(ST + '.trim[0]'))
    # ほかの音に止められたら、止まったと分かる
    page.click('#e-play'); time.sleep(0.3)
    page.evaluate(PL + '.el.pause()'); time.sleep(0.3)
    check('外から止められたら止まった表示に', not page.evaluate(ST + '.playing') and page.text_content('#e-play') == 'PLAY' and '止められました' in page.text_content('#toast'), page.text_content('#toast'))
    # ルーラー: 目盛りがあり、触った位置へ
    check('ルーラーに目盛りの数字', page.locator('#e-ticks b').count() >= 3, page.locator('#e-ticks b').count())
    page.evaluate(ST + '.trim = [0, 480000]'); page.evaluate("window.__field.editState.view = [0, 480000]")
    page.click('#e-pick button[data-p="0"]'); page.click('.nudge[data-d="0.01"]')  # 描き直し
    rb = page.locator('#e-ruler').bounding_box()
    page.mouse.click(rb['x'] + rb['width'] * 0.5, rb['y'] + rb['height'] / 2)
    cur = page.evaluate(ST + '.cursor') / 48000
    check('ルーラーを触るとその位置へ', 4.6 < cur < 5.4, cur)
    page.click('#e-loop')
    check('ループ中は区間の上に LOOP の帯', not page.is_hidden('#e-loopbar') and page.evaluate("document.getElementById('e-editor').classList.contains('looping')"))
    page.click('#e-loop')
    # 全体の帯を引くと表示が動く(拡大中)
    page.click('#e-z-in'); time.sleep(0.2)
    v = page.evaluate(ST + '.view'); ob = page.locator('#e-over').bounding_box()
    vc = ob['x'] + ob['width'] * ((v[0] + v[1]) / 2 / 480000)
    page.mouse.move(vc, ob['y'] + 10); page.mouse.down(); page.mouse.move(vc + ob['width'] * 0.3, ob['y'] + 10, steps=5); page.mouse.up()
    v2 = page.evaluate(ST + '.view')
    check('全体の帯を引くと表示が動く', v2[0] - v[0] > 480000 * 0.25, (v, v2))
    page.click('#e-z-all')
    # 始/終の帯をタップすると近いつまみがその位置へ
    tb = page.locator('#e-tabs').bounding_box(); eb = page.locator('#e-editor').bounding_box()
    page.mouse.click(eb['x'] + eb['width'] * 0.8, tb['y'] + tb['height'] / 2)
    t1 = page.evaluate(ST + '.trim[1]') / 48000
    check('帯をタップすると近いつまみがその位置へ', 7.6 < t1 < 8.4, t1)
    # 印を選ぶと MARK が ×MARK に
    page.click('#e-addmark'); time.sleep(0.1)
    check('足した直後は MARK のまま(連打で消えない)', not page.is_hidden('#e-addmark') and page.evaluate(ST + '.take.markers.length') == 1)
    page.click('#e-addmark'); time.sleep(0.1)  # すぐ近くには足さない(トーストだけ)
    mk = page.evaluate(ST + '.take.markers[0]'); eb = page.locator('#e-editor').bounding_box(); vv = page.evaluate(ST + '.view')
    page.mouse.click(eb['x'] + eb['width'] * (mk - vv[0]) / (vv[1] - vv[0]), eb['y'] + 50)
    check('波形の上で印をタップすると ×MARK に変わる', page.is_hidden('#e-addmark') and not page.is_hidden('#e-delmark'))
    page.click('#e-delmark')
    check('×MARK で消すと MARK に戻る', not page.is_hidden('#e-addmark') and page.is_hidden('#e-delmark'))
    check('キーは画面の下に固定', page.evaluate("getComputedStyle(document.getElementById('e-deck')).position") == 'fixed')
    page.screenshot(path='/tmp/edit_deck.png')

    check('エラーなし', not errors, errors)
    b.close()
srv.shutdown()
print('結果: ' + ('全て合格' if not fails else f'{len(fails)} 件失敗: {fails}'))
sys.exit(1 if fails else 0)
