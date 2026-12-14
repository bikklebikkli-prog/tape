"""FIELD ステップ2(切る・いじる)の自動テスト: python3 tests/render_test.py <リポジトリの場所>
既知の信号(100Hz の正弦波 0.5)を OPFS に置き、切り出し結果を1サンプル単位で確かめる"""
import http.server, threading, functools, sys, time
from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]
PORT = 8767
URL = f'http://127.0.0.1:{PORT}/field/index.html'

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()

fails = []
def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (' ' + str(info) if info != '' else ''))
    if not cond: fails.append(name)

SETUP = '''async () => {
  const sr = 48000, n = sr * 3;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * 100 * i / sr + 0.3);
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('takes', { create: true });
  const w = await (await dir.getFileHandle('src1.f32', { create: true })).createWritable();
  await w.write(x); await w.close();
  const db = await import('./lib/db.js');
  await db.putTake({ id: 'src1', code: 'FR_20261214_001', createdAt: Date.now(), mode: 'mat', sampleRate: sr, channels: 1,
    frames: n, markers: [sr * 1, sr * 2], memo: '正弦波', status: 'done', degrade: 0, worked: false });
  await db.putPeaks('src1', new Uint8Array(30).fill(128));
}'''

# 切り出して、結果の数値を返す
RUN = '''async (ops) => {
  const { render } = await import('./lib/render.js');
  const job = { srcId: 'src1', channels: 1, sampleRate: 48000, ops: ops.ops, outputs: ops.outputs };
  const res = await render(job);
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('takes');
  const src = new Float32Array(await (await (await dir.getFileHandle('src1.f32')).getFile()).arrayBuffer());
  const out = [];
  for (const r of res) {
    if (!r.frames) { out.push({ frames: 0 }); continue; }
    const y = new Float32Array(await (await (await dir.getFileHandle(r.outId + '.f32')).getFile()).arrayBuffer());
    let peak = 0, maxErr = 0, maxRevErr = 0;
    for (let i = 0; i < y.length; i++) peak = Math.max(peak, Math.abs(y[i]));
    const mid0 = Math.floor(y.length * 0.25), mid1 = Math.floor(y.length * 0.75);
    for (let i = mid0; i < mid1; i++) {
      maxErr = Math.max(maxErr, Math.abs(y[i] - src[r.start + i]));
      maxRevErr = Math.max(maxRevErr, Math.abs(y[i] - src[r.end - 1 - i]));
    }
    out.push({ frames: r.frames, len: y.length, start: r.start, end: r.end, first: y[0], last: y[y.length - 1],
      srcAtStart: src[r.start], peak, maxErr, maxRevErr, peaks: r.peaks.length, at100: y[100] });
    await dir.removeEntry(r.outId + '.f32');
  }
  return out;
}'''

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox', '--autoplay-policy=no-user-gesture-required'])
    ctx = b.new_context(viewport={'width': 393, 'height': 851}, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)))
    page.on('console', lambda m: errors.append('console: ' + m.text) if m.type == 'error' else None)
    page.on('dialog', lambda d: d.accept())
    page.goto(URL)
    page.wait_for_function("document.getElementById('rec-code').textContent.startsWith('FR_2')", timeout=10000)
    page.evaluate(SETUP)
    sr = 48000

    # 90°: 切り口は鋭く、ゼロクロスに寄る。中身は元と同じ
    r = page.evaluate(RUN, {'ops': {'edge': 0, 'snap': True, 'fadeIn': 0, 'fadeOut': 0, 'reverse': False, 'normalize': False},
                            'outputs': [{'outId': 't90', 'start': int(sr * 0.5), 'end': int(sr * 1.5)}]})[0]
    check('90°: 長さはほぼ1秒(±5ms)', abs(r['frames'] - sr) <= 480 and r['len'] == r['frames'], r['frames'])
    check('90°: 頭がゼロクロス付近', abs(r['first']) < 0.01, r['first'])
    check('90°: 中身は元と一致', r['maxErr'] == 0, r['maxErr'])
    check('90°: 波形の概略は0.1秒ごと', r['peaks'] == -(-r['frames'] // 4800), r['peaks'])

    # 45°: 頭とお尻が 0 から/へ、なめらかに
    r = page.evaluate(RUN, {'ops': {'edge': int(0.02 * sr), 'snap': False, 'fadeIn': 0, 'fadeOut': 0, 'reverse': False, 'normalize': False},
                            'outputs': [{'outId': 't45', 'start': int(sr * 0.5), 'end': int(sr * 1.5)}]})[0]
    check('45°: 長さはちょうど1秒', r['frames'] == sr, r['frames'])
    check('45°: 頭とお尻が0', r['first'] == 0 and abs(r['last']) < 1e-5, (r['first'], r['last']))
    check('45°: 頭100サンプルは元より小さい', abs(r['at100']) < abs(page.evaluate('''() => 0.5*Math.sin(2*Math.PI*100*(24000+100)/48000+0.3)''')) + 1e-6)
    check('45°: 中身は元と一致', r['maxErr'] == 0, r['maxErr'])

    # リバース
    r = page.evaluate(RUN, {'ops': {'edge': 0, 'snap': False, 'fadeIn': 0, 'fadeOut': 0, 'reverse': True, 'normalize': False},
                            'outputs': [{'outId': 'trev', 'start': int(sr * 0.2), 'end': int(sr * 2.7)}]})[0]
    check('リバース: 逆順になっている', r['maxRevErr'] == 0 and r['maxErr'] > 0.1, (r['maxRevErr'], r['maxErr']))

    # ノーマライズ(0.5 → 0.98)
    r = page.evaluate(RUN, {'ops': {'edge': 0, 'snap': False, 'fadeIn': 0, 'fadeOut': 0, 'reverse': False, 'normalize': True},
                            'outputs': [{'outId': 'tnorm', 'start': 0, 'end': sr}]})[0]
    check('ノーマライズ: 最大が0.98', abs(r['peak'] - 0.98) < 1e-4, r['peak'])

    # フェード2秒(区間1秒なら半分=0.5秒に収まる)
    r = page.evaluate(RUN, {'ops': {'edge': 0, 'snap': False, 'fadeIn': 2 * sr, 'fadeOut': 0, 'reverse': False, 'normalize': False},
                            'outputs': [{'outId': 'tfade', 'start': 0, 'end': sr}]})[0]
    check('長いフェードは区間の半分まで', r['first'] == 0 and r['maxErr'] < 0.5, r['maxErr'])

    # 範囲外・長さ0
    r = page.evaluate(RUN, {'ops': {'edge': 0, 'snap': False, 'fadeIn': 0, 'fadeOut': 0, 'reverse': False, 'normalize': False},
                            'outputs': [{'outId': 'tz', 'start': sr * 5, 'end': sr * 6}]})
    check('範囲外は0フレーム(ファイルなし)', r == [] or r[0]['frames'] == 0, r)

    # 画面から: この区間で作る / 印のところで切る
    page.click('.tab[data-go=shelf]')
    page.wait_for_selector('.tapebtn')
    page.locator('.tapebtn').first.click()
    page.wait_for_selector('#screen-edit:not([hidden])')
    check('分割ボタンに本数', '3本' in page.text_content('#e-split'), page.text_content('#e-split'))
    page.click('#e-make')
    page.wait_for_function("!document.getElementById('e-make').disabled && document.getElementById('toast').textContent.includes('作りました')", timeout=15000)
    t = page.evaluate('window.__field.listTakes()')
    made = [x for x in t if x.get('parent') == 'src1']
    check('区間で作ると新しいカセット1本', len(made) == 1 and made[0]['worked'] and made[0]['frames'] == 3 * sr and made[0]['markers'] == [sr, 2 * sr], [(x['code'], x['frames'], x['markers']) for x in made])
    src = page.evaluate("window.__field.getTake('src1')")
    check('元はそのまま', src['frames'] == 3 * sr and src['status'] == 'done')
    page.click('#e-split')
    page.wait_for_function("document.getElementById('toast').textContent.includes('3本に切りました')", timeout=15000)
    t = page.evaluate('window.__field.listTakes()')
    made = sorted([x for x in t if x.get('parent') == 'src1'], key=lambda x: x['createdAt'])
    check('印で切ると3本増える(合計4本)', len(made) == 4, len(made))
    parts = made[1:]
    check('3本の長さの合計が元と同じ', sum(x['frames'] for x in parts) == 3 * sr, [x['frames'] for x in parts])
    check('名前は連番・メモに A/B/C', len({x['code'] for x in made}) == 4 and [x['memo'][-1] for x in parts] == ['A', 'B', 'C'], [(x['code'], x['memo']) for x in made])
    files = page.evaluate('''async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('takes'); const o = []; for await (const [n] of d.entries()) o.push(n); return o.sort(); }''')
    check('ファイルは5つ(元+4本)', len(files) == 5, files)

    # 区間を縮めると保存され、作り直しにも効く
    page.evaluate("window.__field.editState.trim = [48000, 96000]")
    page.click('#e-rev')  # リバース・オン(設定保存も走る)
    time.sleep(0.6)
    src = page.evaluate("window.__field.getTake('src1')")
    check('設定が元カセットに保存される', src.get('edit', {}).get('reverse') is True and src['edit']['trim'] == [48000, 96000], src.get('edit'))
    check('分割ボタンは印が中に無ければ押せない', page.is_disabled('#e-split'))

    page.click('#e-back')
    page.wait_for_selector('#screen-shelf:not([hidden])')
    time.sleep(0.4)
    check('棚に5本', page.locator('.tapebtn').count() == 5, page.locator('.tapebtn').count())
    page.screenshot(path='/tmp/field_shelf2.png', full_page=True)
    page.locator('.tapebtn').first.click()
    page.wait_for_selector('#screen-edit:not([hidden])'); time.sleep(0.3)
    page.screenshot(path='/tmp/field_edit2.png', full_page=True)

    # 端(0 と最後)ではゼロクロスに寄せない
    r = page.evaluate(RUN, {'ops': {'edge': 0, 'snap': True, 'fadeIn': 0, 'fadeOut': 0, 'reverse': False, 'normalize': False},
                            'outputs': [{'outId': 'tedge', 'start': 0, 'end': 3 * sr}]})[0]
    check('90°: 全体なら1サンプルも削らない', r['frames'] == 3 * sr and r['start'] == 0, r['frames'])

    # レビュー指摘1: メモを打ってすぐ消すと、幽霊が残らない
    page.click('#e-back'); page.wait_for_selector('#screen-shelf:not([hidden])')
    page.locator('.tapebtn').nth(1).click(); page.wait_for_selector('#screen-edit:not([hidden])')
    gid = page.evaluate('window.__field.editState.take.id')
    page.fill('#e-memo', '消す直前のメモ')
    page.click('#e-del')
    page.wait_for_selector('#screen-shelf:not([hidden])'); time.sleep(0.8)
    check('メモ直後に消しても戻ってこない', page.evaluate(f"window.__field.getTake('{gid}')") is None and page.locator('.tapebtn').count() == 4)

    # 指摘5: 戻ってすぐ同じカセットを開くと、新しいメモが出る
    page.locator('.tapebtn').nth(0).click(); page.wait_for_selector('#screen-edit:not([hidden])')
    page.fill('#e-memo', '新しいメモ')
    page.click('#e-back')
    page.locator('.tapebtn').nth(0).click(); page.wait_for_selector('#screen-edit:not([hidden])'); time.sleep(0.3)
    check('すぐ開き直しても新しいメモ', page.input_value('#e-memo') == '新しいメモ', page.input_value('#e-memo'))
    page.click('#e-back'); page.wait_for_selector('#screen-shelf:not([hidden])')

    # 指摘2・3: 長い素材の切り出し中に別のカセットを開いて消そうとしても、作ったものは壊れない
    page.evaluate('''async () => {
      const sr = 48000, n = sr * 600;
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('takes', { create: true });
      const w = await (await dir.getFileHandle('big1.f32', { create: true })).createWritable();
      const x = new Float32Array(sr * 10);
      for (let i = 0; i < x.length; i++) x[i] = 0.3 * Math.sin(2 * Math.PI * 220 * i / sr);
      for (let k = 0; k < 60; k++) await w.write(x);
      await w.close();
      const db = await import('./lib/db.js');
      await db.putTake({ id: 'big1', code: 'FR_20261214_090', createdAt: Date.now() + 1e6, mode: 'mat', sampleRate: sr, channels: 1,
        frames: n, markers: [], memo: '長い', status: 'done', degrade: 0, worked: false });
      await db.putPeaks('big1', new Uint8Array(6000).fill(80));
    }''')
    page.click('.tab[data-go=rec]'); page.click('.tab[data-go=shelf]'); page.wait_for_selector('.tapebtn')
    page.locator('.tapebtn').first.click(); page.wait_for_selector('#screen-edit:not([hidden])')
    check('長い素材が開ける', page.evaluate('window.__field.editState.take.id') == 'big1')
    page.click('#e-rev'); page.click('#e-norm')
    page.click('#e-make')
    page.wait_for_function("document.getElementById('e-busy').textContent.length > 0", timeout=3000)
    page.click('#e-rev')  # 途中で設定を変えても混ざらない
    page.click('#e-back'); page.wait_for_selector('#screen-shelf:not([hidden])')
    page.locator('.tapebtn').nth(1).click(); page.wait_for_selector('#screen-edit:not([hidden])')
    busy_now = page.evaluate('window.__field.renderJob() !== null')
    check('切り出し中は別のカセットでも作る・消すが押せない', (not busy_now) or (page.is_disabled('#e-make') and page.is_disabled('#e-del')), busy_now)
    page.wait_for_function('window.__field.renderJob() === null', timeout=60000)
    time.sleep(0.5)
    t = page.evaluate('window.__field.listTakes()')
    bigout = [x for x in t if x.get('parent') == 'big1']
    files = page.evaluate('''async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('takes'); const o = []; for await (const [n] of d.entries()) o.push(n); return o; }''')
    check('長い素材から1本できてファイルもある', len(bigout) == 1 and bigout[0]['id'] + '.f32' in files, (len(bigout), files))
    check('レシピは押した時点の設定(リバース・オン)', bigout and bigout[0]['recipe']['reverse'] is True and bigout[0]['recipe']['normalize'] is True)
    check('書きかけ(.part)が残らない', not [n for n in files if n.endswith('.part')], files)
    check('終わったら押せるに戻る', not page.is_disabled('#e-make') and page.text_content('#e-busy') == '')

    # 指摘8: 落ちて残った書きかけは起動時に片付く
    page.evaluate('''async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('takes');
      const w = await (await d.getFileHandle('frX_0.part', { create: true })).createWritable(); await w.write(new Float32Array(4800)); await w.close(); }''')
    page.reload()
    page.wait_for_function("document.getElementById('rec-code').textContent.startsWith('FR_2')", timeout=10000); time.sleep(1.0)
    files2 = page.evaluate('''async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('takes'); const o = []; for await (const [n] of d.entries()) o.push(n); return o; }''')
    n_takes = len(page.evaluate('window.__field.listTakes()'))
    check('起動時に .part を消し、素材として復元しない', 'frX_0.part' not in files2 and n_takes == len(t), (files2, n_takes, len(t)))

    check('エラーなし', not errors, errors)
    b.close()
srv.shutdown()
print('結果: ' + ('全て合格' if not fails else f'{len(fails)} 件失敗: {fails}'))
sys.exit(1 if fails else 0)
