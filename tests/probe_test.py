"""試験ページの自動テスト(ヘッドレス Chrome + 仮想マイク)"""
import http.server, threading, functools, json, sys, time
from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]
PORT = 8765

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()

fails = []
def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (' ' + str(info) if info else ''))
    if not cond: fails.append(name)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=[
        '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required', '--no-sandbox'])
    ctx = b.new_context(permissions=['microphone'])
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)))
    page.on('console', lambda m: errors.append('console.' + m.type + ': ' + m.text) if m.type == 'error' else None)
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_function('navigator.serviceWorker && navigator.serviceWorker.controller !== undefined', timeout=10000)
    time.sleep(1)
    r = page.evaluate('window.__probe.results')
    check('install 判定あり', 'install' in r['items'], r['items'].get('install'))

    # WAV の書き出しが正しく読めるか(24bit / 16bit、モノ / ステレオ)
    ok = page.evaluate('''async () => {
      const c = new OfflineAudioContext(1, 4800, 48000); // 48kHz のまま読む(再生用の設定に影響されない)
      const out = [];
      for (const bits of [16, 24]) for (const ch of [1, 2]) {
        const n = 4800, a = [];
        for (let k = 0; k < ch; k++) { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = 0.5 * Math.sin(2*Math.PI*440*i/48000); a.push(x); }
        const blob = window.__probe.encodeWav(a, 48000, bits);
        const buf = await c.decodeAudioData(await blob.arrayBuffer());
        const d = buf.getChannelData(0);
        let err = 0; for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(d[i] - a[0][i]));
        out.push({ bits, ch, len: buf.length, chs: buf.numberOfChannels, err });
      }
      return out;
    }''')
    for o in ok:
        tol = 1e-4 if o['bits'] == 16 else 1e-6
        check(f"WAV {o['bits']}bit {o['ch']}ch", o['len'] == 4800 and o['chs'] == o['ch'] and o['err'] < tol, o)

    # 録音(素材)
    page.click('#btn-rec-raw')
    page.wait_for_function('window.__probe.results.items.mic && window.__probe.results.items.mic.raw', timeout=15000)
    m = page.evaluate('window.__probe.results.items.mic')
    check('素材の録音 約5秒', 4.5 < m['raw']['seconds'] < 5.6, m['raw'])
    check('素材の録音で音が入っている', m['raw']['peakDb'] > -60, m['raw']['peakDb'])
    check('素材の再生プレイヤー表示', page.is_visible('#a-raw'))
    # 録音(端末の色)
    page.click('#btn-rec-phone')
    page.wait_for_function('window.__probe.results.items.mic.phone', timeout=15000)
    m = page.evaluate('window.__probe.results.items.mic')
    check('端末の色の録音 約5秒', 4.5 < m['phone']['seconds'] < 5.6, m['phone'])
    check('処理オン指定が反映', m['phone']['echoCancellation'] is True, m['phone'])
    check('素材→端末の色の順でも判定がOKのまま', m['status'] == 'ok', m['status'])
    # 二重実行の防止: 録音中はボタンが押せない
    page.click('#btn-rec-raw'); time.sleep(0.3)
    check('録音中はボタン無効', page.is_disabled('#btn-rec-phone'))
    page.wait_for_function("window.__probe.results.items.mic.status !== 'run'", timeout=15000)

    # 保存
    page.click('#btn-store')
    page.wait_for_function("window.__probe.results.items.store && window.__probe.results.items.store.status !== 'run'", timeout=60000)
    s = page.evaluate('window.__probe.results.items.store')
    check('保存テスト完了(エラーなし)', 'error' not in s, s)
    check('書き込み速さが必要量以上', s.get('marginX', 0) >= 2, s)
    check('書いたサイズが一致', s.get('sizeOk') is True, s)
    left = page.evaluate('''async () => { const r = await navigator.storage.getDirectory(); const n = []; for await (const [k] of r.entries()) n.push(k); return n; }''')
    check('試験ファイルが残っていない', 'probe-test' not in left, left)

    # リアルタイム
    page.click('#btn-rt4'); time.sleep(0.5)
    page.click('#btn-rt8'); time.sleep(3)
    rt = page.evaluate('window.__probe.results.items.rt')
    check('2秒未満で切り替えた本数は確定しない', rt.get('maxClean') is None, rt)
    page.click('#btn-rt16'); time.sleep(3)
    rt = page.evaluate('window.__probe.results.items.rt')
    check('8本を確定', rt.get('maxClean') == 8 and rt.get('tested') == [8], rt)
    page.click('#btn-rtglitch')
    rt = page.evaluate('window.__probe.results.items.rt')
    check('16本で途切れ、最大8本で判定', rt.get('glitchAt') == 16 and rt.get('maxClean') == 8 and rt.get('status') == 'ok', rt)

    # 遅れ
    page.click('#btn-lat'); time.sleep(2)
    lat = page.evaluate('window.__probe.results.items.lat')
    check('遅れの数値取得', lat and 'totalMs' in lat and 'numberStatus' in lat, lat)
    page.click('#btn-click'); page.click('#lat-mid')
    check('体感の記録', page.evaluate('window.__probe.results.items.lat.feel') == '少し気になる')
    page.click('#btn-lat'); time.sleep(1.8)
    check('測り直しても体感の判定を優先', page.evaluate('window.__probe.results.items.lat.status') == 'warn')

    # 結果テキスト
    txt = page.input_value('#t-result')
    check('結果がJSONとして読める', json.loads(txt)['version'] == 'probe-2')

    # オフライン再読み込み
    ctx.set_offline(True)
    page.reload()
    check('オフラインで開ける', page.is_visible('#btn-rec-raw'))
    ctx.set_offline(False)

    real_errors = [e for e in errors if 'Wake' not in e]
    check('JSエラーなし', not real_errors, real_errors[:5])
    b.close()

srv.shutdown()
print('\n結果:', '全て合格' if not fails else f'{len(fails)} 件失敗: {fails}')
sys.exit(1 if fails else 0)
