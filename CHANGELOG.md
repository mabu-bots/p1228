# 変更履歴

## Unreleased

### 変更

- 本番切り替え（Phase 5）を 2026-12-02 に実施し、台1 の3 Bot（星燈／言ノ葉／紡言）が本リポジトリの v0.1.0 で稼働するようになった。旧構成（Go Gateway ＋ TypeScript Workers）は停止し、旧配置と DB バックアップはサーバー上に復元可能な形で保持している

### 修正

- 星燈の systemd ユニットに `UMask=0007` が無く、別 OS ユーザーで動く3 Bot が同じ SQLite DB を共有する構成で WAL／SHM ファイルの権限が揃わない問題を修正した。あわせて切り替え手順に DB ディレクトリのグループ共有（`p1228` グループで 2770／660）を必須手順として明記した（初回起動時の `SQLITE_CANTOPEN` の対処）

### 追加

- 読み上げ Bot の完備化（Issue #14）: 設定・辞書の編集コマンドを追加した。/config（自分用）と /guild-config（サーバー用、変更はサーバー管理権限）で自動読み上げの有効化・話者・話速・音量の表示／変更／リセット、/dictionary で読みの登録・削除・一覧（自分用／サーバー用）、/speakers で話者一覧。話者は名前検索のオートコンプリート対応。これにより自動読み上げの有効化を含め、Discord 上だけで読み上げ運用を完結できる
- Phase 5（本番切り替え）の準備として、Bot 本体の systemd ユニット3件（星燈／言ノ葉／紡言、TS 単一構成の入口を Bot 単位で起動）を追加し、`deploy/README.md` に切り替え手順（バックアップ、環境変数の対応表、Bot 単位の段階切り替え、確認項目、ロールバック）を明記した
- ワンコマンドビルド（`build.sh` / `build.bat`）を追加した

### 変更

- ログアーカイブの対象サービスから旧構成の `p1228-gateway` を外した（新構成では Gateway ユニットが存在しない）

## v0.1.0（2026-11-28）

ゼロから再実装した最初の版。旧実装（Go Gateway ＋ TypeScript Workers）を TypeScript 単一構成へ置き換える再実装の Phase 1〜4 を含む。本番切り替え（Phase 5）は未実施で、現行版が稼働を続けている。

### 追加

- 土台と DB 層: 既存の本番 SQLite スキーマ（migration 001〜004、アプリケーションテーブル25件）をデータ変換なしでそのまま開ける DB 層と、全テーブル向けの型付きアクセサ
- 星燈の全18コマンド（サブコマンド25件）: welcome/goodbye、autorole、blacklist、logs、sticky、role-panel、ポイント経済（game-config、omikuji、points、lottery、shop、buy）、vc-auto、ticket、tsukigakure、ローカル LLM を使う /ai、/ping
- 言ノ葉・紡言の読み上げ: /join /leave /say、VC 参加中チャンネルの自動読み上げ、設定（Global → Guild → User）と共有辞書の適用、Guild ごとのキュー（上限50件）、VOICEVOX 互換エンジン連携と音声キャッシュ（上限512MB・TTL 24時間）
- プレゼンスサイクル: Playing を分粒度で「起動経過時間」と「現在時刻 JST」に1分交代表示し、壁時計の分の偶奇で全 Bot 同期、境界の200ms前に先行送信する（旧実装の数値仕様を引き継ぎ、境界アラインをテストで検証）
- 運用タイマー3種の systemd 定義とスクリプト: SQLite バックアップ（毎日 03:50 UTC）、ログアーカイブ（毎日 03:20 UTC、90日保持）、ストレージ監視（10分間隔、通知のみ）
- テスト108件、CI（ビルド＋テスト）、OSS 文書一式（README 英・日、DESIGN、CONTRIBUTING、SECURITY ほか）

### 判断

- 実装構成は TypeScript 単一構成に寄せる（旧構成の Gateway 分離は廃止し、各 Bot が自分のトークンで直接接続する）
- バージョンは v0.1.0 から振り直す。詳細な判断記録は DESIGN.md §7 を参照
