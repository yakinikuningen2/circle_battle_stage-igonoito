# Issue #45：Cloudflare＋Neon 技術検証（PoC-1〜3）総合整理・Go / No-Go 判定レポート

- **作成日**: 2026年12月9日
- **対象 Issue**: Issue #45（Cloudflare＋Neon の技術検証と採用判定）
- **対象範囲**: バックエンド（Hono）・データベース（Neon PostgreSQL / Hyperdrive）・Discord Bot（HTTP Interaction）・リアルタイム通信（Durable Objects WebSocket Hibernation）
- **範囲外（別 Issue 切り出し）**: フロントエンド配備検証・移行（PoC-4）は新規 **Issue #50** へ切り出し済み（フロントエンド担当者へ割当）
- **関連記録**: [poc/README.md](./README.md)（全詳細計測ログ・実行手順）

> **最終判定の要点（4 軸分離）**
> 1. **技術的な実現可能性**: **Go（確認済み）** — PoC-1〜3 の全機能要件を実クラウド（無料プラン）上で実証。
> 2. **正式実装への移行可否（バックエンド・DB・Bot・リアルタイム）**: **条件付き Go** — #46 / #47 / #48 / #49 / #16 で必須課題（`workerd` 互換修正・2 系統の二重登録防止整理・一覧軽量契約検証の安全性レビュー・PoC コード排除・監視と無料枠限界時対応方針）を解消する前提で移行開始。
> 3. **無料プラン（Workers Free）での安定運用可否**: **条件付き保留（CPU 目標未達・監視付きで無料優先運用）** — 書込系の CPU p95 が 10 ms 目標未達であることを明記。今回の検証範囲で `exceededCpu` は 0 件だったが、**本番の安定性を保証するものではない**。無料枠限界時は「Free 継続優先 → チーム判断で Workers Paid（月額最低 $5・追加料金の可能性あり）検討 → 有料不可時は Node.js フォールバック検討（代替配備先は未確保）」の順で対応し、自動的な有料プラン変更は禁止する。
> 4. **システム全体の本番公開可否**: **保留（#50 等の完了待ち）** — フロントエンド配備（#50）および正式実装（#46〜#49 / #16）の完了後にシステム全体の本番公開を最終判断する。

---

## 1. PoC 結果の総合整理

### 1.1 PoC-1：DB 接続方式比較・CRUD・排他制御・マイグレーション・CPU 最適化

対象：[poc/cloudflare-backend](./cloudflare-backend/package.json)（`logeek-backend-poc`、Cloudflare Edge `NRT` → Neon Free Singapore PostgreSQL `16.16`）

#### 実測結果サマリー
| 検証領域 | Hyperdrive（キャッシュ無効）＋ `pg.Client` | Neon WebSocket Pool（`@neondatabase/serverless`） |
| :--- | :--- | :--- |
| **基本接続・ウォーム連続 5 回平均** | `419 ms`（`-37%`）、`cpu: 4〜8 ms` | `663 ms`、`cpu: 4〜5 ms` |
| **並行 5 本（全体 / 最大 CPU）** | 全体 `535 ms`（`-53%`）、最大 `17 ms` | 全体 `1,134 ms`、最大 `39 ms` |
| **CRUD・排他制御・ロールバック全 11 項目** | 全件合格（既存サービス無改変で直接再利用） | 全件合格（`Database` 型差異のため PoC 用ラッパー必要） |
| **CRUD ウォーム応答平均（一覧 / POST / PATCH）** | `91 ms` / `475 ms`（Opt 2 後 `395 ms`） / `635 ms`（Opt 2 後 `554 ms`） | `339 ms` / `756 ms` / `956 ms` |
| **Neon 自動休止・コールド復帰** | 7 分 37 秒無通信後に `200` 透過復帰（`1,496 ms`）。Neon Console で **`Endpoint Inactive` 遷移**を確認（累積 `0.21 / 100 CU-hours`） | 7 分 39 秒無通信後に `200` 透過復帰（`1,403 ms`） |
| **WSS マイグレーション（TCP:443）** | 既存 `0000_sad_joystick.sql` を `migrate-ws.mjs` で適用（`1,939 ms`）・冪等性再実行（`598 ms`）確認済み | 同左 |
| **Step 4.5 CPU 最適化後（Opt 3・欠損率 `0.0%`）** | 読取 10 件 p95 **`7 ms`** (`0%`)、50 件 p95 **`10 ms`** (`0%`)、100 件 p95 `13 ms` (`6.7%`)、タグなし `PATCH` p95 **`8 ms`** (`0%`)。<br>**全体 p95 `28 ms`（超過率 `22.4%`）、タグ付き `POST` 超過率 `53.3%`・`PATCH` 超過率 `60.0%`、`exceededCpu = 0`（今回の検証範囲）** | 代替候補として維持（Step 4 時点で全体 p95 `25 ms`・超過率 `28.8%`） |

#### 達成事項
- 既存 `packages/shared`・`apps/backend/drizzle/`・`apps/backend/src/db/schema.ts`・`post-write-service.ts`・`post-read-service.ts` を強制キャストなし（`any`/`as unknown` 0 件）でそのまま再利用できることを実証。
- 依存バージョン（`drizzle-orm@0.39.3`, `pg@8.23.1`, `hono@4.13.23`, `zod@3.25.76`）を既存と一致させつつ、`wrangler.jsonc` の `alias` で重複バンドル 0 件へ統一。
- `FOR UPDATE` 行ロック・5 並行 `PATCH`・並行 `PATCH+DELETE`・登録/更新途中失敗時の実データロールバック（`posts`/`tags`/`post_tags` 0 件残存）・`ON DELETE CASCADE` の整合性を実証。
- 開発回線で TCP:5432 が通らない環境でも、WSS（TCP:443）経由のマイグレーション（完全ホスト名一致・空 DB・`search_path` ガード付き）で既存 `drizzle-kit` 履歴互換のまま適用・冪等性確認できることを実証。
- **Hyperdrive + `pg.Client`（キャッシュ無効）を DB 接続の採用方針として確定**（Neon WS Pool は代替候補）。

