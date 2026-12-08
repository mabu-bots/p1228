# deploy — 運用資産（systemd ユニット・タイマーとスクリプト）

本番（台1 yanagi）の配置物は、Bot 本体の systemd ユニット5件と、
Bot 本体とは独立した systemd タイマー3種で構成する（仕様は DESIGN
§3.4）。本書には Phase 5（本番切り替え）の手順も含める。

## Bot 本体のユニット

| ユニット | 対象 | 起動コマンド | env ファイル |
|---|---|---|---|
| `p1228-general.service` | 星燈 | `node /opt/p1228/dist/src/index.js general` | `/etc/p1228/general.env` |
| `p1228-backstage.service` | 影縫 | `node /opt/p1228/dist/src/index.js backstage` | `/etc/p1228/backstage.env` |
| `p1228-tsuyu.service` | 月結 | `node /opt/p1228/dist/src/index.js tsuyu` | `/etc/p1228/tsuyu.env` |
| `p1228-read-aloud-a.service` | 言ノ葉 | `node /opt/p1228/dist/src/index.js read_aloud_a` | `/etc/p1228/read-aloud-a.env` |
| `p1228-read-aloud-b.service` | 紡言 | `node /opt/p1228/dist/src/index.js read_aloud_b` | `/etc/p1228/read-aloud-b.env` |

- 旧構成の `p1228-gateway.service` は新構成では存在しない。各 Bot が
  自分のトークンで Discord へ直接接続する。
- ユニットは旧構成と同じ OS ユーザー（`p1228-general` /
  `p1228-read-aloud-a` / `p1228-read-aloud-b`、グループ `p1228`）で
  動かす。裏方は新規 OS ユーザー `p1228-backstage`（グループ
  `p1228`）を作って動かす。
  動かし、`WorkingDirectory=/opt/p1228`、`ProtectSystem=strict` の
  もとで書き込み先を `ReadWritePaths`（DB ディレクトリ、読み上げは
  音声キャッシュも）だけに絞る。
- 配置: `deploy/systemd/p1228-*.service` → `/etc/systemd/system/`

### 裏方（backstage）の有効化手順

裏方は新規 Discord アプリケーションが前提のため、通常の配置とは
別に次の前提が揃ってから有効化する。

1. Developer Portal で新規アプリケーションを作成し、Bot を有効化。
   Privileged Gateway Intents の Server Members と Message Content
   を ON にする
2. Bot トークンを `/etc/p1228/backstage.env` に
   `P1228_BACKSTAGE_TOKEN` として保存する（mode 600）。
   あわせて `P1228_DB_PATH=/var/lib/p1228/database/p1228.db` を入れる
3. OS ユーザーを作る: `useradd --system --no-create-home
   --shell /usr/sbin/nologin p1228-backstage` のうえで
   `usermod -aG p1228 p1228-backstage`
4. Bot を夜凪鯖へ招待する（権限: メッセージ送信、チャンネル管理、
   ロール管理、メッセージ履歴の閲覧など自動処理に必要なもの）
5. ビルド・配置してから
   `systemctl enable --now p1228-backstage.service`

### 月結（tsuyu）の有効化手順

月結は公式サイト（Yanagi）連携の通知専用 Bot。前提が2系統ある。

Discord 側:
1. Developer Portal で新規アプリケーションを作成し、Bot を有効化
   する。特権 intent は不要（何も ON にしなくてよい）
2. Bot トークンを `/etc/p1228/tsuyu.env` に `P1228_TSUYU_TOKEN`
   として保存する（mode 600）。あわせて
   `P1228_DB_PATH=/var/lib/p1228/database/p1228.db` を入れる
3. OS ユーザーを作る: `useradd --system --no-create-home
   --shell /usr/sbin/nologin p1228-tsuyu` のうえで
   `usermod -aG p1228 p1228-tsuyu`
4. Bot を夜凪鯖へ招待する（権限: 通知先チャンネルでのメッセージ
   送信と埋め込みリンクのみで足りる）

サイト連携側（tsuyu.env へ追記）:
5. `YANAGI_API_BASE_URL`（公式サイトのベース URL）、
   `YANAGI_INTEGRATION_SECRET`（サイト側と共有するシークレット）、
   `P1228_TSUYU_NOTIFY_CHANNEL_ID`（通知先チャンネル ID）を設定する。
   間隔を変える場合のみ `P1228_TSUYU_POLL_SECONDS`（既定60）
6. サイト側に連携エンドポイント
   `GET /api/integration/notifications` が実装済みであること
   （契約は src/tsuyu/site-notify.ts の冒頭コメント参照。
   Yanagi 側の実装は別作業）
