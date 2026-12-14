# tape

フィールドレコーディング素材アプリと、テープループ・スケッチアプリ(PWA)。

- `probe/` … PWAで要件を満たせるかを実機で確かめる試験ページ
- `field/` … FIELD 素材レコーダー(PWA)。https://bikklebikkli-prog.github.io/tape/field/
- `tests/` … 自動テスト
  - `node tests/unit.mjs`(WAV・名前・オフライン用一覧)
  - `python3 tests/field_test.py .`(録音・棚・再生・復元・移し替え。ヘッドレス Chrome + 仮想マイク)
  - `python3 tests/edit_test.py .`(いじる画面のつまみ・拡大・微調整・ループ再生)
  - `python3 tests/export_test.py .`(渡す: MPC / Lofi 変換経由 / Lofi 直接、変換の正しさ、長さ制限、共有、中止)
  - `node tests/dsp_test.mjs`(音の計算: 時間・媒体・構成の数値テスト)
  - `python3 tests/chain_test.py .`(チェーン: 積む・つまみ・XY・並べ替え・試聴・作る)
  - `python3 tests/long_test.py .`(10分の素材でメモリを使いすぎないか)
  - `python3 tests/render_test.py .`(切る・いじる: 角度・フェード・リバース・ノーマライズ・印で分割を1サンプル単位で確認)
  - `python3 tests/probe_test.py probe`(試験ページ)

録音した音はスマホの中だけに保存され、外部には送信されません。