#### 未達事項・残存リスク
- **Workers Free の CPU 10 ms 目標は未達**: 読取系とタグなし更新は大幅に改善した一方、タグ付き書込（`POST`・`PATCH`）は `pg.Client`＋`nodejs_compat`＋複数 SQL トランザクションの基礎負荷と `17〜69 ms` のスパイク（V8 の JIT/GC やアイソレート切替等が要因と推測されるが、プロファイラによる確定原因の特定までは未実施の**仮説**）により `>10 ms` 超過が発生。
- **`exceededCpu` 0 件の解釈**: 今回の検証範囲（少量・単発/短時間ベンチマーク）で `exceededCpu` が 0 件だったのは Cloudflare の built-in flexibility による救済であり、**本番環境での安定性を保証するものではない**。
- **一覧出力の軽量契約検証の安全性確認**: Opt 3 で検証した軽量契約検証は、正式実装（#46）時に型安全性・契約整合性の観点からレビューしたうえで採否・範囲を確定する必要がある。
- **Neon CU-hours の長期・方式別推移**: 累積 `0.21 CU-hours` で余裕は大きいが、Neon Console の仕様上、累積値・遅延反映のため本番稼働後の継続監視が必要。

---

### 1.2 PoC-2：Discord HTTP Interaction・Service Binding・実機登録

対象：[poc/cloudflare-bot](./cloudflare-bot/package.json)（`logeek-bot-poc`、`284.85 KiB / gzip 51.17 KiB`、Startup `7〜9 ms`、`discord.js`・`nodejs_compat` 不使用）および [internal-poc-routes.ts](./cloudflare-backend/src/internal-poc-routes.ts)

#### 実測結果サマリー（実 Discord E2E・`wrangler tail` 全件 `outcome: ok`・例外 `0` 件）
| 検証項目 | Discord 実機動作 | HTTP | Bot CPU | 応答 / 総経過時間 |
| :--- | :--- | :---: | :---: | :---: |
| **Endpoint URL 保存（`PING → PONG`）** | Developer Portal 検証通過（不正署名 `401` は自動テスト＋curl 確認） | `200` | `3 ms` | `4 ms` |
| **権限拒否（非許可チャンネル）** | エフェメラル拒否表示（Backend 未呼出） | `200` | `9 ms` | `11 ms` |
| **コールド登録（Neon 70 分超休止後）** | 初期選択「開発中」無操作のまま送信 → 3 秒以内に公開投稿（重複なし） | `200` | モーダル `8 ms` / 送信 **`10 ms`** | モーダル `9 ms` / 送信 **`2,447 ms`** |
| **入力バリデーションエラー** | `javascript:alert(1)` 送信 → エフェメラルでエラー表示（Backend 未呼出） | `200` | モーダル `2 ms` / 拒否 `3 ms` | モーダル `3 ms` / 拒否 `4 ms` |
| **ウォーム登録（公開済み・`@everyone`・`、`区切りタグ）** | 「公開済み」＋タグ 2 件公開表示、`@everyone` メンション発火なし | `200` | モーダル `2 ms` / 送信 **`9 ms`** | モーダル `3 ms` / 送信 **`1,855 ms`** |
| **Backend 内部 API（`POST /poc/internal/api/posts`）** | 認証なし `401`・不正 `403`、正常 3 回 `201`・障害注入 4 パターン検証 | `201` | Backend CPU **`11〜30 ms`** | `409〜472 ms` |

#### 達成事項
- `discord.js`・常駐プロセス・Worker 側 `DISCORD_TOKEN` を一切使わず、PR #42 の返信仕様（`Label(18)`＋`StringSelect(3, required: false, default: true)`、エフェメラル `defer` → `PATCH @original` → 公開 FollowUp＋`allowed_mentions.parse: []`、DB 失敗と公開通知失敗の分離、登録不明と詳細取得失敗の区別）を実 Discord で完全再現。
- Service Binding 経由でも `X-Internal-Secret`（SHA-256 定数時間比較）を維持し、既存 [permission-guard.ts](../apps/bot/src/guards/permission-guard.ts) と [backend-client.ts](../apps/bot/src/services/backend-client.ts) を無改変で再利用。
- Vitest 自動テスト **12/12 合格**（Ed25519 署名・`±300s` リプレイ・権限・異常系・ログ機密非露出）。
- 実機検証を通じて `workerd` 固有の互換性問題 2 件（`redirect: "error"` 未サポート、`globalThis.fetch` レシーバ束縛 `Illegal invocation`）を早期発見・回避策確立。

#### 未達事項・残存リスク
- **二重登録防止（2 系統を区別して正式実装で対応）**:
  - **① 同一 Interaction の再処理**（Discord 側リトライ等で同一 `interaction.id` が重複到達するケース）：PoC-2 の `PocInMemoryInteractionDeduplicator` は同一アイソレート内限定のため本番を保証できない。正式実装では `Idempotency-Key`（`interaction.id`）＋ PostgreSQL UNIQUE 制約による原子的な重複排除が必要。
  - **② 利用者による再送**（タイムアウト・登録結果不明エラー後にユーザーが再度 `/register` を送信し、別の `interaction.id` が発行されるケース）：`interaction.id` ベースの冪等性キーだけでは防げないため、登録結果不明時に安易な再登録を促さない UX（PR #42）に加え、必要に応じ同一投稿者＋同一 URL の短時間重複チェック等を正式実装で検討する。