7. ビルド・配置してから `systemctl enable --now p1228-tsuyu.service`

## タイマー3種

| タイマー | 周期 | 実体スクリプト | 内容 |
|---|---|---|---|
| `p1228-db-backup.timer` | 毎日 03:50 UTC | `p1228-backup-sqlite.sh` | SQLite のオンラインバックアップ（`.backup` 使用。WAL 稼働中の DB を `cp` しない）。完全性確認つき。保持は日次7世代＋週次コピー84日。バックアップ側では event_inbox / event_dead_letters の payload を除去する（`P1228_EVENT_PAYLOAD_BACKUP_POLICY=redact` 必須） |
| `p1228-log-archive.timer` | 毎日 03:20 UTC | `p1228-archive-logs.sh` | journald ログの日次アーカイブ（gzip、完全性検証つき）。保持90日で削除。対象は Bot 5ユニット＋タイマー3ユニット＋system（新構成では Gateway ユニットが無い） |
| `p1228-storage-monitor.timer` | 起動3分後＋10分間隔 | `p1228-monitor-storage.sh` | ディスク / inode 使用率の監視。閾値超過時は Webhook 通知のみで、自動削除はしない |

## 配置先（サーバー側）

- ユニット: `deploy/systemd/*` → `/etc/systemd/system/`
- スクリプト: `deploy/scripts/*.sh` → `/usr/local/sbin/p1228-<名前>.sh`
  （ユニット側の `ExecStart` がこのパスを指す）
- 環境ファイル: `/etc/p1228/storage.env`（各 service が
  `EnvironmentFile=-/etc/p1228/storage.env` で任意読み込みする。
  `P1228_DB_PATH` や `P1228_ALERT_WEBHOOK_URL` 等の上書きはここで行う）
- 有効化: `systemctl enable --now p1228-db-backup.timer
  p1228-log-archive.timer p1228-storage-monitor.timer`

## Phase 5: 本番切り替え手順

前提: 切り替え時期の決定（DESIGN §6-1）と、利用の少ない時間帯での
実施。DB は新版が既存 DB をそのまま読めることを、本番 DB のコピー
で事前検証済みであること（2026-12-02 に検証: migration 1〜4 を
認識し、Bot 3件・ポイント口座4件／残高合計39・台帳39件を読み戻した）。

### 1. 事前準備とバックアップ

1. 稼働ファイルと旧 repo の差分監査を行う（ファイルコピー配置のため、
   過去に旧スナップショット稼働の前例がある。2026-12-02 の監査では
   Gateway バイナリは旧 repo HEAD 直前のコミットでビルドされ、
   実質差分はドキュメントのみだった）。
2. 旧版一式をバックアップする: `/opt/p1228`（→
   `/opt/p1228.bak-<日付>-pre-rebuild`）、`/etc/p1228`、DB の
   オンラインバックアップ（`p1228-backup-sqlite.sh` と同じ方法。
   WAL 稼働中のファイルを直接 `cp` しない）。
3. 新版をビルドする（`git archive` で取得したツリーで `npm ci` →
   `npm test` → `npm run build`）。

### 2. 環境変数の対応（env ファイルの作り替え）

旧構成のトークンは `gateway.env` に集約され、変数名も新版と異なる。
切り替え時に Bot ごとの env ファイルを新版の名前で作り替える
（値はサーバー上で移し替え、チャットやリポジトリに書かない）。

| 新版の変数 | 旧構成での置き場所 |
|---|---|
| `P1228_GENERAL_TOKEN` | `gateway.env` の `P1228_GENERAL_BOT_TOKEN` |
| `P1228_READ_ALOUD_A_TOKEN` | `gateway.env` の `P1228_READ_ALOUD_A_BOT_TOKEN` |
| `P1228_READ_ALOUD_B_TOKEN` | `gateway.env` の `P1228_READ_ALOUD_B_BOT_TOKEN` |
| `P1228_DB_PATH` | `storage.env` と同じ値（`/var/lib/p1228/database/p1228.db`）。3 Bot 共通で必須 |
| `LLAMA_BASE_URL` | general.env の `P1228_LLAMA_BASE_URL`（値 `http://127.0.0.1:8080` は新版の既定と同じ） |
| `VOICEVOX_BASE_URL` | read-aloud-*.env の `P1228_AUDIO_ENGINE_URL`（値 `http://127.0.0.1:50021` は新版の既定と同じ） |
| `P1228_AUDIO_CACHE_DIR` ほか | read-aloud-*.env の同名変数（`/var/cache/p1228/audio`、512MB、24時間）をそのまま引き継ぐ |

