"""チェーン(フェーズ2)の画面テスト: python3 tests/chain_test.py <リポジトリの場所>"""
import http.server, threading, functools, sys, time
from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]
PORT = 8770
URL = f'http://127.0.0.1:{PORT}/field/index.html'

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()

fails = []
def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (' ' + str(info) if info != '' else ''))
    if not cond: fails.append(name)

MAKE = '''async ([id, code, secs, f, created]) => {
  const sr = 48000, n = Math.round(sr * secs);
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('takes', { create: true });
  const w = await (await dir.getFileHandle(id + '.f32', { create: true })).createWritable();
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.4 * Math.sin(2 * Math.PI * f * i / sr) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * i / sr));
  await w.write(x); await w.close();
  const db = await import('./lib/db.js');
  await db.putTake({ id, code, createdAt: created, mode: 'mat', sampleRate: sr, channels: 1, frames: n, markers: [sr * 1, sr * 2], memo: 'テスト ' + id, status: 'done', degrade: 0, worked: false });
  await db.putPeaks(id, new Uint8Array(Math.ceil(secs * 10)).fill(90));
}'''
ST = 'window.__field.editState'
PL = 'window.__field.player'

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox', '--autoplay-policy=no-user-gesture-required'])
    ctx = b.new_context(viewport={'width': 393, 'height': 851}, device_scale_factor=2.75, has_touch=True)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)))
    page.on('console', lambda m: errors.append('console: ' + m.text) if m.type == 'error' else None)
    page.on('dialog', lambda d: d.accept())
    page.goto(URL)
    page.wait_for_function("document.getElementById('rec-code').textContent.startsWith('FR_2')", timeout=10000)
    page.evaluate(MAKE, ['tk1', 'FR_20261215_001', 4, 440, 2])
    page.evaluate(MAKE, ['tk2', 'FR_20261215_002', 3, 900, 1])
    page.click('.tab[data-go=shelf]'); page.wait_for_selector('.tapebtn')
    page.locator('.tapebtn').first.click(); page.wait_for_selector('#screen-edit:not([hidden])'); time.sleep(0.3)

    check('チェーンは最初は空', page.locator('#c-list .mod').count() == 0 and not page.is_hidden('#c-empty'))
    check('加工ボタンはチェーンが空なら押せない', page.is_disabled('#c-fx'))
    # +時間 → メニュー → ピッチと速度
    page.click('#c-add button[data-k="time"]')
    check('+時間で6つのメニュー', page.locator('#c-menu button').count() == 6)
    page.click('#c-menu button[data-t="pitch"]')
    check('モジュールが積まれて開く', page.locator('#c-list .mod.open').count() == 1)
    check('作るボタンの名前が変わる', page.text_content('#e-make') == 'チェーンをかけて作る')
    # つまみを上に回す(速度を上げる)
    page.locator('.mod.open .knob').scroll_into_view_if_needed()
    kb = page.locator('.mod.open .knob').bounding_box()
    page.mouse.move(kb['x'] + 44, kb['y'] + 44); page.mouse.down(); page.mouse.move(kb['x'] + 44, kb['y'] + 44 - 50, steps=5); page.mouse.up()
    sp = page.evaluate(ST + '.chain[0].params.speed')
    check('つまみを上に回すと速くなる(50pxで1/4回転)', 1.9 < sp < 2.1, sp)
    # 再生 → 加工後の音
    page.click('#e-play')
    page.wait_for_function(PL + '.playing()', timeout=15000)
    time.sleep(0.3)
    check('加工後の音を再生', page.evaluate(ST + '.pv') and '加工後' in page.text_content('#c-status'), page.text_content('#c-status'))
    dur = page.evaluate(ST + '.playEnd')
    check('加工後の長さ(4秒÷速度)', abs(dur - 4 / sp) < 0.05, (dur, 4 / sp))
    # 素の音と聴き比べ
    page.click('#c-fx'); time.sleep(0.4)
    check('加工オフで素の音に切り替わる', not page.evaluate(ST + '.pv') and page.evaluate(PL + '.playing()'))
    page.click('#c-fx'); time.sleep(0.6)
    check('加工オンで戻る', page.evaluate(ST + '.pv') and page.evaluate(PL + '.playing()'))
    # 鳴らしながらつまみを回すと計算し直す
    page.keyboard.press('Tab')
    page.evaluate("document.querySelector('.mod.open .knob').focus()")
    for _ in range(5): page.keyboard.press('ArrowDown')
    time.sleep(1.2)
    sp2 = page.evaluate(ST + '.chain[0].params.speed')
    dur2 = page.evaluate(ST + '.playEnd')
    check('鳴らしながら変えると計算し直す', abs(dur2 - 4 / sp2) < 0.05 and page.evaluate(PL + '.playing()'), (dur2, 4 / sp2))
    page.click('#e-play'); time.sleep(0.2)

    # XYパッド(独立モード)
    page.click('.mod.open .seg[data-k="mode"] button[data-v="indep"]')
    page.click('.mod.open .lvl[data-l="xy"]')
    page.locator('.mod.open .xy').scroll_into_view_if_needed()
    xy = page.locator('.mod.open .xy').bounding_box()
    page.mouse.click(xy['x'] + xy['width'] * 0.5, xy['y'] + xy['height'] * 0.25)
    pr = page.evaluate(ST + '.chain[0].params')
    check('XYパッドで速度とピッチ', abs(pr['pitch'] - 12) < 0.6 and abs(pr['speed'] - 1) < 0.05, pr)
    page.click('.mod.open .lvl[data-l="detail"]')
    check('詳細にスライダー', page.locator('.mod.open .details input[type=range]').count() == 2)

    # 2つ目: 伸縮、3つ目: リバース → 並べ替え
    page.click('#c-add button[data-k="time"]'); page.click('#c-menu button[data-t="stretch"]')
    page.click('#c-add button[data-k="time"]'); page.click('#c-menu button[data-t="reverse"]')
    check('3つ積める', page.locator('#c-list .mod').count() == 3)
    page.evaluate("window.__field.editState.chain.length")
    # 長押しで一番下(リバース)を一番上へ
    page.locator('#c-list .mod.open .mod-head').click()  # 閉じて並びを短くする
    heads = page.locator('#c-list .mod-head')
    heads.nth(0).scroll_into_view_if_needed()
    h3 = heads.nth(2).bounding_box(); h1 = heads.nth(0).bounding_box()
    page.mouse.move(h3['x'] + 60, h3['y'] + 20); page.mouse.down(); time.sleep(0.6)
    page.mouse.move(h3['x'] + 60, h1['y'] - 10, steps=10); page.mouse.up(); time.sleep(0.2)
    order = page.evaluate(ST + ".chain.map(m => m.type)")
    check('長押しで並べ替え', order == ['reverse', 'pitch', 'stretch'], order)
    # オフ・外す
    page.locator('#c-list .mod').nth(2).locator('.mod-on').click()
    check('オフにできる', page.evaluate(ST + '.chain[2].on') is False)
    page.locator('#c-list .mod').nth(2).locator('.mod-x').click()
    check('外せる', page.evaluate(ST + '.chain.length') == 2)
    time.sleep(0.5)
    saved = page.evaluate("window.__field.getTake('tk1').then(t => t.edit.chain.map(m => m.type))")
    check('チェーンはカセットに保存される', saved == ['reverse', 'pitch'], saved)

    # 速度カーブを描く
    page.click('#c-add button[data-k="time"]'); page.click('#c-menu button[data-t="curve"]')
    page.locator('.mod.open canvas.cv').scroll_into_view_if_needed()
    cv = page.locator('.mod.open canvas.cv').bounding_box()
    page.mouse.move(cv['x'] + 5, cv['y'] + cv['height'] * 0.5); page.mouse.down()
    page.mouse.move(cv['x'] + cv['width'] - 5, cv['y'] + 10, steps=12); page.mouse.up()
    pts = page.evaluate(ST + '.chain[2].params.points')
    check('指で描いたカーブ(右上がり)', pts[0] < 0.3 and pts[-1] > 1.5, pts)
    page.screenshot(path='/tmp/chain1.png', full_page=True)

    # チェーンをかけて作る
    page.click('#e-make')
    page.wait_for_function("document.getElementById('toast').textContent.includes('作りました')", timeout=30000)
    t = page.evaluate('window.__field.listTakes()')
    made = [x for x in t if x.get('parent') == 'tk1']
    check('チェーンをかけて1本できる', len(made) == 1 and made[0]['recipe']['chain'] and len(made[0]['recipe']['chain']) == 3, [(x['code'], x['frames']) for x in made])
    # 加工オフで作ると、ただの切り出し
    page.click('#c-fx')
    check('加工オフなら「この区間で作る」', page.text_content('#e-make') == 'この区間で作る')
    page.click('#e-make')
    for _ in range(100):
        if len([x for x in page.evaluate('window.__field.listTakes()') if x.get('parent') == 'tk1']) == 2: break
        time.sleep(0.2)
    t = page.evaluate('window.__field.listTakes()')
    plain = [x for x in t if x.get('parent') == 'tk1' and not x['recipe'].get('chain')]
    check('加工オフで作ると元の長さ', len(plain) == 1 and plain[0]['frames'] == 4 * 48000, [(x['frames'], bool(x['recipe'].get('chain'))) for x in t if x.get('parent') == 'tk1'])
    page.click('#c-fx')

    # 印で切る + チェーン → 各断片にかかる
    page.click('#e-split')
    page.wait_for_function("document.getElementById('toast').textContent.includes('本に切りました')", timeout=30000)
    t = page.evaluate('window.__field.listTakes()')
    check('印で切ると各断片にチェーン', len([x for x in t if x.get('parent') == 'tk1' and x['recipe'].get('chain') and x['memo'][-1] in 'ABC']) == 3)

    # 開き直してもチェーンが残る
    page.click('#e-back'); page.wait_for_selector('#screen-shelf:not([hidden])')
    page.locator('.tapebtn[data-id="tk1"]').click(); page.wait_for_selector('#screen-edit:not([hidden])'); time.sleep(0.3)
    check('開き直してもチェーンが残る', page.locator('#c-list .mod').count() == 3)
    # 別のカセットはチェーン空
    page.click('#e-back'); page.locator('.tapebtn[data-id="tk2"]').click(); page.wait_for_selector('#screen-edit:not([hidden])'); time.sleep(0.3)
    check('別のカセットは別のチェーン', page.locator('#c-list .mod').count() == 0)

    # ループで加工後を鳴らす(つなぎ目なし)
    page.click('#c-add button[data-k="time"]'); page.click('#c-menu button[data-t="loop"]')
    page.click('#e-loop'); page.click('#e-play')
    page.wait_for_function(PL + '.playing()', timeout=15000); time.sleep(1.0)
    check('加工後の音をつなぎ目なしでループ', page.evaluate(ST + '.loopKind') == 'seamless' and page.evaluate(ST + '.pv'))
    page.click('#e-play'); page.click('#e-loop')
    page.click('.tab[data-go=rec]'); time.sleep(0.3)
    check('画面を移ると止まる', not page.evaluate(PL + '.playing()'))
    check('エラーなし', not errors, errors)
    b.close()
srv.shutdown()
print('結果: ' + ('全て合格' if not fails else f'{len(fails)} 件失敗: {fails}'))
sys.exit(1 if fails else 0)