- **CPU 境界**: Bot Worker 単体は `ctx.waitUntil` 込みで `9〜10 ms`（Free 10 ms 境界に近接）、呼び出し先 Backend 内部 `POST` は `11〜30 ms` で Free 上限を超過。
- **実 Discord 未測ケース**: ロール一時剥奪・DM 拒否・Discord 公開通知失敗フォールバックは Vitest 自動テストで確認済みだが、実 Discord での再現は未実施（#48 の結合テストで確認）。

---

### 1.3 PoC-3：Durable Objects WebSocket Hibernation・再接続・同期

対象：[post-broadcast-hub.ts](./cloudflare-backend/src/post-broadcast-hub.ts), [realtime-poc-routes.ts](./cloudflare-backend/src/realtime-poc-routes.ts)（既存 `logeek-backend-poc` へ統合・`1,254.93 KiB / gzip 225.68 KiB`、Startup `44 ms`）

#### 実測結果サマリー（全 6 完了条件クリア）
| 検証項目 | 実測結果 |
| :--- | :--- |
| **Workers Free でのデプロイ** | `migrations.new_sqlite_classes: ["PostBroadcastHub"]` により無料プランのままデプロイ・稼働成功（SQLite 行消費 0）。 |
| **2 ブラウザ同時受信・DB コミット後配信** | 1 件目・3 件目とも DB コミット後のみ配信し、両ブラウザが即時受信（公開 9 フィールドのみ・`authorDiscordId` 非混入・ロールバック `409` 時非配信・DO 例外時 `201` 維持）。 |
| **読み取り専用・トークン保護** | クライアント送信メッセージは非ブロードキャスト（`ping → pong` のみエッジ自動応答）。`Sec-WebSocket-Protocol` 定数時間認証で URL・HTML・ログ・DO ヘッダへトークン非露出。 |
| **切断→再接続→最新状態取得・重複防止** | ブラウザ A 切断中に 2 件目登録 → 再接続時の自動一覧同期＋`post.id` キー `Map` 管理により、両ブラウザとも重複なし 2 件へ一致。 |
| **10 分超無通信時の接続維持・Hibernation 実証** | **11 分超（`21:59:46` → `22:11:11 JST`）完全無通信**後も両ブラウザ切断ゼロで 3 件目を受信（重複なし 3 件）。DO Instance ID が **`ff8fcff0` → `4591d868` → `d2646d64`** へ切り替わり、無通信中の Hibernation 退避・エッジ接続維持・再起動後の `ctx.getWebSockets()` のみからの配信を実証。 |

#### 達成事項・未達事項
- **達成**: 完了条件 6 項目をすべて満たし、新規 Worker・新規パッケージ・新規 Secrets なしで無料プラン上のリアルタイム配信基盤を実証。
- **未達・正式実装へ回した事項**: `post.updated` / `post.deleted` イベント対応、本番公開読取向けの Origin 検証・接続保護設計（PoC の `POC_API_TOKEN` 認証の置換）、クライアント側の自動指数バックオフ再接続、本格的な UI・負荷試験は計画通り正式実装（#16・#17・#50）へ委譲。

---

## 2. 技術構成の最終提案と採用構成図

### 2.1 第一候補構成（無料運用優先）

| レイヤー | 採用技術（第一候補） | プラン・選定根拠 |
| :--- | :--- | :--- |
| **Backend API** | Cloudflare Workers ＋ Hono | **Workers Free 優先**（`nodejs_compat`、Step 4.5 の軽量改善を検討・適用）※CPU 10 ms 目標未達リスクは監視前提で受容 |
| **DB 接続** | Cloudflare Hyperdrive（`--caching-disabled`）＋ リクエスト単位 `pg.Client` | Free 枠（10 万 queries/日）。読取 `-73%`・書込 `-34〜42%` 高速化、既存 Drizzle サービス無改変再利用、Neon 自動休止両立を確認（代替：Neon WS Pool） |
| **Database** | Neon PostgreSQL 16（Singapore）＋ Drizzle ORM `0.39.3` | Free 枠（100 CU-hours/月・5 分自動休止・クレカ不要）。WSS マイグレーション互換確認済み |
| **Discord Bot** | Cloudflare Workers（別 Worker）＋ HTTP Interaction（Web Crypto Ed25519） | Workers Free。`discord.js`・常駐プロセス・Worker 側 `DISCORD_TOKEN` 不要。Service Binding で Backend へ内部認証付き通信 |
| **Realtime** | Durable Objects（SQLite バックエンド `new_sqlite_classes`）＋ WebSocket Hibernation | Workers Free（10 万 req/日・13,000 GB-s/日）。アイドル時 Duration 消費ゼロ、11 分超無通信維持を実証 |
| **Frontend** | **Issue #50 にて検証中**（静的出力 `output: "export"`＋Workers Static Assets 等を比較） | フロントエンド担当者の検証結果を待って全体配備構成を確定 |

> **CPU 制限に関する透明性の記録（隠さず明記）**
> 本提案は無料運用を優先して **Cloudflare Workers Free** を第一候補としますが、**PoC-1（Step 4.5）および PoC-2 の実測において、タグ付き書込（`POST` / `PATCH`）の CPU 時間 p95 < 10 ms 目標は未達**です（Opt 3 全体 p95 `28 ms`・超過率 `22.4%`、タグ付き `POST`/`PATCH` 超過率 `53〜60%`、内部 `POST` `11〜30 ms`、Bot `waitUntil` 込み `9〜10 ms`）。`exceededCpu` 0 件は今回の検証範囲における結果（Cloudflare の built-in flexibility による救済）であり、**本番の安定性を保証するものではありません**。スパイク原因（V8 の JIT/GC やアイソレート切替等）も現時点では推測・仮説段階であり、本番での継続監視と無料枠限界時の 3 段階対応方針を必須条件とします。

### 2.2 無料枠限界時の対応方針（自動課金・自動変更禁止）