旧 Worker 用の変数（`P1228_GATEWAY_URL` / `P1228_WORKER_SECRET` 等）
は新版では使わない。

### 2.5 DB ディレクトリのグループ共有（必須）

旧構成では DB を開くのが Gateway（OS ユーザー `p1228`）だけだった
ため、DB ディレクトリは所有者だけが触れる権限（700／600）で足りた。
新構成では Bot ごとに別 OS ユーザー（`p1228-general` 等）が同じ DB
を開くので、共通グループ `p1228` で共有できるように切り替え時に
一度だけ変更する。これを忘れると起動時に `SQLITE_CANTOPEN` で
落ちる（2026-12-02 の切り替えで実際に踏み、対処した）。

```bash
chgrp p1228 /var/lib/p1228/database && chmod 2770 /var/lib/p1228/database
chgrp p1228 /var/lib/p1228/database/p1228.db* && chmod 660 /var/lib/p1228/database/p1228.db*
```

あわせて各ユニットの `UMask=0007` で、WAL／SHM ファイルも
グループ書き込み可能な状態で作られるようにする。

### 3. 段階切り替え

Bot 単位で1体ずつ切り替える。旧構成は Gateway が3体の接続を持つ
ため、Bot 単位の切り替えでも最初に Gateway を止める必要があり、
3体とも短時間オフラインになる。順序は星燈 → 言ノ葉 → 紡言とし、
1体ごとに §4 の確認を通してから次へ進む。

1. 旧ユニット4件を停止・無効化する（`p1228-gateway` /
   `p1228-general` / `p1228-read-aloud-a` / `p1228-read-aloud-b`）。
2. 新版の配置物を `/opt/p1228` に置く（`dist/`、`node_modules/`、
   `package.json`）。DB ファイルには触れない。
3. 新ユニット3件と差し替えたタイマースクリプトを配置し、
   `systemctl daemon-reload` する。
4. 星燈（`p1228-general`）を起動し、§4 を確認する。続いて言ノ葉、
   紡言の順に起動・確認する。
5. コマンド定義は Bot の READY 時に自動で再登録される（新版は
   起動時に `applicationCommands` へ一括登録する）。旧
   `p1228-sync-commands.sh` の手動実行は不要。

### 4. 確認項目（DESIGN §5.3）

- 3 Bot の READY とプレゼンス切替の着地（分境界の ±20ms 目安）と
  障害表示の優先
- 星燈コマンドの代表動作（/ping、/points、設定系1件）、ロール
  パネル・チケットのボタン動作
- 読み上げ /join・/say の実再生
- DB のポイント残高・ショップ・設定が切り替え前と一致すること
- タイマー3種が従来どおり動くこと（特にログアーカイブの対象
  ユニット名が新構成と一致していること）

### 5. ロールバック

1. 新ユニット3件を停止する。
2. `/opt/p1228` をバックアップした旧版の配置に戻し、`/etc/p1228`
   の env ファイルも旧構成のものに戻す。
3. 旧ユニット4件を有効化して起動する。DB は新版が変換を行わない
   設計のため原則として巻き戻し不要だが、新版稼働中に生じた差分を
   捨てる判断をした場合は、切り替え時点の DB バックアップから復元
   する（`restore-sqlite.sh`）。

## 信頼モデルの運用設定

公開は現行の5 Bot そのもので行い、別アプリ・別 DB の公開版は
作らない（2026-12-08 の方針転換。旧公開版用のユニット案と env
雛形は削除した）。未信頼ギルドの監視と信頼判断レポートに使う
環境変数は、各 Bot の env ファイル（`/etc/p1228/*.env`）へ置く。

| 変数 | 置き場所 | 内容 |
|---|---|---|
| `P1228_OWNER_USER_ID` | `general.env` | Bot オーナーのユーザー ID。`/owner` の実行者判定に使う。未設定なら `/owner` は無効 |
| `P1228_OPS_WEBHOOK_URL` | `general.env` / `read-aloud-a.env` / `read-aloud-b.env` | 信頼判断レポートの送信先 Webhook。未設定ならレポートはログのみ |
| `P1228_PREMIUM_GUILDS` | `general.env` / `read-aloud-a.env` / `read-aloud-b.env` | 未信頼ギルドで `/ai` と読み上げを解禁するギルド ID（カンマ区切り）。解禁時も日次クォータが付く |

Discord 側の公開設定は Developer Portal で各アプリケーションの
Public Bot を ON にする（ユーザー作業）。

## 注意

- バックアップ／アーカイブの障害で Bot 本体を止めない（旧実装の
  方針どおり、タイマー側は独立に失敗する）。
