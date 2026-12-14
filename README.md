# tape

フィールドレコーディング素材アプリと、テープループ・スケッチアプリ(PWA)。

- `probe/` … PWAで要件を満たせるかを実機で確かめる試験ページ
- `tests/` … ヘッドレス Chrome での自動テスト(`python3 tests/probe_test.py probe`)

録音した音はスマホの中だけに保存され、外部には送信されません。
