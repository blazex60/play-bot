# CLAUDE.md — music-bot

## 概要

Discord VC で YouTube 音楽をストリーミング再生する Bot。
discord.js v14 + @discordjs/voice + yt-dlp + FFmpeg で構成。

---

## 開発環境

| 項目 | 内容 |
|---|---|
| Runtime | Node.js >= 20（本番 Bot / Web）。テストとパッケージ管理は bun >= 1.2 |
| パッケージ管理 | bun |
| Discord ライブラリ | discord.js v14 + @discordjs/voice |
| 音楽取得 | yt-dlp (child_process.spawn) |
| 音声処理 | FFmpeg |
| デプロイ | Docker Compose |

---

## よく使うコマンド

```bash
bun install
node src/discord/deploy.js      # スラッシュコマンドを Discord に登録
node src/discord/main.js       # Bot 起動
docker compose up --build
```

---

## ファイル構成

| ファイル | 役割 |
|---|---|
| `src/discord/main.js` | Bot エントリーポイント（コマンドロード・イベント処理） |
| `src/playback/sessions.js` | VC セッション共有状態（joinVoiceChannel・GuildQueue・GuildPlayer） |
| `src/playback/player.js` | GuildPlayer（PCM ミキサー・クロスフェード・ウォッチドッグ） |
| `src/playback/queue.js` | GuildQueue（LoopMode: OFF/TRACK/QUEUE） |
| `src/media/search.js` | yt-dlp 連携（検索・メタデータ取得・ストリーム URL 解決） |
| `src/discord/views.js` | 検索結果ボタン UI（ActionRowBuilder） |
| `src/discord/commands/` | 16 個のスラッシュコマンド |
| `src/discord/deploy.js` | スラッシュコマンド登録スクリプト |
| `src/discord/botConfig.js` | `data/bots.json` の読み込み（Bot の一覧・役割・トークンの環境変数名） |
| `src/discord/botPool.js` | ログイン中の Bot の一覧と、/play で空いている Bot を選ぶ処理 |
| `src/discord/botApi.js` | Web process から呼ぶ loopback-only internal API |
| `src/web/server/` | Fastify Web server、OAuth、SQLite-backed session/token/import routes |
| `web/src/` | React dashboard UI |
| `web/dist/` | Docker build stage が生成し、`music-web` が配信する静的 assets |

---

## Web UI / OAuth アーキテクチャ

`docker-compose.yml` は同じ image から `music-bot` と `music-web` を別 process として起動する。

- `music-bot`: Discord client、VC connection、`sessions` Map、`GuildPlayer`、`GuildQueue` を保持する。`src/discord/botApi.js` は `127.0.0.1:${BOT_API_PORT}` に bind し、`BOT_API_TOKEN` bearer なしの呼び出しを拒否する
- `music-web`: `node src/web/server/index.js` で起動する。React dashboard を `web/dist` から配信し、Discord/YouTube OAuth、cookie session、encrypted token store、import history を SQLite に書く
- `cloudflared`: `WEB_PORT` だけを tunnel する。Bot API port は絶対に tunnel しない

Bot process は `better-sqlite3` を開かない。SQLite は Web process 専用で、Bot のライブ操作は internal HTTP API 経由に限定する。

### Web routes

- `/` public landing page
- `/dashboard` メインダッシュボード(single-screen)
- `/admin` guild admin 専用画面(`extended` 権限が必要)
- `/help` コマンド一覧の詳細ヘルプ(公開ページ)
- `/login` Discord OAuth entry
- `/login/demo` Google 審査担当者向けのパスワード保護デモログイン(`DEMO_LOGIN_ENABLED` 有効時のみ)
- `/callback/*` OAuth callback fallback screen
- `/api/*` authenticated dashboard data/control routes
- `/auth/discord`, `/auth/youtube` OAuth routes

### Web UI scope

