"""FIELD ステップ1 の自動テスト(ヘッドレス Chrome + 仮想マイク): python3 tests/field_test.py <リポジトリの場所>"""
import http.server, threading, functools, sys, time
from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]
PORT = 8766
URL = f'http://127.0.0.1:{PORT}/field/index.html'

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()

fails = []
def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (' ' + str(info) if info != '' else ''))
    if not cond: fails.append(name)

TAKES = 'window.__field.listTakes()'
FILES = '''async () => { const r = await navigator.storage.getDirectory(); const d = await r.getDirectoryHandle('takes', {create:true});
  const o = {}; for await (const [n, h] of d.entries()) o[n] = (await h.getFile()).size; return o; }'''

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=[
        '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required', '--no-sandbox'])
    ctx = b.new_context(permissions=['microphone'], viewport={'width': 393, 'height': 851}, device_scale_factor=2.75, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)))
    page.on('console', lambda m: errors.append('console: ' + m.text) if m.type == 'error' else None)
    page.on('dialog', lambda d: d.accept())
    page.goto(f'http://127.0.0.1:{PORT}/tests/blank.html')
    page.evaluate('''() => new Promise((res, rej) => { const r = indexedDB.open('tape-field', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('takes', { keyPath: 'id' });
      r.onsuccess = () => { const t = r.result.transaction('takes', 'readwrite');
        t.objectStore('takes').put({ id: 'old1', code: 'FR_20261201_001', createdAt: 1, mode: 'mat', sampleRate: 48000, channels: 1, frames: 48000, markers: [], memo: '旧', peaks: [1, 2, 3], status: 'done', degrade: 0, worked: false });
        t.oncomplete = () => { r.result.close(); res(); }; t.onerror = () => rej(t.error); }; })''')
    page.goto(URL)
    page.wait_for_function("document.getElementById('rec-code').textContent.startsWith('FR_2')", timeout=10000)
    old = page.evaluate("window.__field.getTake('old1')")
    oldpk = page.evaluate("window.__field.getPeaks('old1').then(a => Array.from(a))")
    check('v1 のデータを v2 に移し替え', old and 'peaks' not in old and oldpk == [1, 2, 3], (old, oldpk))
    page.evaluate("indexedDB.open('tape-field', 3)")  # 開いたまま
    # 移し替え確認用の古い素材は、ファイルが無いので片付ける
    page.evaluate('''() => new Promise((res) => { const r = indexedDB.open('tape-field', 3); r.onsuccess = () => {
      const t = r.result.transaction(['takes', 'peaks'], 'readwrite'); t.objectStore('takes').delete('old1'); t.objectStore('peaks').delete('old1'); t.oncomplete = res; }; })''')
    code0 = page.text_content('#rec-code')
    check('次の名前が表示される', code0.endswith('_001'), code0)
    page.wait_for_function('navigator.serviceWorker.controller !== null', timeout=10000)
    time.sleep(1)
    check('初回インストールで再読み込みしない', page.evaluate('window.__field.VERSION') and page.text_content('#rec-code').endswith('_001'))
    check('版が表示される', page.text_content('#ver').startswith('field-'))

    # 1本目: REC → PLAY で録音、印を2つ、STOP
    page.click('#key-rec')
    check('REC で待機', 'armed' in page.get_attribute('#key-rec', 'class'))
    page.click('#key-play')
    page.wait_for_function("window.__field.S.phase === 'recording'", timeout=8000)
    check('録音中はモード切替できない', page.is_disabled('#mode-phone'))
    time.sleep(1.0); page.click('#key-mark')
    time.sleep(0.7)
    live = page.evaluate("window.__field.getTake(window.__field.S.session.take.id)")
    check('印は録音中にも保存される', len(live['markers']) == 1 and live['status'] == 'recording', live['markers'])
    page.click('.tab[data-go=shelf]')
    page.wait_for_timeout(200)
    page.click('.tab[data-go=rec]')
    time.sleep(0.3); page.click('#key-mark')
    time.sleep(0.6)
    check('印が2本表示', page.locator('#rec-strip .mk').count() == 2)
    check('時間が進む', page.text_content('#rec-time') in ('00:02', '00:03'), page.text_content('#rec-time'))
    page.click('#key-stop')
    page.wait_for_function("window.__field.S.phase === 'idle'", timeout=8000)
    t = page.evaluate(TAKES)
    check('1本保存', len(t) == 1 and t[0]['status'] == 'done', [(x['code'], x['status']) for x in t])
    t0 = t[0]
    sec = t0['frames'] / t0['sampleRate']
    check('長さ約2.6秒', 2.2 < sec < 3.2, sec)
    check('端末本来のサンプリング周波数で記録', t0['sampleRate'] in (44100, 48000), t0['sampleRate'])
    check('印2つ・時間順', len(t0['markers']) == 2 and 0 < t0['markers'][0] < t0['markers'][1] < t0['frames'], t0['markers'])
    pk = page.evaluate("window.__field.getPeaks('" + t0['id'] + "').then(a => Array.from(a))")
    check('波形の概略(0.1秒ごと・別保存)', abs(len(pk) - sec * 10) <= 2 and max(pk) > 0 and 'peaks' not in t0, len(pk))
    f = page.evaluate(FILES)
    check('ファイルサイズ = フレーム×4×ch', f.get(t0['id'] + '.f32') == t0['frames'] * 4 * t0['channels'], (f, t0['frames']))
    check('次の名前が _002', page.text_content('#rec-code').endswith('_002'))

    # 2本目: 端末の色モードで REC 長押し
    page.click('#mode-phone')
    box = page.locator('#key-rec').bounding_box()
    page.mouse.move(box['x'] + 10, box['y'] + 10); page.mouse.down(); time.sleep(0.8); page.mouse.up()
    page.wait_for_function("window.__field.S.phase === 'recording'", timeout=8000)
    time.sleep(1.2)
    page.click('#key-stop')
    page.wait_for_function("window.__field.S.phase === 'idle'", timeout=8000)
    t = page.evaluate(TAKES)
    check('2本目は端末の色で _002', len(t) == 2 and t[0]['mode'] == 'phone' and t[0]['code'].endswith('_002'), [(x['code'], x['mode']) for x in t])

    # PLAY 単独で最新を再生
    page.click('#key-play'); time.sleep(0.5)
    check('PLAY で最新を再生', page.evaluate('window.__field.player.playing()'))
    dur = page.evaluate('window.__field.player.el.duration')
    t = page.evaluate(TAKES)
    check('32bit float WAV をディスクから直接再生(長さが一致)', abs(dur - t[0]['frames'] / t[0]['sampleRate']) < 0.05, (dur, t[0]['frames'] / t[0]['sampleRate']))
    page.click('#key-stop')
    check('STOP で止まる', not page.evaluate('window.__field.player.playing()'))

    # 棚
    page.click('.tab[data-go=shelf]')
    page.wait_for_selector('.tapebtn')
    check('棚に2本', page.locator('.tapebtn').count() == 2)
    page.click('.fchip[data-f=worked]'); time.sleep(0.3)
    check('加工済みは0本で空表示', page.locator('.tapebtn').count() == 0 and page.is_visible('#shelf-empty'))
    page.click('.fchip[data-f=all]'); time.sleep(0.3)

    # 切る・いじる画面: 再生・メモ・消す
    page.locator('.tapebtn').nth(1).click()
    page.wait_for_selector('#screen-edit:not([hidden])')
    check('いじる画面に印の数', '印 2' in page.text_content('#e-range'), page.text_content('#e-range'))
    check('ボタン名は PLAY', page.text_content('#e-play') == 'PLAY')
    page.click('#e-play'); time.sleep(0.5)
    check('再生中', page.evaluate('window.__field.player.playing()') and page.text_content('#e-play') == 'PAUSE')
    page.fill('#e-memo', '漁港の朝<テスト>')
    page.click('#e-back')
    page.wait_for_selector('#screen-shelf:not([hidden])'); time.sleep(0.5)
    check('棚に戻ると再生停止', not page.evaluate('window.__field.player.playing()'))
    check('メモが保存され棚に出る(エスケープ済み)', page.locator('.tapebtn .memo', has_text='漁港の朝<テスト>').count() == 1)
    page.locator('.tapebtn').nth(0).click()
    page.wait_for_selector('#screen-edit:not([hidden])')
    page.click('#e-del')
    page.wait_for_selector('#screen-shelf:not([hidden])')
    time.sleep(0.4)
    t = page.evaluate(TAKES); f = page.evaluate(FILES)
    check('消すと1本に', len(t) == 1 and len(f) == 1, (len(t), f))

    # 開始中に STOP を押すと、断片を残さずに取り消す
    page.click('.tab[data-go=rec]')
    n_before = len(page.evaluate(TAKES))
    page.click('#key-rec')
    page.evaluate("document.getElementById('key-play').click(); document.getElementById('key-stop').click();")
    page.wait_for_function("window.__field.S.phase === 'idle'", timeout=8000)
    time.sleep(0.3)
    check('開始中の取り消しでカセットを作らない', len(page.evaluate(TAKES)) == n_before and '取り消し' in page.text_content('#toast'), page.text_content('#toast'))
    check('取り消し後にファイルも残らない', len(page.evaluate(FILES)) == n_before)

    # 録音中は棚から試聴できない
    page.click('#key-rec'); page.click('#key-play')
    page.wait_for_function("window.__field.S.phase === 'recording'", timeout=8000)
    page.click('.tab[data-go=shelf]'); page.wait_for_selector('.tapebtn')
    page.locator('.tapebtn').first.click(); page.wait_for_selector('#screen-edit:not([hidden])')
    page.click('#e-play'); time.sleep(0.3)
    check('録音中は再生しない', not page.evaluate('window.__field.player.playing()') and '録音中は再生できません' in page.text_content('#toast'))
    page.click('.tab[data-go=rec]')
    page.click('#key-stop')
    page.wait_for_function("window.__field.S.phase === 'idle'", timeout=8000)
    page.click('.tab[data-go=shelf]'); page.wait_for_selector('.tapebtn')
    page.locator('.tapebtn').first.click(); page.wait_for_selector('#screen-edit:not([hidden])')
    page.click('#e-del'); page.wait_for_selector('#screen-shelf:not([hidden])')
    page.click('.tab[data-go=rec]')

    # 録音中に画面を離れると止めて保存
    page.click('.tab[data-go=rec]')
    page.click('#key-rec'); page.click('#key-play')
    page.wait_for_function("window.__field.S.phase === 'recording'", timeout=8000)
    time.sleep(1.0)
    page.evaluate("Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true}); document.dispatchEvent(new Event('visibilitychange'))")
    page.wait_for_function("window.__field.S.phase === 'idle'", timeout=8000)
    page.evaluate("Object.defineProperty(document, 'visibilityState', {value: 'visible', configurable: true})")
    t = page.evaluate(TAKES)
    check('画面を離れたら保存', len(t) == 2 and t[0]['status'] == 'done' and t[0]['frames'] > 0)

    # 録音中に落ちた場合の復元(録音中に再読み込み)
    page.click('#key-rec'); page.click('#key-play')
    page.wait_for_function("window.__field.S.phase === 'recording'", timeout=8000)
    time.sleep(0.5); page.click('#key-mark')
    time.sleep(3.5)  # 保存係は3秒ごとに書き出しを確定する
    page.reload()
    page.wait_for_function('window.__field', timeout=10000)
    for _ in range(40):  # 復元は前の画面の鍵が外れてから行われるので、少し待つ
        t = page.evaluate(TAKES)
        if all(x['status'] == 'done' for x in t): break
        time.sleep(0.25)
    check('落ちた録音を復元', len(t) == 3 and len(t[0]['markers']) == 1 and t[0].get('recovered') and t[0]['frames'] > 48000, [(x['code'], x.get('recovered'), x['frames']) for x in t])

    # 迷子ファイル: 空なら消す、中身があれば復元する
    page.evaluate('''async () => { const r = await navigator.storage.getDirectory(); const d = await r.getDirectoryHandle('takes');
      await d.getFileHandle('empty.f32', {create:true});
      const h = await d.getFileHandle('stray.f32', {create:true}); const w = await h.createWritable(); await w.write(new Float32Array(48000)); await w.close(); }''')
    page.reload(); page.wait_for_function('window.__field'); time.sleep(1.5)
    f = page.evaluate(FILES)
    stray = page.evaluate("window.__field.getTake('stray')")
    check('空の迷子ファイルは消す', 'empty.f32' not in f, f)
    check('中身のある迷子ファイルは復元', 'stray.f32' in f and stray and stray['status'] == 'done' and stray['frames'] == 48000, stray)

    # オフラインで開ける
    page.wait_for_function('navigator.serviceWorker.controller !== null', timeout=10000)
    ctx.set_offline(True)
    page.reload()
    check('オフラインで開ける', page.is_visible('#key-rec'))
    ctx.set_offline(False)

    page.screenshot(path='/tmp/field_rec.png')
    page.click('.tab[data-go=shelf]'); page.wait_for_selector('.tapebtn'); time.sleep(0.3)
    page.screenshot(path='/tmp/field_shelf.png')
    page.locator('.tapebtn').first.click(); page.wait_for_selector('#screen-edit:not([hidden])'); time.sleep(0.3)
    page.screenshot(path='/tmp/field_edit.png', full_page=True)
    real = [e for e in errors if 'favicon' not in e]
    check('JSエラーなし', not real, real[:5])
    b.close()

srv.shutdown()
print('\n結果:', '全て合格' if not fails else f'{len(fails)} 件失敗: {fails}')
sys.exit(1 if fails else 0)
