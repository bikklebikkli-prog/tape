"""LOOP(テープループ)の自動テスト: python3 tests/loop_test.py <リポジトリの場所>
FIELD の棚に素材を置き、横持ちで読み込み・速度・リール操作・吸い込み・録音・保存を確かめる"""
import http.server, threading, functools, sys, time, math
from playwright.sync_api import sync_playwright

ROOT = sys.argv[1]
PORT = 8771
BASE = f'http://127.0.0.1:{PORT}'

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()

fails = []
def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (' ' + str(info) if info != '' else ''))
    if not cond: fails.append(name)

MAKE = '''async ([id, code, secs, f, ch, created]) => {
  const sr = 48000, n = Math.round(sr * secs);
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('takes', { create: true });
  const w = await (await dir.getFileHandle(id + '.f32', { create: true })).createWritable();
  const x = new Float32Array(n * ch);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) x[i * ch + c] = 0.4 * Math.sin(2 * Math.PI * f * (1 + c * 0.01) * i / sr);
  await w.write(x); await w.close();
  const db = await import('/field/lib/db.js');
  await db.putTake({ id, code, createdAt: created, mode: 'mat', sampleRate: sr, channels: ch, frames: n, markers: [], memo: 'テスト ' + id, status: 'done', degrade: 0, worked: false });
  await db.putPeaks(id, new Uint8Array(Math.ceil(secs * 10)).fill(100));
}'''
S = 'window.__loop.S'

def start(page):
    page.goto(BASE + '/loop/index.html')
    page.wait_for_selector('#start-go')
    page.click('#start-go')
    page.wait_for_function("document.getElementById('start').hidden", timeout=15000)
    time.sleep(0.3)