`/dashboard` は single-screen 構成。Now playing、transport controls、autoplay/personalize パネル、queue reorder/remove、YouTube playlist browser、import panel、post-import match review、「My Playlists」保存済みプレイリストの作成・編集・キュー投入を1画面に表示する。`/admin` は権限マトリクス(コマンドごとの許可/拒否)・表示設定(public/personal)・操作ログ一覧を guild 管理者向けに表示する。プレイリスト連携は YouTube のみサポートする。Spotify（2026年2月の仕様変更で Development Mode アプリの認可ユーザー数上限が 5 人に縮小されたため）と Apple Music は OAuth ルート・DB 上のトークン・import パイプラインを含めて削除済み。

**YouTube の OAuth スコープ**: `https://www.googleapis.com/auth/youtube.readonly`（`src/web/server/config.js`）。自分の非公開プレイリストの一覧・中身の読み取りのみに必要な最小権限で、書き込み系スコープは不要。ただし Google の「Testing」公開ステータスのままだと（1）テストユーザー数が最大100人、（2）各ユーザーの認可が7日で失効し再連携が必要、という制約がある。ユーザー数や運用期間次第では Google の App Verification（本番公開のための審査）が必要になる場合がある。

**デモログイン機能**: Google OAuth 審査担当者がDiscordアカウントを作成せずに YouTube 同意画面に到達するための限定的なログイン機能。`DEMO_LOGIN_ENABLED` / `DEMO_LOGIN_PASSWORD`（`.env` のみ、`DEMO_LOGIN_PASSWORD` が未設定なら自動的に無効）で制御される。非公開の `/login/demo` ページからパスワードを入力すると、固定ID `google-review-demo` のデモユーザーとしてセッションが発行され、ダッシュボード表示・YouTube OAuth 連携・プレイリスト閲覧といった審査に必要な導線を辿れる。セキュリティ根拠として、デモユーザーは実 Discord ギルドに所属しないため、実 Bot 操作時に必須の `requireBotPermission()` ギルド権限チェック（`src/web/server/routes/route-utils.js`）により自然に 403 で遮断される。追加のアクセス制御コードは不要。**審査完了後は `DEMO_LOGIN_ENABLED` を外す（または `false` にする）ことで即座に無効化できる**。無効化時は起動時のクリーンアップとして `web_sessions`・`service_links` の `discord_id='google-review-demo'` 行を自動削除するため、既存のデモセッションや連携済み YouTube トークンがそのまま使われ続けることはない。また、デモアカウントは全審査担当者が同じ固定IDを共有する設計のため、`service_links` の連携情報は担当者間で使い回されると前任者の非公開プレイリストが次のログインから閲覧可能になってしまう。これを防ぐため、デモログイン成功のたびにも既存の `service_links` 行を削除してから新規セッションを発行する。手動クリーンアップとして残るのは `discord_users` テーブルの行のみで、削除すればデモアカウント関連のデータを完全に除去できる。

---

## 音声実装の詳細

音声関連はすべて `@discordjs/voice` で処理する。`ytdl-core` や他の音声ライブラリは使わない。

### VC 接続 (`src/playback/sessions.js`)

```text
joinVoiceChannel({ selfDeaf: true }) → entersState(Ready, 30s)
```

- **`network_mode: host` 必須** — Docker の bridge NAT が UDP をブロックし `entersState(Ready)` がタイムアウトする。`docker-compose.yml` に `network_mode: "host"` を設定すること（Linux 専用、Mac/Windows 不可）
- **`@discordjs/voice` は `^0.19.2` 以上を使うこと** — Discord が 2024年11月に旧暗号化方式（`xsalsa20_poly1305` 系）を廃止し、`aead_xchacha20_poly1305_rtpsize` / `aead_aes256_gcm_rtpsize` が必須になった。0.17.x 以前は接続しても UDP ハンドシェイクが失敗する

### 音声ストリーム (`src/media/search.js` → `src/audio/` → `src/playback/player.js`)