1. **Workers Free の継続を優先する**。
2. **CPU 制限による実害が発生した場合は、チームで Workers Paid への変更を検討する**（Workers Paid は **月額最低 $5** であり、付属枠超過時は従量課金による追加料金が発生する可能性がある）。
3. **有料運用が許容されない場合、Node.js フォールバックを検討する**（既存コードは保全済みだが、代替配備先は未確保のため配備先の確保が必要）。
- **自動的な有料プランへの変更は禁止**する。

### 2.3 採用構成図

```mermaid
flowchart LR
  subgraph Discord["Discord"]
    Member["サークルメンバー"] -->|"/register /edit"| DiscordAPI["Discord Interactions API"]
  end

  subgraph CF["Cloudflare Workers Free (無料運用優先 / CPU監視必須)"]
    Bot["Bot Worker (Ed25519検証 / HTTP Interaction / BOT_TOKEN不要)"]
    Backend["Backend Worker (Hono REST API + X-Internal-Secret認証)"]
    HD["Hyperdrive (キャッシュ無効 / pg.Client)"]
    DO["Durable Object: PostBroadcastHub (SQLite / WebSocket Hibernation)"]

    Bot -->|"Service Binding (HTTP + X-Internal-Secret + Idempotency-Key)"| Backend
    Backend -->|"Drizzle ORM (schema省略)"| HD
    Backend -->|"DB Commit後 RPC (waitUntil + try/catch)"| DO
  end

  subgraph Neon["Neon PostgreSQL Free (Singapore)"]
    DB[("PostgreSQL 16 (5分自動休止 / 100 CU-hours)")]
  end

  subgraph FE["Frontend (Issue #50 で配備方式確定)"]
    Browser["ブラウザ (post.id Map重複防止 + 再接続同期)"]
  end

  DiscordAPI -->|"POST /interactions"| Bot
  Bot -.->|"ctx.waitUntil Webhook REST (PATCH @original + Public FollowUp)"| DiscordAPI
  HD -->|"PostgreSQL TCP:5432"| DB
  Browser -->|"HTTPS GET /api/posts"| Backend
  Browser <-->|"Read-Only WebSocket (ctx.getWebSockets)"| DO
```

---

## 3. Go / No-Go 判定（4 軸分離・フロントエンド分離）

| 判定軸 | 判定 | 詳細・根拠 | 必須条件と対応 Issue |
| :--- | :---: | :--- | :--- |
| **1. 技術的な実現可能性** | **Go（確認済み）** | DB 接続・トランザクション/`FOR UPDATE`/ロールバック・WSS マイグレーション・Discord HTTP Interaction（PR #42 完全互換）・Service Binding・Durable Objects WebSocket Hibernation（11 分超無通信維持・退避復帰）のすべてを実クラウド上で確認済み。 | — |
| **2. 正式実装への移行可否**<br>（バックエンド・DB・Bot・リアルタイム） | **条件付き Go** | 既存コードの高い再利用率（`shared`/`schema`/`services`/`permission-guard`/`backend-client`）と PoC-1〜3 の成功を踏まえ、バックエンド側の Cloudflare＋Neon 正式実装へ移行してよい。 | ・`workerd` 互換修正（`redirect: "error"`・`fetch` 束縛）（**#48**）<br>・2 系統の二重登録防止（①同一 Interaction 再処理の `Idempotency-Key`＋DB 一意制約、②利用者再送への UX・重複抑制検討）（**#46, #47, #48**）<br>・一覧軽量契約検証の安全性レビュー（**#46**）<br>・PoC 専用コード排除・本番リソース分離（**#46, #47, #48, #16**）<br>・監視体制と無料枠限界時の 3 段階方針の文書化（**#49**） |
| **3. 無料プラン（Workers Free）での安定運用可否** | **条件付き保留**<br>（目標未達・監視付きで無料優先） | 読取系・DO WebSocket・Neon 自動休止は無料枠に適合するが、**書込系 CPU p95 < 10 ms は未達**。`exceededCpu` 0 件は今回の検証範囲の結果であり、**本番の安定性を保証しない**。 | ・Observability で `exceededCpu`（Error 1102）と Neon CU-hours を定期監視（**#49**）<br>・無料枠限界時は「①Free 継続優先 → ②チームで Workers Paid（月額最低 $5・追加料金の可能性あり）検討 → ③有料不可時は Node.js フォールバック検討」とし、自動変更禁止（**#49**） |
| **4. 本番公開の可否**<br>（システム全体） | **保留**<br>（#50・正式実装待ち） | バックエンド側の移行判断（本 #45）とシステム全体の本番配備判断を分離する。フロントエンド配備（Next.js 動的ルート整理・CORS・本番 URL 結合）は **#50** の結果待ち。 | ・**#50**（フロントエンド配備検証・移行）の完了<br>・**#46, #47, #48, #16, #49** の完了および E2E 結合疎通確認 |

---

## 4. フォールバックの整理

### 4.1 既存 Node.js 構成の保全状況（確認済み事実）
- 以下の既存アプリケーション・構成は **完全無改変** で保全済み：
  - `apps/backend/`（Node.js + Hono + `pg` Pool）
  - `apps/bot/`（Node.js + `discord.js` Gateway、PR #42 反映済み）
  - `packages/shared/`、`apps/backend/drizzle/`、ルート `pnpm-lock.yaml`
- **並行維持ルール**: #46・#48 の正式実装でも、本番安定稼働が確認できるまで既存 Node.js エントリポイント（`apps/backend/src/index.ts`, `apps/bot/src/index.ts`）を削除せず、Workers エントリ（`src/worker.ts`）を並行追加する。
- **DB 共通性**: Neon PostgreSQL は Cloudflare 構成・代替 Node.js 構成の双方からそのまま接続できるため、#47 の DB 構築はフォールバック時にも無駄にならない。