def load(page, deck, take_id, sel=None):
    page.locator(f'#d{deck} [data-a="load"]').click() if page.is_visible(f'#d{deck} .empty') else page.evaluate(f"document.querySelector('#d{deck} [data-a=more]').click()") or page.click('#sheet [data-act="pick"]')
    page.wait_for_selector('#pick:not([hidden])')
    page.click(f'#p-list [data-id="{take_id}"]'); time.sleep(0.3)
    if sel: page.evaluate(f"(() => {{ const P = window.__loopP; }})()")
    page.click('#p-load')
    page.wait_for_selector('#play:not([hidden])'); time.sleep(0.4)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox', '--autoplay-policy=no-user-gesture-required'])
    ctx = b.new_context(viewport={'width': 851, 'height': 393}, device_scale_factor=2.75, has_touch=True)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)))
    page.on('console', lambda m: errors.append('console: ' + m.text) if m.type == 'error' else None)
    page.on('dialog', lambda d: d.accept('テスト用') if d.type == 'prompt' else d.accept())
    page.goto(BASE + '/loop/index.html'); time.sleep(0.5)
    page.evaluate(MAKE, ['m1', 'FR_20261215_001', 40, 220, 1, 3])
    page.evaluate(MAKE, ['m2', 'FR_20261215_002', 2, 330, 2, 2])
    page.evaluate(MAKE, ['m3', 'FR_20261215_003', 1.5, 440, 1, 1])
    start(page)

    check('4つのデッキ', page.locator('.deck').count() == 4)
    check('空のデッキに「素材を入れる」', page.locator('.empty:not([hidden])').count() == 4)
    check('横持ちで画面に収まる(はみ出さない)', page.evaluate('document.scrollingElement.scrollHeight') <= 393 and page.evaluate("document.getElementById('decks').getBoundingClientRect().bottom") <= 393)

    # 素材を入れる(FIELD の棚から)
    page.locator('#d0 [data-a="load"]').click()
    page.wait_for_selector('#pick:not([hidden])')
    check('FIELD の棚の素材が並ぶ(新しい順)', page.locator('#p-list .prow-item').count() == 3 and page.locator('#p-list .prow-item').first.get_attribute('data-id') == 'm1')
    page.click('#p-list [data-id="m1"]'); time.sleep(0.3)
    check('長い素材は頭の30秒が選ばれる', '30.0秒' in page.text_content('#p-len'), page.text_content('#p-len'))
    # 終わりを伸ばすと始まりがついてくる(最大30秒)
    page.click('#p-pick button[data-p="1"]')
    for _ in range(5): page.click('#pick .key[data-d="1"]')
    sel = page.evaluate("window.__loopPick && window.__loopPick()")
    check('30秒を超えると反対側がついてくる', '30.0秒' in page.text_content('#p-len'), page.text_content('#p-len'))
    page.click('#p-play'); time.sleep(0.5)
    check('試聴できる', page.text_content('#p-play') == 'STOP' and not page.is_hidden('#p-ph'))
    page.click('#p-play')
    page.click('#p-load'); page.wait_for_selector('#play:not([hidden])'); time.sleep(0.5)
    check('デッキ1に入る', page.evaluate(S + '.decks[0].src.id') == 'm1' and abs(page.evaluate(S + '.decks[0].seconds') - 30) < 0.1, page.evaluate(S + '.decks[0].seconds'))
    p0 = page.evaluate(S + '.eng.pos[0]'); time.sleep(0.6); p1 = page.evaluate(S + '.eng.pos[0]')
    check('テープが回って進む', p1 > p0 and page.evaluate(S + '.eng.peak[0]') > 0.05, (p0, p1))

    # 短い素材をデッキ2・3へ
    for d, t in [(1, 'm2'), (2, 'm3')]:
        page.locator(f'#d{d} [data-a="load"]').click(); page.wait_for_selector('#pick:not([hidden])')
        page.click(f'#p-list [data-id="{t}"]'); time.sleep(0.2); page.click('#p-load'); page.wait_for_selector('#play:not([hidden])'); time.sleep(0.3)
    check('3本が鳴る', sum(1 for x in page.evaluate(S + '.eng.peak') if x > 0.05) == 3, page.evaluate(S + '.eng.peak'))
    check('継ぎ目のクロスフェードで少し短くなる(2秒の素材)', 1.9 < page.evaluate(S + '.decks[1].seconds') <= 2.0, page.evaluate(S + '.decks[1].seconds'))

    # 速度: › で +0.05、数字を引くと連続、±1 で吸着
    page.click('#d0 [data-a="fast"]'); time.sleep(0.1)
    check('› で 0.05 速く', abs(page.evaluate(S + '.decks[0].speedSet') - 1.05) < 1e-6)
    sp = page.locator('#d0 .spd').bounding_box()
    page.mouse.move(sp['x'] + sp['width'] / 2, sp['y'] + 20); page.mouse.down(); page.mouse.move(sp['x'] + sp['width'] / 2 - 160, sp['y'] + 20, steps=10); page.mouse.up()
    v = page.evaluate(S + '.decks[0].speedSet')
    check('数字を左に引くと遅くなり、逆回転まで行ける', v < 0, v)
    page.mouse.move(sp['x'] + sp['width'] / 2, sp['y'] + 20); page.mouse.down(); page.mouse.move(sp['x'] + sp['width'] / 2 + (1 - v) / (4 / 300) + 3, sp['y'] + 20, steps=10); page.mouse.up()
    check('1.00 に吸着', page.evaluate(S + '.decks[0].speedSet') == 1, page.evaluate(S + '.decks[0].speedSet'))
    time.sleep(0.4)
    check('テープの速さが設定に追いつく', abs(page.evaluate(S + '.eng.speed[0]') - 1) < 0.02, page.evaluate(S + '.eng.speed[0]'))

    # リール: 押さえる → 止まる、離す → 戻る
    hit = page.locator('#d0 .reelhit').first.bounding_box()
    cx, cy = hit['x'] + hit['width'] / 2, hit['y'] + hit['height'] / 2
    page.mouse.move(cx, cy); page.mouse.down(); time.sleep(0.8)
    check('押さえると止まる(0.5秒で減速)', abs(page.evaluate(S + '.eng.speed[0]')) < 0.02, page.evaluate(S + '.eng.speed[0]'))
    page.mouse.up(); time.sleep(0.6)
    check('離すと走り出す', abs(page.evaluate(S + '.eng.speed[0]') - 1) < 0.05, page.evaluate(S + '.eng.speed[0]'))
    # 回す → スクラブ(反時計回りで逆向き)
    R = hit['width'] * 0.35
    page.mouse.move(cx + R, cy); page.mouse.down()
    speeds = []
    for k in range(1, 25):
        a = -k * 0.25
        page.mouse.move(cx + R * math.cos(a), cy + R * math.sin(a)); time.sleep(0.02)
        if k > 8: speeds.append(page.evaluate(S + '.eng.speed[0]'))
    check('反時計回りに回すと逆向きに鳴る', min(speeds) < -0.5, [round(x, 2) for x in speeds[-4:]])
    page.mouse.up(); time.sleep(0.15)
    s1 = page.evaluate(S + '.eng.speed[0]'); time.sleep(1.5); s2 = page.evaluate(S + '.eng.speed[0]')
    check('離すと惰性で、ゆっくり設定速度へ戻る', s1 < 0.3 and s2 > s1 and abs(s2 - 1) < 0.6, (round(s1, 2), round(s2, 2)))

    # ミュート・劣化度・吸い込み
    page.click('#d2 [data-a="mute"]'); time.sleep(0.4)
    check('ミュートで暗くなり音が消える', 'muted' in page.get_attribute('#d2', 'class') and page.evaluate(S + '.eng.peak[2]') < 0.01)
    page.click('#d2 [data-a="mute"]')
    dg = page.locator('#d1 .deg').bounding_box()
    page.mouse.move(dg['x'] + 10, dg['y'] + 20); page.mouse.down(); page.mouse.move(dg['x'] + 130, dg['y'] + 20, steps=8); page.mouse.up()
    check('劣化度を引いて上げる', page.evaluate(S + '.decks[1].degrade') > 60, page.evaluate(S + '.decks[1].degrade'))
    page.click('#d1 [data-a="abs"]'); time.sleep(2.5)
    check('吸い込み先は青い枠', 'target' in page.get_attribute('#d1', 'class'))
    check('吸い込むと中身が書き換わる', page.evaluate(S + '.eng.dirty[1]') is True)
    check('1周ごとに世代が増える', page.evaluate(S + '.decks[1].gen') >= 1, page.evaluate(S + '.decks[1].gen'))
    page.click('#d1 [data-a="abs"]')
    time.sleep(0.4)
    check('「残す」は吸い込み先がないと薄い', page.evaluate("getComputedStyle(document.getElementById('b-fb')).opacity") < '0.6')
    # 元の素材に戻す
    page.click('#d1 [data-a="more"]')
    page.click('#sheet [data-act="reset"]'); time.sleep(0.8)
    check('元の素材に戻すと世代0・書き換えなし', page.evaluate(S + '.decks[1].gen') == 0 and page.evaluate(S + '.eng.dirty[1]') is False)
    page.click('#d1 [data-a="abs"]'); time.sleep(2.3); page.click('#d1 [data-a="abs"]')
    check('もう一度吸い込める', page.evaluate(S + '.decks[1].gen') >= 1)
    # 速く回しながら・残す 95% で吸い込んでも、音があふれない(NaN にならない)
    page.evaluate("(() => { const S = window.__loop.S; S.fb = 1; })()")
    page.click('#d1 [data-a="fast"]')
    for _ in range(25): page.click('#d1 [data-a="fast"]')
    page.click('#d1 [data-a="abs"]'); time.sleep(4); page.click('#d1 [data-a="abs"]')
    mx = page.evaluate('''(async () => { const S = window.__loop.S; const len = S.eng.len[1]; const L = new Float32Array(len), R = new Float32Array(len);
      const d = await new Promise((res) => { const id = 7; const h = (e) => { if (e.data.type === 'dump' && e.data.id === id) { S.node.port.removeEventListener('message', h); res(e.data.data); } };
        S.node.port.addEventListener('message', h); S.node.port.postMessage({ type: 'dump', i: 1, id, L, R }, [L.buffer, R.buffer]); });
      let m = 0, bad = 0; for (const x of d.L) { if (!(x === x)) bad++; else if (Math.abs(x) > m) m = Math.abs(x); } return [m, bad, d.L.length]; })()''')
    check('速く吸い込んでもあふれない', mx[1] == 0 and mx[0] <= 1.0 and mx[0] > 0.05, mx)
    page.evaluate("(() => { window.__loop.S.decks[1].speedSet = 1; })()"); page.click('#d1 [data-a="slow"]'); page.click('#d1 [data-a="fast"]')
    check('空のデッキの操作は薄い', page.evaluate("getComputedStyle(document.querySelector('#d3 .ctrl')).opacity") < '0.5')

    # 詳細(長押し / …)
    page.click('#d0 [data-a="more"]')
    check('詳細が開く', not page.is_hidden('#sheet') and page.locator('#sheet .seg[data-k="tape"] button').count() == 4)
    page.click('#sheet .seg[data-k="tape"] button[data-v="pico"]')
    check('テープの種類を選べる', page.evaluate(S + '.decks[0].tape') == 'pico')
    page.click('#sheet [data-x]')

    # 録音: 全体 + ステム → FIELD の棚へ
    page.click('#b-rec'); time.sleep(3.0)
    check('録音中は REC が点滅・リールが回る', 'live' in page.get_attribute('#b-rec', 'class') and 'spin' in page.get_attribute('#b-reel', 'class'))
    check('カウンターが進む', page.text_content('#b-time').replace(':', '') >= '0002', page.text_content('#b-time'))
    page.click('#b-rec'); time.sleep(0.3)
    check('タップでは止まらない(長押しで止める)', page.evaluate(S + '.rec') is not None)
    rb = page.locator('#b-rec').bounding_box()
    page.mouse.move(rb['x'] + 20, rb['y'] + 20); page.mouse.down(); time.sleep(0.8); page.mouse.up()
    for _ in range(50):
        if page.evaluate(S + '.rec') is None: break
        time.sleep(0.2)
    time.sleep(0.8)
    takes = page.evaluate("import('/field/lib/db.js').then(d => d.listTakes())")
    lp = sorted([t for t in takes if t['code'].startswith('LP_')], key=lambda t: t['code'])
    check('棚に全体+ステム3本(入っているデッキの分だけ)', len(lp) == 4 and not any(t['code'].endswith('_L4') for t in lp) and any(t['code'].endswith('_mix') for t in lp), [t['code'] for t in lp])
    mix = [t for t in lp if t['code'].endswith('_mix')]
    check('長さは約4秒・ステレオ・48kHz', mix and 3.0 < mix[0]['frames'] / 48000 < 5.0 and mix[0]['channels'] == 2 and mix[0]['mode'] == 'loop', mix and mix[0]['frames'] / 48000)
    files = page.evaluate("(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('takes'); const o = {}; for await (const [n, h] of d.entries()) o[n] = (await h.getFile()).size; return o; })()")
    check('ファイルの大きさが長さと合う', mix and files.get(mix[0]['id'] + '.f32') == mix[0]['frames'] * 8, (files.get(mix[0]['id'] + '.f32') if mix else None))
    rec_left = page.evaluate("(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('loop-rec'); const o = []; for await (const [n] of d.entries()) o.push(n); return o; })()")
    check('録音の一時置き場は空になる(長押しを離しても録り直さない)', rec_left == [] and page.evaluate(S + '.rec') is None, rec_left)
    t0 = time.time(); page.click('#b-rec'); page.click('#b-rec'); time.sleep(1.2)
    nj = page.evaluate("(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('loop-rec'); const o = []; for await (const [k] of d.entries()) if (k.endsWith('.json')) o.push(k); return o; })()")
    check('REC を素早く2回押しても録音は1つ', len(nj) == 1, (nj, page.evaluate(S + '.rec && ' + S + '.rec.base')))
    rb = page.locator('#b-rec').bounding_box()
    page.mouse.move(rb['x'] + 20, rb['y'] + 20); page.mouse.down(); time.sleep(0.8); page.mouse.up()
    for _ in range(50):
        if page.evaluate(S + '.rec') is None: break
        time.sleep(0.2)
    time.sleep(0.5)
    check('録音のあいだも音は続いていた', page.evaluate(S + '.eng.peak[0]') > 0.01)

    # セッション: 名前をつけて保存
    page.click('#b-sess'); page.wait_for_selector('#sess:not([hidden])')
    page.click('#sess [data-act="save"]'); time.sleep(1.0)
    check('セッションを保存', page.locator('#sess [data-load]').count() == 1)
    page.click('#sess [data-x]')
    # 吸い込んだ音を自動で書き残す → 開き直すと戻る
    page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    page.evaluate("Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange'))")
    time.sleep(1.5)
    start(page)
    check('開き直すと4本の状態が戻る', page.evaluate(S + '.decks[0].src.id') == 'm1' and page.evaluate(S + '.decks[1].degrade') > 60 and page.evaluate(S + '.decks[0].tape') == 'pico')
    check('吸い込んだ音も戻る(自動で保存)', page.evaluate("(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('loop-state'); try { await d.getFileHandle('auto_1.f32'); return true; } catch (e) { return false; } })()"))
    time.sleep(0.5)
    check('戻ったあとも鳴る', page.evaluate(S + '.eng.peak[0]') > 0.01)
    # 名前つきのセッションを読み込む
    page.click('#b-sess'); page.wait_for_selector('#sess:not([hidden])'); page.click('#sess [data-load]'); time.sleep(1.0)
    check('セッションを読み込める', page.evaluate(S + '.decks[2].src.id') == 'm3')

    # 落ちて残った録音は、次に開いたとき棚へ
    page.evaluate('''(async () => {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('loop-rec', { create: true });
      const meta = { base: 'crash1', codeBase: 'LP_20261215_099', sampleRate: 48000, createdAt: 5 };
      let w = await (await d.getFileHandle('crash1.json', { create: true })).createWritable(); await w.write(JSON.stringify(meta)); await w.close();
      for (const s of ['mix', 'L1']) { w = await (await d.getFileHandle('crash1_' + s + '.f32', { create: true })).createWritable(); await w.write(new Float32Array(48000 * 2)); await w.close(); }
    })()''')
    start(page); time.sleep(1.0)
    takes = page.evaluate("import('/field/lib/db.js').then(d => d.listTakes())")
    rec = [t for t in takes if t['code'].startswith('LP_20261215_099')]
    check('落ちた録音を棚に戻す', len(rec) == 2 and all(t['frames'] == 48000 for t in rec), [(t['code'], t['frames']) for t in rec])

    # 鳴っているときの「‹ FIELD」は2回タップ → FIELD の棚が開く
    page.click('#b-field'); time.sleep(0.3)
    check('鳴っているとき1回目のタップでは移らない', '/loop/' in page.url)
    page.click('#b-field'); page.wait_for_url('**/field/**'); time.sleep(1.5)
    check('2回目で FIELD の棚が開く', page.is_visible('#screen-shelf') and '#' not in page.url, page.url)
    check('FIELD の棚から LOOP へ行ける', page.get_attribute('#to-loop', 'href') == '../loop/')
    # 棚に移す途中で落ちた(全体だけ移って、記録が無い)→ 次に開いたとき、全体もステムも棚に入る
    page.evaluate('''(async () => {
      const root = await navigator.storage.getDirectory();
      const d = await root.getDirectoryHandle('loop-rec', { create: true }), t = await root.getDirectoryHandle('takes', { create: true });
      let w = await (await d.getFileHandle('crash2.json', { create: true })).createWritable(); await w.write(JSON.stringify({ base: 'crash2', codeBase: 'LP_20261215_098', sampleRate: 48000, createdAt: 6 })); await w.close();
      w = await (await t.getFileHandle('lpcrash2_mix.f32', { create: true })).createWritable(); await w.write(new Float32Array(96000)); await w.close();
      w = await (await d.getFileHandle('crash2_L2.f32', { create: true })).createWritable(); await w.write(new Float32Array(96000)); await w.close();
    })()''')
    start(page); time.sleep(1.0)
    takes = page.evaluate("import('/field/lib/db.js').then(d => d.listTakes())")
    rec = sorted([(t['code'], t['frames'], t['status'], t['channels']) for t in takes if t['code'].startswith('LP_20261215_098')])
    check('移す途中で落ちても全体とステムが残る', rec == [('LP_20261215_098_L2', 48000, 'done', 2), ('LP_20261215_098_mix', 48000, 'done', 2)], rec)
    # 録音係が動かないとき、録音中のまま固まらない
    page.evaluate("() => { window.Worker = class { constructor() { setTimeout(() => this.onerror && this.onerror({ message: 'テスト' }), 100); } postMessage() {} terminate() {} }; }")
    page.click('#b-rec'); time.sleep(1.0)
    check('録音を始められないときは元に戻る', page.evaluate(S + '.rec') is None and 'live' not in (page.get_attribute('#b-rec', 'class') or ''))

    # FIELD の棚に、ループの録音が並ぶ
    page.goto(BASE + '/field/index.html'); page.wait_for_function("document.getElementById('rec-code').textContent.startsWith('FR_')", timeout=10000)
    page.set_viewport_size({'width': 393, 'height': 851})
    page.click('.tab[data-go=shelf]'); page.wait_for_selector('.tapebtn')
    check('FIELD の棚にループの録音が出る', page.locator('.tapebtn', has_text='LP_').count() >= 5, page.locator('.tapebtn', has_text='LP_').count())
    page.screenshot(path='/tmp/field_shelf_loop.png')

    # 縦にしたら「横にしてください」
    page.set_viewport_size({'width': 393, 'height': 851})
    page.goto(BASE + '/loop/index.html'); time.sleep(0.5)
    check('縦持ちでは横にするよう出る', page.is_visible('.rotate'))
    page.set_viewport_size({'width': 851, 'height': 393})
    start(page); time.sleep(0.6)
    page.screenshot(path='/tmp/loop_play.png')
    page.locator('#d3 [data-a="load"]').click(); page.wait_for_selector('#pick:not([hidden])'); page.click('#p-list [data-id="m1"]'); time.sleep(0.3)
    page.screenshot(path='/tmp/loop_pick.png')

    check('エラーなし', not errors, errors)
    b.close()
srv.shutdown()
print('結果: ' + ('全て合格' if not fails else f'{len(fails)} 件失敗: {fails}'))
sys.exit(1 if fails else 0)