```text
resolveAudioStream(url) → yt-dlp stdout → ffmpeg s16le (PcmSource)
                                              ↓
                              MixStream (20ms PCM frames)
                                              ↓
                         createAudioResource(StreamType.Raw)
```

- **yt-dlp の stdout を ffmpeg にパイプして s16le にする** — `yt-dlp --get-url` で URL 文字列を取得して FFmpeg に渡す方式は、googlevideo URL へのアクセスに必要なヘッダーが揃わず音声がストールする。`yt-dlp -o -` で stdout にパイプし、`PcmSource` が ffmpeg で PCM 化する
- **`StreamType.Raw`** — セッション中ずっと生きる単一の `MixStream` を 1 度だけ resource 化する。曲送りは `AudioPlayerStatus.Idle` ではなく `MixStream` の `trackend` / クロスフェード完了で駆動する
- **normalize は再生経路で強制** — クロスフェード品質のため、尺が分かる長さ制限内の曲は loudnorm + 無音トリムを適用する。尺不明（ライブ等）と 30 分超はストリームソースへ。失敗時も未正規化のストリームソースへフォールバックする

### ウォッチドッグ (`src/playback/player.js`)

- **`playbackDuration` の進捗で判定する** — `stateChange` イベントは再生開始時に一度しか発火しないため、それを基準にすると正常再生中でも常に 30 秒で誤発火する。`state.playbackDuration` が 10 秒間隔で増加しているかを確認し、増加が止まった場合のみストールと判定して `MixStream.dropCurrent()` する
- **`#hadError` フラグ** — 音声エラー発生時に TRACK ループモードで同一トラックへ無限リトライしないよう、エラー時は `queue.next({ forceAdvance: true })` で強制スキップする。フラグ値は `next()` を呼ぶ前に退避してからリセットすること（順序が逆だとフラグが無効になる）

---

## 設計上の制約