### 4.2 代替配備先の確保状況と未確認事項
| 代替候補 | 確認済み情報（既存調査） | 確保状況・未確認事項 |
| :--- | :--- | :--- |
| **Oracle Cloud Always Free（案 A）** | Ampere A1 月 3,000 OCPU-hours / 18,000 GB-hours 無料・AMD E2.1.Micro × 2。ただし 7 日間連続で CPU/Network/(A1)Memory 95%ile < 20% の場合、回収対象となり得る規定あり（PAYG 化は個人クレカ依存）。 | **【未確保・未確認】** 既存 Node.js コードは保全済みだが、代替配備先（アカウント作成・審査通過・VM 在庫確保・実疎通）は未確保（今回クラウドリソース追加作成なし）。 |
| **Railway / Render 等（Node.js ホスティング）** | 既存 Node.js コードを最小変更で配備可能。 | **【未確保・未確認】** 継続無料枠の有無・スリープ仕様・課金条件の実確認および実配備は未実施。 |
| **Cloudflare 内 DB 接続代替（Neon WS Pool）** | PoC-1 Step 2〜4 で全 CRUD・`FOR UPDATE`・ロールバック・自動休止復帰まで実測済み。 | **【確保・検証済み】** Hyperdrive に問題が出た場合、`Database` 型を `PgDatabase<PgQueryResultHKT, typeof schema>` へ 1 行一般化するだけで切替可能。 |
| **Workers Paid プラン（月額最低 $5）** | 基本料金 $5/月 に加え、付属枠超過時は従量課金による追加料金が発生し得る。CPU 上限が `10 ms` → `30 秒` へ緩和され、CPU 超過リスクを根本解消（クレカ登録要）。 | **【仕様確認済み・未契約】** 自動変更禁止。CPU 実害発生時にチームで変更可否を検討する（#49）。 |

---

## 5. 残存リスク一覧

| ID | 重大度 | リスク内容 | 影響 | 緩和策・対応方針 | 対応 Issue |
| :---: | :---: | :--- | :--- | :--- | :---: |
| **R1** | **High** | Workers Free の CPU 10 ms 上限超過（タグ付き `POST`/`PATCH` が `11〜69 ms`、Bot `waitUntil` が `9〜10 ms`、スパイク原因の V8 JIT/GC 等は仮説段階、`exceededCpu = 0` は検証範囲の結果のみで本番保証なし） | 負荷増やスパイク時に `Error 1102 / exceededCpu` で登録・更新が失敗する恐れ | Step 4.5 改善の安全性レビュー・反映＋Observability 監視。実害時は 3 段階方針（Free 継続優先 → チームで Workers Paid［月額最低 $5＋従量課金の可能性あり］検討 → 有料不可時は Node.js フォールバック検討、自動変更禁止） | **#46, #49** |
| **R2** | **High** | 二重登録リスク（①同一 Interaction の再処理に対しインメモリ重複検知は Workers で無効、②利用者による別 `interaction.id` の再送は `Idempotency-Key` のみでは防げない） | 同一作品が複数件 DB へ登録される | ①は `Idempotency-Key`（`interaction.id`）＋ PostgreSQL UNIQUE 制約で原子的排除。②は PR #42 の登録不明案内を維持し、必要に応じ同一投稿者＋同一 URL の短時間重複チェック等を検討 | **#46, #47, #48** |
| **R3** | **High** | フロントエンド配備方式（Next.js 15 動的 `[id]` ルート整理・CORS・本番疎通）の未検証 | システム全体として本番公開できない | #50 でフロントエンド担当者が配備検証・移行を実施し、完了後に本番公開を最終判断 | **#50** |
| **R4** | **Medium** | `workerd` 互換性差異（`redirect: "error"` 未サポート、`globalThis.fetch` `Illegal invocation`） | 既存 [backend-client.ts](../apps/bot/src/services/backend-client.ts) をそのまま Workers へ移すと通信失敗・タイムアウト | `redirect: "manual"`＋`3xx` 明示拒否へ改修、`globalThis.fetch` をラッパー関数経由で呼出 | **#48** |
| **R5** | **Medium** | 一部ネットワーク環境での TCP:5432 疎通失敗 | ローカルの `drizzle-kit migrate`・ローカル Hyperdrive 直接接続がタイムアウト | WSS（TCP:443）経由マイグレーションスクリプトを正式化し、開発・運用手順へ明記 | **#47, #49** |
| **R6** | **Medium** | Neon Free の 100 CU-hours/月 上限（累積値・遅延反映） | 想定外の常時アクセスやポーリングで月初〜月中に DB 停止 | 自動休止を阻害する定期ポーリング禁止＋Neon Console で週次・月次監視 | **#47, #49** |
| **R7** | **Medium** | Node.js フォールバックの代替配備先（Oracle Cloud VM 等）が未確保 | 緊急フォールバック時に VM 在庫不足・審査待ちで即時切替できない恐れ | 既存 Node.js コードを温存しつつ、緊急時の切替手順・判断基準を #49 で明文化 | **#49** |
| **R8** | **Medium** | Bot 異常系の一部（ロール剥奪・DM 拒否・公開通知失敗フォールバック）が実 Discord 未測 | 実機固有の Discord API ペイロード差異を見落とす恐れ | #48 の本実装・結合テスト時に実 Discord で追加確認 | **#48** |
| **R9** | **Medium** | 一覧出力の軽量契約検証（Opt 3）の型安全性・将来変更時の回帰リスク | スキーマ変更時に出力契約の検証漏れが生じる恐れ | 正式実装（#46）時にフル Zod との安全性トレードオフをレビューし採否・テスト範囲を確定 | **#46** |
| **R10** | **Low〜Med** | OGP 自動解析（#18・P3）の SSRF / DNS Rebinding / CPU 10 ms 超過リスク | セキュリティ脆弱性または CPU 上限超過 | 優先度 P3 のままとし、許可ドメイン方式またはハッカソン後への延期を選択肢とする | **#18** |
| **R11** | **Low** | Windows 日本語パス環境での `wrangler dev` `SQLITE_CANTOPEN` | ローカル開発起動時にエラー | `--persist-to "$env:TEMP\..."` 起動手順を #49 の開発ドキュメントへ記載 | **#49** |

---

## 6. 正式実装への引き継ぎ（Issue 別）

### 6.1 PoC コードの再利用範囲と持ち込み禁止事項
- **そのまま再利用可能（既存コード・検証済み）**:
  - `packages/shared/src/*`（100% 再利用）
  - `apps/backend/drizzle/*`, `apps/backend/src/db/schema.ts`, `errors/app-error.ts`, `utils/parse-json-body.ts`, `utils/validate-input.ts`, `middleware/error-handler.ts`, `services/post-write-service.ts`, `services/post-read-service.ts`
  - `apps/bot/src/guards/permission-guard.ts`（100% 再利用）
  - `apps/bot/src/services/backend-client.ts`（`redirect: "error"` 箇所のみ要修正、他は再利用可）
- **PoC から設計・実装パターンを正式コードへ移植するもの**:
  - `poc/cloudflare-backend/scripts/migrate-ws.mjs`（WSS マイグレーション＋安全ガード）
  - `poc/cloudflare-backend/src/db-hyperdrive.ts` / `poc-opt-hyperdrive.ts`（リクエスト単位 `pg.Client`・`finally` 解放・`{ schema }` 省略・タグ統合 ※一覧軽量契約検証は #46 で安全性レビュー後に採否確定）
  - `poc/cloudflare-backend/src/post-broadcast-hub.ts`（DO WebSocket Hibernation・`ctx.getWebSockets()` のみ使用・読み取り専用・`waitUntil` 失敗分離）
  - `poc/cloudflare-bot/src/{verify-signature,discord-types,register-modal,discord-rest,interaction-handler}.ts`（Ed25519 署名検証・PR #42 準拠モーダル/通知・Service Binding 連携）
- **本番実装への持ち込み禁止（PoC 専用）**:
  - `poc/cloudflare-backend/src/internal-poc-routes.ts` の `X-Poc-Fault` 障害注入フック
  - `poc/cloudflare-bot/src/interaction-handler.ts` の `PocInMemoryInteractionDeduplicator`（インメモリ重複検知）
  - `poc/cloudflare-backend/src/poc-crud-extensions.ts` のロールバック検証/実 DB 検査プローブ
  - `poc/cloudflare-backend/src/realtime-poc-routes.ts` のデモ HTML および PoC 用 `POC_API_TOKEN` 認証

### 6.2 Issue 別引き継ぎ詳細

| Issue | 担当内容 | 正式実装で必要な変更 | セキュリティ・運用上の残課題 |
| :---: | :--- | :--- | :--- |
| **#46** | **Hono の Workers 移行** | ・`apps/backend/src/worker.ts`・`wrangler.jsonc`（`nodejs_compat`, `HYPERDRIVE`, `observability`, `alias`）を追加（既存 `src/index.ts` は温存）<br>・`pg >= 8.16.3` へ更新し、Hyperdrive（`--caching-disabled`）＋リクエスト単位 `pg.Client`（`finally` で確実解放）を実装<br>・Step 4.5 の改善（Drizzle `{ schema }` 省略・タグ `INSERT...SELECT` 統合）を適用。**一覧の軽量契約検証は安全性をレビューしたうえで採否・範囲を確定**<br>・`c.env` 優先の環境変数読み込み・`Idempotency-Key` 処理（#47 と連携）を追加 | ・Service Binding 経由でも `X-Internal-Secret` 認証（SHA-256 定数時間比較）を維持<br>・CORS 設定（#50 の本番フロント Origin に限定）<br>・生例外・接続文字列のログ非露出<br>・Workers Free 10 ms CPU 超過の監視 |
| **#47** | **Neon への正式 DB 移行** | ・本番専用 Neon プロジェクト（Singapore）を作成（PoC 用 DB と分離）<br>・WSS（TCP:443）マイグレーションスクリプトを正式化し、ホスト名完全一致ガード＋冪等性確認を整備<br>・同一 Interaction 再処理防止用の `Idempotency-Key` 一意制約（専用テーブルまたはカラム＋TTL 設計）のマイグレーションを作成・適用。利用者再送（別 `interaction.id`）に対する重複抑制要否も併せて検討 | ・本番接続文字列は Wrangler Secrets / Hyperdrive のみで管理（Git 厳禁）<br>・自動休止を妨げる定期ポーリングを行わない<br>・Neon プロジェクトの共同管理（共有メール等）を #49 と調整 |
| **#48** | **Discord Bot の HTTP 化** | ・別 Worker 構成（`apps/bot/src/worker.ts`・`wrangler.jsonc`・Service Binding `BACKEND`）を実装（既存 `src/index.ts` は温存）<br>・`discord.js` / `nodejs_compat` 非依存の Ed25519 raw bytes 署名検証＋`±300s` リプレイ拒否＋ローカル専用コマンド登録 CLI を実装<br>・`apps/bot/src/services/backend-client.ts` の `redirect: "error"` を `redirect: "manual"`＋`3xx` 明示拒否へ改修、`globalThis.fetch` 束縛を修正<br>・PR #42 返信仕様を維持しつつ、①同一 Interaction 再処理対策として `Idempotency-Key` を Backend へ送出（インメモリ重複検知は持ち込まない）、②利用者再送（別 `interaction.id`）は登録不明時の案内維持に加え必要に応じ重複抑制策を検討 | ・**`DISCORD_TOKEN` は Worker Secrets へ絶対に登録しない**（ローカル登録 CLI 専用）<br>・`interaction.token`・`INTERNAL_API_SECRET`・Webhook URL のログ非露出<br>・実 Discord でのロール剥奪・DM 拒否・公開通知失敗フォールバックの結合確認<br>・`/edit`（#15）実装時も同一 HTTP Interaction 基盤＋権限制御＋非公開エラー原則を踏襲 |
| **#16** | **リアルタイム通信のバックエンド実装** | ・`PostBroadcastHub`（`new_sqlite_classes`・WebSocket Hibernation・`ctx.getWebSockets()` のみ使用・読み取り専用・`setWebSocketAutoResponse("ping", "pong")`）を `apps/backend` へ本実装<br>・`POST` に加え `PATCH`（`post.updated`）・`DELETE`（`post.deleted`）も **DB コミット完了後のみ** `waitUntil`＋`try/catch` でベストエフォート配信<br>・`postResponseSchema.parse()` による公開 9 フィールド正規化を全イベントへ徹底 | ・公開読取 WebSocket における `Origin` 検証・異常クライアント切断・接続保護の設計（PoC の `POC_API_TOKEN` 認証を本番向けへ置換）<br>・`authorDiscordId` や認証情報の完全非露出<br>・配信失敗が CRUD の HTTP 応答・DB 結果へ波及しないことを自動テストで担保 |
| **#49** | **運用・引き継ぎ整備** | ・Cloudflare（Free RBAC）・Neon・Discord Developer Portal Teams のサークル共同管理体制を整備<br>・Secrets 棚卸し・ローテーション手順、GitHub Actions デプロイ用最小権限 API トークン設計<br>・Windows 日本語パス時の `wrangler dev --persist-to` 手順、WSS マイグレーション手順をドキュメント化<br>・PoC 専用リソース（`logeek-backend-poc`・`logeek-bot-poc`・`logeek-poc-hd`・PoC Neon DB・PoC Discord App）の撤去手順を作成・実施 | ・Observability / Neon Console の監視手順（`exceededCpu`・CPU p95・CU-hours・DO Duration）<br>・無料枠限界時の 3 段階対応方針（①Free 継続優先 → ②チームで Workers Paid［月額最低 $5・追加料金の可能性あり］検討 → ③有料不可時は Node.js フォールバック検討［代替配備先未確保］、自動変更禁止）の明文化 |
| **#50** | **フロントエンド配備** | ・Next.js 15 の配備方式（静的出力 `output: "export"`＋Workers Static Assets 等）と動的 `[id]` ルート整理方針を検証・確定<br>・本番 Backend Worker との CORS・HTTPS 疎通およびリアルタイム WebSocket 接続（#17 連携）を確認 | ・クライアント側で `post.id` キー `Map` 管理による再接続時二重表示防止＋指数バックオフ再接続を実装<br>・#50 完了後にシステム全体の本番公開可否を最終判定 |