- **selfDeaf はネイティブ対応** — `joinVoiceChannel({ selfDeaf: true })` を使用
- **AudioPlayerStatus.Idle イベント** — ミキサー経路では曲終了の合図ではない。想定外の Idle は mixer resource の再 `play()` による復旧トリガ
- **キュー枯渇時は遅延退出** — 再生するものが尽きても即退出せず、テキストチャンネルに予告して `IDLE_LEAVE_DELAY_MS`（既定 3 分、`0` で即退出）後もアイドルなら退出する（`src/playback/idleLeave.js`）。曲が開始されたら予約を取り消す。`/leave` と VC 無人化は従来どおり即時
- **ステム分離は GPU なら曲全体、CPU なら区間** — 本番には GTX 970 がパススルーされていて、Demucs（htdemucs、torch 2.7.1+cu126）は曲全体を約 27 秒で分離できる（`DEMUCS_DEVICE=auto` で自動判定、`src/audio/demucsDevice.js`）。CUDA で失敗したら、その 1 件を CPU でやり直し、以降の処理も CPU に切り替える。CPU では再生より遅い（8 vCPU・4 スレッドで RTF 約 1.24）ので、各曲の冒頭 60 秒と末尾 75 秒だけを 1 回の Demucs 実行で分離する（`src/audio/stemConfig.js`）。torch を上げるときは、Maxwell（sm_50）に対応しているか確認する。stem-mix は、両側のフェード範囲がこの区間に収まる候補だけを選ぶ。スレッド数・タイムアウトの係数・機能スイッチは `.env` で変えられる。値を変えたら `scripts/bench-demucs.mjs` で測り直す
- **ボーカル解析はステムから取る** — 曲の解析（BPM・ダウンビート・フレーズ）では Demucs を動かさない（`analyzeTrackFile` の `vocalActivity: 'deferred'`）。ステム分離が終わったら、分離した区間のボーカルと伴奏の音量からボーカルの有無を判定し、解析結果に後から反映して保存する（`analyzeVocalActivityFromStems` → `applyVocalActivity`）。反映されるまでは `analysisSource: 'none'` のままなので、ボーカルについて安全かどうかは「未確認」として扱われる。以前は realtime キューの 1 スレッドで Demucs を回していて、9 割の曲が 300 秒でタイムアウトし、解析そのものが切り替えに間に合っていなかった
- **拍と小節の頭は Beat This! で取る** — GPU が使えるときは、曲全体を Beat This!（CPJKU、コードと重みは MIT）で解析する。常駐する Python のワーカーで動かすので、モデルの読み込みは 1 回だけで、1 曲 1〜2 秒で終わる（`src/audio/beatThis.js`、`src/audio/beat_this_worker.py`）。検出した拍には等間隔の格子を当てはめ、格子から外れた拍は捨てる。信頼度は、拍が格子にどれだけ乗っているかで決める（`src/audio/beatGrid.js`）。CPU のときや、ワーカーが 3 回続けて失敗したときは、aubio と低音域による小節の頭の推定に戻る（`BEAT_TRACKER` で切り替えられる）。aubio は本番の J-POP・ボカロで冒頭と末尾の BPM が 1.25〜1.5 倍ずれることがあり、小節の頭もほとんど見分けられていなかった。倍や半分のテンポで拍を取ることはあるが、切り替え側が 2 倍・0.5 倍として扱う。拍と小節の頭の信頼度は、冒頭と末尾で別々に保存し、切り替えでは出ていく曲の末尾と入ってくる曲の冒頭だけで判定する（`sideBeatConfidence` / `sideDownbeatConfidence`）
- **自動再生はテンポの近い曲を優先する** — beatmix は 2 曲のテンポ差が 6% 以内でないと使えない。そのため自動再生では、関連曲の上位 5 件のうち、解析済みでテンポが合う最初の曲を選ぶ（`preferTempoCompatible`、`src/playback/autoplay.js`）。倍や半分のテンポは、小節の長さが合わず beatmix が断るので、合うとは扱わない（`isBeatmixTempoCompatible`）。解析がない曲や、1.5 秒以内に解析を取得できなかったときは、これまでどおり 1 位の曲を選ぶ。利用者が積んだキューの順番は変えない
- **複数 Bot は 1 プロセスで動かす** — `data/bots.json`（Git 管理外。書き方は `bots.example.json`）に書いた Bot すべてに、1 つの `music-bot` プロセスからログインする。トークン本体は `.env` に置き、`bots.json` には環境変数名（`tokenEnv`）だけを書く。`role: "main"` はちょうど 1 つで id は `main`。スラッシュコマンドの受け付けと、Bot が自分から送る投稿（退出予告・自動再生の通知・おすすめ）はメイン Bot だけが行う。`role: "sub"` は VC に入って再生するだけ。/play（とダッシュボードからの投入）は、呼び出し元の VC に既にいる Bot を使い、いなければ `bots.json` の並び順で空いている Bot を選ぶ（`botPool.js` の `pickFreeBot`。サーバーに入っていない Bot や、その VC に接続・発言できない Bot は飛ばす）。再生セッションのキーは `<botId>:<guildId>`。サーバー設定・権限・再生履歴は全 Bot で共通。`bots.json` がなければ `DISCORD_TOKEN` のメイン Bot 1 台で、従来どおりに動く
- **循環インポート防止** — `sessions.js` が共有状態を管理。`index.js` と `play.js` の双方向依存を排除

## シークレット管理

- `DISCORD_TOKEN` / `CLIENT_ID` は必ず `.env` に書く。サブ Bot のトークン（`bots.json` の `tokenEnv` で指定した変数）も `.env` に書く
- Web UI では `DISCORD_CLIENT_SECRET`, `GOOGLE_CLIENT_SECRET`, `WEB_SESSION_SECRET`, `BOT_API_TOKEN`, `MUSICBOT_TOKEN_ENC_KEY` も `.env` のみ
- OAuth redirect URI は `PUBLIC_BASE_URL` から導出する。Discord だけ `DISCORD_OAUTH_REDIRECT` で明示 override 可能
- ソースコードにシークレットを書かない