---

## 7. 正式実装の推奨順序

```mermaid
flowchart LR
  I47["Phase 1: #47 Neon本番DB移行 + WSSマイグレーション + 冪等性スキーマ"]
  I46["Phase 2: #46 Hono Workers移行 + Hyperdrive + 内部認証"]
  I50["並行: #50 フロントエンド配備検証・移行"]
  I48["Phase 3A: #48 Discord Bot HTTP化 + workerd互換修正"]
  I16["Phase 3B: #16 DO WebSocket Hibernation本実装"]
  I49["Phase 4: #49 運用・監視・引き継ぎ整備 + PoCリソース撤去"]
  GO["システム全体 E2E確認・本番公開判定 (#13)"]

  I47 --> I46
  I46 --> I48
  I46 --> I16
  I48 --> I49
  I16 --> I49
  I49 --> GO
  I50 --> GO
```

1. **Phase 1（#47）**: 本番 Neon プロジェクト作成、WSS マイグレーション正式化、二重登録防止用の `Idempotency-Key` スキーマ確定（すべての土台）。
2. **Phase 2（#46）［並行：#50］**: Backend Worker 移行（Hyperdrive キャッシュ無効＋`pg.Client`＋Step 4.5 改善［一覧軽量契約検証は安全性レビュー後確定］＋内部認証＋冪等性対応）。同時にフロントエンド担当者が #50 を進行。
3. **Phase 3（#48・#16 並行）**:
   - **#48**: Bot Worker 化（`workerd` 互換修正・Service Binding・PR #42 仕様・実 Discord 結合確認）。
   - **#16**: `PostBroadcastHub` 本実装（`post.created` / `post.updated` / `post.deleted`・Origin 検証・DB コミット後配信）。
4. **Phase 4（#49）→ 全体合流**: 共同管理・監視・無料枠限界時 3 段階対応方針・PoC リソース撤去を整備し、#50 完了と合流して本番公開判定を実施。

---

## 8. Issue #45 PR 作成用の概要文（コピペ用）

```markdown
## 概要

Closes #45

Issue #45 に基づき、Cloudflare＋Neon 構成の技術検証（PoC-1〜3）を実施し、移行可否および Go / No-Go 判定を整理しました。

- **対象範囲（#45）**: バックエンド（Hono）・DB（Neon PostgreSQL / Hyperdrive）・Discord Bot（HTTP Interaction）・リアルタイム通信（Durable Objects WebSocket Hibernation）
- **フロントエンド検証の移管**: PoC-4（フロントエンド配備検証・移行）は新規 **Issue #50** へ切り出し、フロントエンド担当者へ移管済みです。本 PR ではバックエンド側の移行判断とシステム全体の本番配備判断を分離しています。

## 変更内容

- `poc/cloudflare-backend/`: PoC-1（DB 接続比較・CRUD・排他制御・WSS マイグレーション・限定 CPU 削減検証）および PoC-3（Durable Objects WebSocket Hibernation）検証コードを追加
- `poc/cloudflare-bot/`: PoC-2（Discord HTTP Interaction・Web Crypto Ed25519 署名検証・PR #42 返信仕様・Service Binding）検証コードと 12 ケースの自動テストを追加
- `poc/README.md`: 起動・検証手順、PoC-1〜3 の実測ログ、Go / No-Go 最終判定サマリー、採用構成図、フォールバック状況、後続 Issue 引き継ぎ事項を記録
- `poc/poc-go-nogo-report.md`: Issue #45 の最終 Go / No-Go 判定レポート・残存リスク一覧・後続 Issue（#46 / #47 / #48 / #49 / #16 / #50）引き継ぎ・推奨実装順序を追加
- **既存アプリへの影響**: `apps/`・`packages/`・ルート `pnpm-lock.yaml` への変更はありません（既存 Node.js 構成をフォールバックとして完全保全）。

## PoC 実測サマリー

| PoC | 検証内容 | 結果 | 主な実測値・知見 |
| :--- | :--- | :---: | :--- |
| **PoC-1** | DB 接続比較（Hyperdrive vs Neon WS）・CRUD/排他/ロールバック・WSS マイグレーション・CPU 最適化 | 機能合格 / CPU 目標未達 | Hyperdrive + `pg.Client`（キャッシュ無効）を採用方針に確定（読取 `-73%`・書込 `-34〜42%`、Neon `Endpoint Inactive` 遷移・累積 `0.21/100 CU-hours` 確認）。既存サービス無改変再利用を確認。一方、タグ付き書込の CPU p95 < 10 ms 目標は未達（Opt 3 全体 p95 `28 ms`・超過率 `22.4%`、スパイクの V8 JIT/GC 等要因は仮説段階）。今回の検証範囲で `exceededCpu = 0` だが本番安定性は保証しない。一覧軽量契約検証は #46 で安全性をレビューして採否確定。 |
| **PoC-2** | Discord HTTP Interaction・Service Binding・PR #42 返信仕様・実機登録 | 合格 | `discord.js`・Worker 側 `DISCORD_TOKEN` 不要で実 Discord コールド登録（`2,447 ms`）・ウォーム登録（`1,855 ms`）・`@everyone` メンション抑止・権限/入力エラーのエフェメラル応答を確認（Bot CPU `2〜10 ms`, `outcome: ok`）。`workerd` の `redirect: "error"` 非対応・`globalThis.fetch` 束縛の互換性課題を発見。 |
| **PoC-3** | Durable Objects WebSocket Hibernation・再接続同期・10 分無通信 | 合格（全 6 条件達成） | Workers Free（`new_sqlite_classes`）で稼働。2 ブラウザ同時受信・DB コミット後配信・非公開情報除外・再接続時重複防止を確認。11 分超の完全無通信後も両ブラウザ切断ゼロで配信成功し、DO Instance ID 変化（`ff8fcff0` → `4591d868` → `d2646d64`）により Hibernation 退避・復帰を実証。 |

## Go / No-Go 判定（4 軸分離）

1. **技術的な実現可能性**: **Go（確認済み）**
2. **正式実装への移行可否（バックエンド・DB・Bot・リアルタイム）**: **条件付き Go**
   - 条件：`workerd` 互換修正（#48）、2 系統の二重登録防止（①同一 Interaction 再処理の `Idempotency-Key`＋DB 一意制約、②利用者再送への UX・重複抑制検討）（#46/#47/#48）、一覧軽量契約検証の安全性レビュー（#46）、PoC 専用コード排除と本番リソース分離（#46/#47/#48/#16）、監視と無料枠限界時対応方針の整備（#49）
3. **無料プラン（Workers Free）での安定運用可否**: **条件付き保留（CPU 目標未達・監視付きで無料優先運用）**
   - `exceededCpu` 0 件は今回の検証範囲の結果であり本番の安定性は保証しない。無料枠限界時は **① Workers Free 継続優先 → ② CPU 制限による実害発生時にチームで Workers Paid（月額最低 $5・従量課金による追加料金の可能性あり）を検討 → ③ 有料運用不可時に Node.js フォールバック（コード保全済み・代替配備先未確保）を検討** とし、**自動的な有料プラン変更は禁止**する（#49）。
4. **システム全体の本番公開可否**: **保留（#50 フロントエンド配備検証・正式実装の完了待ち）**

## 採用構成（第一候補）

- Cloudflare Workers Free + Hono + Hyperdrive（キャッシュ無効）+ `pg.Client` + Neon PostgreSQL + Discord HTTP Interaction + Service Binding + Durable Objects WebSocket Hibernation（`new_sqlite_classes`）
- 代替手段：既存 Node.js 構成（コード保全済み・代替配備先未確保）、および Cloudflare 内 DB 代替候補として Neon WebSocket Pool を維持。

## 正式実装の推奨順序・引き継ぎ先

1. **#47**: Neon 本番 DB 構築・WSS マイグレーション正式化・`Idempotency-Key` 一意制約設計
2. **#46**: Hono の Workers 移行（Hyperdrive + `pg.Client` + 内部認証維持 + 一覧軽量契約検証の安全性レビュー） ※並行して **#50**（フロントエンド配備検証・移行）
3. **#48**（Discord Bot HTTP 化・`workerd` 互換修正）・**#16**（DO WebSocket Hibernation 本実装）
4. **#49**: 共同管理・Secrets・Observability 監視・無料枠限界時 3 段階対応方針・PoC リソース撤去 → 全体結合・本番公開判定

## 確認事項

- [x] `apps/`・`packages/`・ルート `pnpm-lock.yaml` に変更がないこと
- [x] PoC 用テストデータ（Neon DB）をすべて個別削除し残存 0 件であること
- [x] 自動生成ファイル（`worker-configuration.d.ts`）を `.gitignore` 対象として除外し、新規チェックアウト時の `wrangler types` → 型チェック・テスト手順を `poc/README.md` に整備済みであること
- [x] 機密情報および PoC 固有識別子（個人サブドメイン・Neon ホスト名・Hyperdrive ID・`.dev.vars`・各種トークン・接続文字列）がリポジトリにハードコードされていないこと
- [x] 有料プランへの変更を行っていないこと
```
