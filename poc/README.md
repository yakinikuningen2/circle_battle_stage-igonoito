# Cloudflare＋Neon 技術検証（PoC）

Issue #45 に基づき、既存の Node.js 構成（`apps/`・`packages/`・ルート `pnpm-lock.yaml`）を変更せず、独立した `poc/` ディレクトリで段階的に技術検証を実施した記録である。

- **Issue #45 の対象範囲**: バックエンド（Hono）・DB（Neon PostgreSQL / Hyperdrive）・Discord Bot（HTTP Interaction）・リアルタイム通信（Durable Objects WebSocket Hibernation）
- **対象外（別 Issue へ切り出し）**: フロントエンド配備検証・移行（PoC-4）は **Issue #50** へ切り出し済み（フロントエンド担当者へ割当）。
- **最終判定レポート**: [poc-go-nogo-report.md](./poc-go-nogo-report.md)（詳細評価・残存リスク・後続 Issue 引き継ぎ・PR 概要文）

---

## Go / No-Go 最終判定サマリー（2026-12-09 確定）

### 1. 4 軸での判定結果

| 判定軸 | 判定 | 根拠・条件（対応 Issue） |
| :--- | :---: | :--- |
| **① 技術的な実現可能性** | **Go（確認済み）** | PoC-1（DB・CRUD・`FOR UPDATE`・ロールバック・WSS マイグレーション）、PoC-2（Discord HTTP Interaction・PR #42 返信仕様・Service Binding）、PoC-3（Durable Objects WebSocket Hibernation・11 分超無通信維持）をすべて実クラウド上で実証。 |
| **② 正式実装への移行可否**<br>（バックエンド・DB・Bot・リアルタイム） | **条件付き Go** | 以下の条件を後続 Issue で満たす前提で Cloudflare＋Neon 構成の正式実装へ進む：<br>1. `workerd` 互換性修正（`redirect: "error"` 置換・`globalThis.fetch` 束縛回避）（**#48**）<br>2. 二重登録防止の実装・整理：①同一 Interaction 再処理への `Idempotency-Key`＋DB UNIQUE 制約による原子的重複排除、②利用者による再送（別 `interaction.id`）への UX 案内・必要に応じた重複抑制検討（**#46 / #47 / #48**）<br>3. 一覧の軽量契約検証について正式実装時に安全性をレビューして採否・範囲を確定（**#46**）<br>4. PoC 専用コード（障害注入・インメモリ重複検知・デモ HTML・プローブ）の排除と本番リソース分離（**#46 / #47 / #48 / #16**）<br>5. CPU 超過（`exceededCpu`）・Neon CU-hours 監視と無料枠限界時の対応方針の整備（**#49**） |
| **③ 無料プラン（Workers Free）での安定運用可否** | **条件付き保留**<br>（CPU 目標未達・監視付きで無料優先） | 読取系（10/50 件一覧・詳細）・タグなし `PATCH`・Bot 初回応答・DO WebSocket Hibernation・Neon 自動休止（`Endpoint Inactive`、累積 `0.21 / 100 CU-hours`）は無料枠に適合。<br>ただし **タグ付き書込（`POST`/`PATCH`、`POST /poc/internal/api/posts`）の CPU 時間 p95 < 10 ms 目標は未達**（Opt 3 全体 p95 `28 ms`・超過率 `22.4%`、内部 `POST` `11〜30 ms`、Bot `waitUntil` 込み `9〜10 ms`）。`exceededCpu` 0 件は今回の検証範囲での結果（Cloudflare の built-in flexibility による救済）であり、**本番の安定性を保証しない**。無料枠限界時は下記の 3 段階方針に従う（**#49**）。 |
| **④ システム全体の本番公開可否** | **保留**<br>（#50 等の完了待ち） | バックエンド側の移行判断（本 #45）とシステム全体の本番配備判断を分離する。フロントエンド配備（**#50**）および正式実装（**#46〜#49 / #16**）の完了後に本番公開を判断する。 |

### 2. 第一候補の採用構成（無料運用優先）

```mermaid
flowchart LR
  subgraph Discord["Discord"]
    User["サークルメンバー"] -->|"/register /edit"| DiscordAPI["Discord HTTP Interactions"]
  end

  subgraph CF["Cloudflare Workers Free (無料運用優先)"]
    BotWorker["Bot Worker (Ed25519検証 / HTTP Interaction / BOT_TOKEN不要)"]
    ApiWorker["Backend Worker (Hono REST API + 内部認証)"]
    HD["Hyperdrive (キャッシュ無効 + pg.Client)"]
    DO["Durable Object: PostBroadcastHub (SQLite / WebSocket Hibernation)"]

    BotWorker -->|"Service Binding (HTTP + X-Internal-Secret)"| ApiWorker
    ApiWorker -->|"Drizzle ORM (schema省略)"| HD
    ApiWorker -->|"DB Commit後 RPC (waitUntil + try/catch)"| DO
  end

  subgraph Neon["Neon PostgreSQL Free"]
    PG[("PostgreSQL 16 (5分自動休止 / 100 CU-hours)")]
  end

  subgraph Frontend["Frontend (Issue #50 検証中)"]
    Browser["ブラウザ"]
  end

  DiscordAPI -->|"POST /interactions"| BotWorker
  BotWorker -.->|"ctx.waitUntil Webhook REST API"| DiscordAPI
  HD -->|"PostgreSQL TCP:5432"| PG
  Browser -->|"HTTPS GET /api/posts"| ApiWorker
  Browser <-->|"Read-Only WebSocket (ctx.getWebSockets)"| DO
```

- **選定方針**: Cloudflare Workers Free ＋ Hono ＋ **Hyperdrive（キャッシュ無効）＋ `pg.Client`** ＋ Neon PostgreSQL ＋ Discord HTTP Interaction ＋ Service Binding ＋ Durable Objects WebSocket Hibernation（`new_sqlite_classes`）を第一候補とする。
- **DB 接続代替候補**: 万一 Hyperdrive で問題が出た場合は、PoC-1 で全 CRUD・`FOR UPDATE`・ロールバック・自動休止復帰を検証済みの **Neon WebSocket Pool（`@neondatabase/serverless`）** へ切替可能。

### 3. 無料枠限界時の対応方針（自動課金・自動変更禁止）

1. **Workers Free の継続を優先する**。
2. **CPU 制限による実害が発生した場合は、チームで Workers Paid への変更を検討する**（Workers Paid は **月額最低 \$5** であり、付属枠超過時は従量課金による追加料金が発生する可能性がある）。
3. **有料運用が許容されない場合、Node.js フォールバックを検討する**（既存コードは保全済みだが代替配備先は未確保のため、移行先の確保が必要）。
- **自動的な有料プランへの変更は禁止**する。

### 4. フォールバック構成の保全状況

- **保全済み（確認済み事実）**: 既存の Node.js 構成（`apps/backend/`、`apps/bot/`、`packages/shared/`、`apps/backend/drizzle/`、ルート `pnpm-lock.yaml`）は無改変のまま維持されており、正式実装（#46〜#48）の本番安定稼働確認まで既存エントリポイント（`apps/backend/src/index.ts`, `apps/bot/src/index.ts`）を削除せず並行維持する。Neon PostgreSQL は Cloudflare・Node.js 双方で共通利用可能。
- **代替配備先は未確保（未確認事項）**: Oracle Cloud Always Free（Ampere A1 月 3,000 OCPU-hours / 18,000 GB-hours、ただし 7 日間低稼働で回収され得るポリシーあり）や Railway / Render 等の Node.js 実行先については、仕様調査済みだが **アカウント作成・VM 在庫確保・実配備は未実施（未確保）** である。

---

## 正式実装時の課題・後続 Issue 引き継ぎ（#46 / #47 / #48 / #49 / #16 / #50）

PoC-1〜3 で判明した課題と、各 Issue への引き継ぎ事項を以下に整理する（PoC 専用コードの障害注入 `X-Poc-Fault`・インメモリ重複検知・デモ HTML・検証プローブは本番実装へ持ち込まない）。

| Issue | 担当領域 | PoC からの主な引き継ぎ・必須対応事項 |
| :---: | :--- | :--- |
| **#47** | Neon への正式 DB 移行 | ・本番専用 Neon プロジェクト構築（PoC DB とは分離）<br>・TCP:5432 が通らない開発回線向けに `poc/cloudflare-backend/scripts/migrate-ws.mjs` 相当の WSS（TCP:443）マイグレーション手順を正式化（ホスト名一致ガード維持）<br>・同一 Interaction 再処理防止用の `Idempotency-Key` 一意制約（専用テーブルまたは `posts` カラム）のマイグレーション設計、および利用者再送（別 `interaction.id`）に対する重複抑制要否の検討 |
| **#46** | Hono の Workers 移行 | ・`apps/backend/src/worker.ts`・`wrangler.jsonc` 追加（既存 `src/index.ts` はフォールバック用に温存）<br>・Hyperdrive（`--caching-disabled`）＋リクエスト単位 `pg.Client`（`pg >= 8.16.3`, `nodejs_compat`）を採用し、`finally` で確実に `client.end()`<br>・Step 4.5 の軽量改善（Drizzle `{ schema }` 省略・タグ `INSERT...SELECT` 統合）を反映しつつ入力 Zod・認証・所有者確認・`FOR UPDATE` を維持。**一覧出力の軽量契約検証は正式実装時に安全性をレビューしたうえで採否・範囲を確定**<br>・Service Binding 経由でも `X-Internal-Secret` 認証（SHA-256 定数時間比較）を維持、`Idempotency-Key` 処理を追加 |
| **#48** | Discord Bot の HTTP 化 | ・別 Worker 構成（`discord.js`・`nodejs_compat`・Worker 側 `DISCORD_TOKEN` 不要）、ローカル専用スラッシュコマンド登録 CLI を用意<br>・Web Crypto Ed25519 署名検証（raw bytes＋タイムスタンプ期限検証）、既存 `permission-guard.ts` 再利用<br>・**必須修正**: `apps/bot/src/services/backend-client.ts` の `redirect: "error"` を `redirect: "manual"`＋`3xx` 明示拒否へ変更し、`globalThis.fetch` のレシーバ束縛（`Illegal invocation`）を解消<br>・PR #42 の返信仕様（エフェメラル `defer` → `PATCH @original` → 公開 FollowUp＋`allowed_mentions.parse: []`、DB 失敗と公開通知失敗の区別、登録不明と詳細取得失敗の区別）と実機未測ケース（ロール剥奪・DM 拒否・通知失敗）を結合確認<br>・インメモリ重複検知は持ち込まず、①同一 Interaction 再処理は Backend の `Idempotency-Key` と連携、②利用者による再送（別 `interaction.id`）は登録結果不明時の案内維持に加え必要に応じ重複抑制策を検討 |
| **#16** | リアルタイム通信のバックエンド実装 | ・`PostBroadcastHub`（SQLite-backed DO `new_sqlite_classes`・WebSocket Hibernation・`ctx.getWebSockets()` のみ使用・読み取り専用・`setWebSocketAutoResponse("ping", "pong")`）を本番構成へ組み込み<br>・DB コミット完了後のみ `waitUntil`＋`try/catch` で配信（失敗しても HTTP 応答へ影響させない）<br>・`postResponseSchema.parse()` で公開 9 フィールドのみ配信（`authorDiscordId` 等を除外）<br>・正式版では `post.created` に加えて `post.updated` / `post.deleted` を配信対象とし、PoC 用の `POC_API_TOKEN` 認証の代わりに Origin 検証・接続数上限等の公開読取向け保護を設計 |
| **#49** | 運用・引き継ぎ整備 | ・Cloudflare（Free RBAC）・Neon・Discord Developer Portal Teams のサークル共同管理体制と Secrets 運用手順を整備<br>・Observability / Neon Console での監視項目（`exceededCpu` / Error 1102・CPU p95・Neon CU-hours・DO Duration）と、無料枠限界時の 3 段階対応方針（Free 継続優先 → チーム判断で Workers Paid［月額最低 \$5＋従量課金の可能性あり］検討 → 有料不可時は Node.js フォールバック検討、自動変更禁止）を文書化<br>・Windows 日本語パスでの `wrangler dev --persist-to` 手順、WSS マイグレーション手順、PoC 専用リソース（`logeek-backend-poc` / `logeek-bot-poc` / `logeek-poc-hd` / PoC Neon DB / PoC Discord App）の撤去手順を整備 |
| **#50** | フロントエンド配備 | ・`apps/frontend`（Next.js 15）の配備検証（静的出力 `output: "export"` と動的 `[id]` ルート整理、CORS、本番 API URL 結合）を実施<br>・リアルタイムクライアント（#17 連携）は `post.id` キーの `Map` 管理による再接続時二重表示防止＋指数バックオフ再接続を採用<br>・#50 の完了をもってシステム全体の本番公開可否を最終判定 |

- **正式実装の推奨順序**: **#47（DB 基盤）** → **#46（Backend Workers 移行）**［並行: **#50（フロント配備）**］ → **#48（Bot HTTP 化）**・**#16（DO リアルタイム本実装）** → **#49（運用・引き継ぎ・監視・PoC 撤去）** → 全体結合・本番公開判定

---

## ディレクトリ構成（PoC-3 Durable Objects WebSocket Hibernation 検証時点）

```text
poc/
├── .gitignore                 # .dev.vars*, .env*, .wrangler/, node_modules/, worker-configuration.d.ts を除外（*.example のみ管理）
├── README.md                  # 本ドキュメント（起動手順・検証記録・判定サマリー）
├── poc-go-nogo-report.md      # Issue #45 最終判定レポート（Go/No-Go・構成図・残存リスク・引き継ぎ・PR 概要）
├── cloudflare-backend/        # PoC-1/PoC-3: Cloudflare Workers + Hono + Hyperdrive + Durable Objects（logeek-backend-poc）
│   ├── package.json           # 親ワークスペースから独立（hono@4.13.23, zod@3.25.76, drizzle-orm@0.39.3, @neondatabase/serverless@1.2.2, pg@8.23.1, wrangler, typescript）
│   ├── pnpm-lock.yaml         # PoC 専用 lockfile
│   ├── tsconfig.json          # wrangler types 生成型＋@logeek/shared・依存単一解決 paths 設定
│   ├── wrangler.jsonc         # Workers 設定（nodejs_compat, observability, alias, HYPERDRIVE［<YOUR_HYPERDRIVE_ID>］, Durable Objects new_sqlite_classes）
│   ├── .dev.vars.example      # ローカル秘密情報テンプレート（DATABASE_URL, POC_EXPECTED_DB_HOST, POC_API_TOKEN, INTERNAL_API_SECRET）
│   ├── scripts/
│   │   └── migrate-ws.mjs     # Step 4: WSS (TCP:443) 経由マイグレーション適用＋厳密安全ガード・冪等性確認
│   └── src/
│       ├── index.ts           # Hono アプリ（/health, /poc/db/*, /poc/crud/*, /poc/internal/*, /poc/realtime/*）＋PostBroadcastHub export
│       ├── auth.ts            # POC_API_TOKEN による定数時間比較認証ミドルウェア・constantTimeEqual
│       ├── db-errors.ts       # DB 検証用エラー型（DbTimeoutError, RollbackProbeError 等）
│       ├── db-neon-ws.ts      # Neon WebSocket Pool（schema 付き NeonDatabase<typeof schema>）
│       ├── db-hyperdrive.ts   # Hyperdrive + pg.Client（schema 付き NodePgDatabase<typeof schema>）
│       ├── crud-routes.ts     # Step 4/4.5: /poc/crud/{hyperdrive,neon-ws,hyperdrive-opt}/* ルーティング（認証必須）
│       ├── internal-poc-routes.ts   # PoC-2: /poc/internal/api/posts（X-Internal-Secret 必須＋PoC 専用障害注入フック＋DB コミット後配信）
│       ├── post-broadcast-hub.ts    # PoC-3: PostBroadcastHub Durable Object（WebSocket Hibernation, ctx.getWebSockets() のみ使用, 読取専用）
│       ├── realtime-poc-routes.ts   # PoC-3: /poc/realtime/{ws,posts,demo}（サブプロトコル認証・最新一覧同期・最小テスト HTML）
│       ├── poc-crud-extensions.ts   # PoC 独自実装: 詳細取得・ロールバック検証・実 DB 検査・テストタグ個別削除
│       ├── poc-neon-post-service.ts # PoC 独自実装: NeonDatabase<typeof schema> 型専用サービス（キャスト回避）
│       └── poc-opt-hyperdrive.ts    # Step 4.5: Hyperdrive 限定 CPU 削減検証（schema 省略・タグ SQL 統合・一覧軽量契約検証）
└── cloudflare-bot/            # PoC-2: Cloudflare Workers HTTP Interaction Bot 検証環境（logeek-bot-poc, discord.js・nodejs_compat 不使用）
    ├── package.json           # 親ワークスペースから独立（hono@4.13.23, zod@3.25.76, vitest, wrangler, typescript）
    ├── pnpm-lock.yaml         # PoC 専用 lockfile
    ├── tsconfig.json          # wrangler types 生成型＋@logeek/shared・依存単一解決 paths 設定
    ├── vitest.config.ts       # ローカル自動テスト設定（12 ケース）
    ├── wrangler.jsonc         # Workers 設定（observability, Service Binding BACKEND -> logeek-backend-poc, alias 単一バンドル）
    ├── .dev.vars.example      # Secrets テンプレート（Worker Secrets とローカル専用 DISCORD_TOKEN を明確に分離）
    ├── scripts/
    │   └── register-commands.mjs # PoC 専用ギルドへの /register 単発コマンド登録スクリプト（ローカル実行専用）
    └── src/
        ├── index.ts           # Hono エントリ（GET /health, POST /interactions, 404）
        ├── config.ts          # Worker バインディング検証（Snowflake / 64 hex 公開鍵）
        ├── verify-signature.ts # Web Crypto Ed25519 署名検証（JSON パース前 raw bytes＋±300 秒リプレイ対策）
        ├── discord-types.ts   # PING / Command / ModalSubmit / Label(18) / StringSelect(3) Zod スキーマ
        ├── register-modal.ts  # PR #42 準拠モーダル JSON・createPostInputSchema 検証・日本語フォーマット・2000 文字制限
        ├── discord-rest.ts    # Webhook @original 編集＋公開 FollowUp（allowed_mentions.parse: []、Token 非露出）
        ├── interaction-handler.ts      # 既存 permission-guard / backend-client 再利用・Service Binding・waitUntil 非同期処理
        └── interaction-handler.test.ts # 12 ケース自動テスト（署名・リプレイ・権限・モーダル・異常系・通知分離・機密非露出）
```

---

## 新規チェックアウト時の型定義生成・型チェック・テスト手順

`worker-configuration.d.ts` は `wrangler types` による自動生成ファイルのため Git 管理対象外（`poc/.gitignore` で除外）としている。また PoC コードは既存 `apps/backend` / `apps/bot` / `packages/shared` のソースを直接参照するため、先にリポジトリルートでワークスペース依存を導入したうえで、以下をすべて**リポジトリルートから**順に実行する（クラウド認証・Secrets・実 Hyperdrive ID なしで実行可能）。

```sh
pnpm install --frozen-lockfile

pnpm --dir poc/cloudflare-backend install --ignore-workspace --frozen-lockfile
pnpm --dir poc/cloudflare-backend --ignore-workspace run cf-typegen
pnpm --dir poc/cloudflare-backend --ignore-workspace run typecheck

pnpm --dir poc/cloudflare-bot install --ignore-workspace --frozen-lockfile
pnpm --dir poc/cloudflare-bot --ignore-workspace run cf-typegen
pnpm --dir poc/cloudflare-bot --ignore-workspace run typecheck
pnpm --dir poc/cloudflare-bot --ignore-workspace run test
```

> ※ 実際にデプロイやマイグレーションを行う場合は、`poc/cloudflare-backend/wrangler.jsonc` の `<YOUR_HYPERDRIVE_ID>` を自身の Hyperdrive ID へ置換し、各 `.dev.vars.example` を参考に `.dev.vars`（`POC_EXPECTED_DB_HOST`・`INTERNAL_API_SECRET` 等）を設定すること。

---

## PoC-2：Discord HTTP Interaction のセットアップ・検証手順

`poc/cloudflare-bot/` は `discord.js` および `nodejs_compat` に一切依存せず、Web Crypto（Ed25519）＋ Hono ＋ Service Binding のみで動作する。**`DISCORD_TOKEN` はローカルでのスラッシュコマンド登録専用**であり、Worker Secrets へは絶対に登録しない。また、`INTERNAL_API_SECRET` は Backend Worker（`logeek-backend-poc`）と Bot Worker（`logeek-bot-poc`）の双方に**同じ PoC 専用の値**を設定する。

```powershell
Set-Location poc/cloudflare-bot
pnpm install --ignore-workspace
pnpm --ignore-workspace run typecheck
pnpm --ignore-workspace run test

# PoC 専用 Discord ギルドへ /register コマンドを登録（.dev.vars の DISCORD_TOKEN をローカルのみで参照）
pnpm --ignore-workspace run register-commands

# Bot Worker のデプロイ（logeek-bot-poc）
pnpm --ignore-workspace exec wrangler deploy

# Bot Worker の Secrets 登録（DISCORD_TOKEN はローカルコマンド登録専用のため登録しない）
# ※ INTERNAL_API_SECRET は Backend Worker と同じ PoC 専用の値を設定する
pnpm --ignore-workspace exec wrangler secret put DISCORD_PUBLIC_KEY
pnpm --ignore-workspace exec wrangler secret put DISCORD_CLIENT_ID
pnpm --ignore-workspace exec wrangler secret put DISCORD_GUILD_ID
pnpm --ignore-workspace exec wrangler secret put DISCORD_ALLOWED_CHANNEL_ID
pnpm --ignore-workspace exec wrangler secret put INTERNAL_API_SECRET
# （任意）ロール制限を試す場合のみ設定
# pnpm --ignore-workspace exec wrangler secret put DISCORD_ALLOWED_ROLE_ID

pnpm --ignore-workspace exec wrangler secret list
```

Discord Developer Portal（PoC 専用アプリケーション）→ **General Information** → **Interactions Endpoint URL** へ `https://logeek-bot-poc.<subdomain>.workers.dev/interactions` を設定し、PING/PONG 検証を通過させてから Discord 上で `/register` を検証する。

---

## Step 4：WSS 経由マイグレーション手順（既存 `drizzle-kit` 互換）

現在のネットワーク環境では TCP:5432 への直接接続が失敗するため、`@neondatabase/serverless`（Node.js 24 組み込み `WebSocket` 経由の WSS / TCP:443）＋ `drizzle-orm/neon-serverless/migrator` で既存 `apps/backend/drizzle/` を直接適用する。

```powershell
Set-Location poc/cloudflare-backend
# .dev.vars に DATABASE_URL と POC_EXPECTED_DB_HOST（PoC 専用 Neon Direct の完全ホスト名）を設定してから実行
# ※ POC_EXPECTED_DB_HOST が未設定またはテンプレート値の場合は誤適用防止のため実行を拒否する
# 初回適用（完全ホスト名一致・search_path・空テーブル・履歴 0 件ガード付き）
node scripts/migrate-ws.mjs
# 冪等性再実行確認（適用済み構成を検証した上で再実行し、履歴が 1 件のまま維持されることを確認）
node scripts/migrate-ws.mjs --verify-idempotency
```

- **ロールバック保証範囲（`drizzle-orm/pg-core/dialect.js` 実コード確認済み）**:
  - `CREATE SCHEMA IF NOT EXISTS "drizzle"` および `CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations"` は **`session.transaction()` の外**で先に実行されるため、DDL 途中で失敗してもこの空の管理スキーマ・管理テーブル自体は残る。
  - 一方、マイグレーション SQL 本文（`0000_sad_joystick.sql` の全 DDL）および `"drizzle"."__drizzle_migrations"` への履歴 `INSERT` は **単一の `session.transaction()` 内**で実行されるため、途中エラー時は業務テーブル・enum・FK・インデックス・履歴レコードが PostgreSQL のトランザクショナル DDL により一括ロールバックされる。

---

## Step 3：Hyperdrive＋`pg` での DB 接続手順（キャッシュ無効化）

> **重要（ローカルと実 Workers の違い）**
> `wrangler dev` 上では Hyperdrive のリモート接続プールは通らず、ローカル指定した接続先へ `pg` で直接接続するエミュレーション動作になる。
> そのため、**`pg` + `nodejs_compat` の動作・トランザクション確認はローカルでも可能**だが、**Hyperdrive 本来のレイテンシ・接続プール・Neon 自動休止への影響・CU-hours・CPU 時間は Cloudflare 上への PoC デプロイ後に実測する**。

### 1. Hyperdrive リソースを作成する（手動・キャッシュ無効化）
`.dev.vars` に設定済みの Neon Direct connection 文字列を使い、**`--caching-disabled`** を付けて作成する（PowerShell 例、機密文字列を画面へ出力しない手順）：

```powershell
Set-Location poc/cloudflare-backend
$line = Get-Content .dev.vars | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1
$neonUrl = ($line -split '=', 2)[1].Trim()
pnpm --ignore-workspace exec wrangler hyperdrive create logeek-poc-hd --connection-string="$neonUrl" --caching-disabled
Remove-Variable neonUrl
```

コマンド完了後に出力される **Hyperdrive の `id`**（UUID、機密ではない）を控える。

### 2. `wrangler.jsonc` に Hyperdrive バインディングを追記する
`poc/cloudflare-backend/wrangler.jsonc` のコメントアウト箇所を有効化し、控えた `id` を設定する（`localConnectionString` は記載しない）：

```jsonc
"hyperdrive": [
  {
    "binding": "HYPERDRIVE",
    "id": "<手順1で発行されたHyperdrive ID>"
  }
]
```

### 3. ローカル検証時の接続文字列設定（任意・`wrangler dev` 用）
`wrangler dev` で `GET /poc/db/hyperdrive` を試す場合は、`.dev.vars` に `POC_API_TOKEN` を設定したうえで、接続文字列を PowerShell 環境変数で渡す（`wrangler.jsonc` に機密値を残さない）：

```powershell
$line = Get-Content .dev.vars | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1
$env:CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = ($line -split '=', 2)[1].Trim()
pnpm --ignore-workspace exec wrangler dev --persist-to "$env:TEMP\logeek-poc-wrangler-state"
```

リポジトリルートから開いた別ターミナル（PowerShell）で `.dev.vars` の `POC_API_TOKEN` を読み込んで実行（トークン値を画面へ出力しない手順）：
> ※ `.dev.vars` の `POC_API_TOKEN` はテンプレートと同じく、引用符・行末コメントなしの 1 行で記載してください。

```powershell
Set-Location poc/cloudflare-backend
$tokenLine = Get-Content .dev.vars | Where-Object { $_ -match '^POC_API_TOKEN=' } | Select-Object -First 1
$env:POC_API_TOKEN = ($tokenLine -split '=', 2)[1].Trim()
curl.exe -i -H "X-Poc-Token: $env:POC_API_TOKEN" http://127.0.0.1:8787/poc/db/hyperdrive
```

### 4. 実 Cloudflare Workers へのデプロイと Secrets 設定（実施済み）
実 Hyperdrive 接続プールと Neon 自動休止の相互作用および Bot Worker からの内部 API 連携を検証するため、PoC 専用 Worker `logeek-backend-poc` をデプロイし、`DATABASE_URL`・`POC_API_TOKEN`・`INTERNAL_API_SECRET` を Wrangler Secrets へ登録する（Secrets は `wrangler secret put` 経由で標準入力から設定し、画面・ログには一切出力しない）。`INTERNAL_API_SECRET` は Bot Worker（`logeek-bot-poc`）と同じ PoC 専用の値を設定する（未設定のまま `/register` を実行すると内部 API が HTTP 500 を返す）：

```powershell
Set-Location poc/cloudflare-backend
pnpm --ignore-workspace exec wrangler deploy
pnpm --ignore-workspace exec wrangler secret put DATABASE_URL
pnpm --ignore-workspace exec wrangler secret put POC_API_TOKEN
pnpm --ignore-workspace exec wrangler secret put INTERNAL_API_SECRET
pnpm --ignore-workspace exec wrangler secret list
```

検証用 DB エンドポイント（`/poc/db/neon-ws`, `/poc/db/hyperdrive`）は `X-Poc-Token: <token>` または `Authorization: Bearer <token>` ヘッダーが必須。`timeoutMs` は `50〜15000` の整数のみ許可する。

---

## Step 2：Neon WebSocket Pool での DB 接続手順

### 1. `.dev.vars` にテスト用 Neon の接続文字列と認証トークンを設定する
`poc/cloudflare-backend/.dev.vars.example` を参考に、同ディレクトリの `.dev.vars`（Git 管理対象外）へ Neon の **Direct connection** 文字列と検証用エンドポイントの認証トークン（`POC_API_TOKEN`）を記載する：

```env
DATABASE_URL=postgresql://<user>:<password>@<neon-host>/<database>?sslmode=require
POC_API_TOKEN=<任意のランダム文字列>
```

### 2. （任意）既存マイグレーションをテスト用 Neon へ適用する
誤適用を防ぐため、Step 2 から `db:migrate` を直接実行しない。マイグレーションが必要な場合は、完全ホスト名一致ガード（`POC_EXPECTED_DB_HOST`）や事前状態確認を備えた **「Step 4：WSS 経由マイグレーション手順（既存 `drizzle-kit` 互換）」** を参照すること。

### 3. `wrangler dev` を起動して接続テストする
`wrangler.jsonc` で `HYPERDRIVE` バインディングが宣言されているため、Neon のルートのみを試す場合でも **Wrangler を起動する側のターミナル** で Hyperdrive ローカル接続文字列の環境変数を設定してから起動する（起動確認のみであればダミーのローカル PostgreSQL 接続文字列でも可）：

```powershell
cd poc/cloudflare-backend
$line = Get-Content .dev.vars | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1
$env:CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = ($line -split '=', 2)[1].Trim()
pnpm --ignore-workspace exec wrangler dev --persist-to "$env:TEMP\logeek-poc-wrangler-state"
```

リポジトリルートから開いた別ターミナル（PowerShell）で `.dev.vars` の `POC_API_TOKEN` を読み込んで実行（トークン値を画面へ出力しない手順）：
> ※ `.dev.vars` の `POC_API_TOKEN` はテンプレートと同じく、引用符・行末コメントなしの 1 行で記載してください。

```powershell
Set-Location poc/cloudflare-backend
$tokenLine = Get-Content .dev.vars | Where-Object { $_ -match '^POC_API_TOKEN=' } | Select-Object -First 1
$env:POC_API_TOKEN = ($tokenLine -split '=', 2)[1].Trim()
curl.exe -i -H "X-Poc-Token: $env:POC_API_TOKEN" http://127.0.0.1:8787/poc/db/neon-ws
```

期待結果：`HTTP/1.1 200 OK` で `driver: "neon-serverless-ws"`, `transactionVerified: true`, `connectionClosed: true`（正常に接続を解放した場合）, `durationMs` が返却されること。

---

## Step 1：最小構成の Cloudflare Workers + Hono 起動手順

### 1. 依存関係のインストール（親ワークスペースから独立）
```powershell
cd poc/cloudflare-backend
pnpm install --ignore-workspace
```

### 2. Workers 型定義の生成と型チェック
```powershell
pnpm --ignore-workspace run cf-typegen
pnpm --ignore-workspace run typecheck
```

### 3. ローカル起動（`wrangler dev`）

#### 通常環境（ASCII パス配下にリポジトリがある場合）
```powershell
pnpm --ignore-workspace run dev
```

#### Windows でリポジトリパスに日本語が含まれる場合（例：`OneDrive\デスクトップ\...`）
`workerd` のローカル状態用 SQLite が日本語パス配下の `.wrangler/state` で `SQLITE_CANTOPEN` を起こすため、`--persist-to` に ASCII パスを指定して起動する：

```powershell
pnpm --ignore-workspace exec wrangler dev --persist-to "$env:TEMP\logeek-poc-wrangler-state"
```

### 4. 動作確認コマンド（別ターミナル）
```powershell
# 正常系（HTTP 200 / {"ok":true}）
curl.exe -i http://127.0.0.1:8787/health

# 未定義ルート（HTTP 404 / 統一エラー JSON）
curl.exe -i http://127.0.0.1:8787/undefined-route
```

---

## 検証結果ログ

### PoC-3（2026-12-09 実施：Durable Objects WebSocket Hibernation 検証）

#### 1. 無料プラン対応・実装要件の確認
- **無料プランデプロイ**: 既存 `logeek-backend-poc` へ SQLite-backed Durable Object（`migrations.new_sqlite_classes: ["PostBroadcastHub"]`）を追加し、Workers Free プランのまま更新デプロイ成功（`1,254.93 KiB / gzip 225.68 KiB`、Startup Time `44 ms`、新規 Worker・新規パッケージ・新規 Secrets 追加なし）。
- **設計条件の遵守**:
  - 配信対象ソケットはインメモリ状態を持たず、必ず `this.ctx.getWebSockets()` から取得。
  - `webSocketMessage` は読み取り専用（クライアント送信メッセージを無視・非ブロードキャスト）。`setWebSocketAutoResponse("ping", "pong")` によりエッジ応答を設定。
  - DB コミット完了（`withHyperdriveDbNoSchema` 完了）後にのみ `c.executionCtx.waitUntil`＋`try/catch` でベストエフォート配信。配信側例外が DB 登録の `201` 応答へ影響しないことを単体検証済み。
  - `postResponseSchema.parse()` による正規化で公開 9 フィールドのみ配信（`authorDiscordId` 等非公開フィールドの除外を単体＋実機で確認）。
  - WebSocket 認証は `Sec-WebSocket-Protocol: ["logeek-poc", <token>]` の定数時間比較（トークンを URL・HTML・ログへ一切出力せず、`101` 応答は `logeek-poc` のみ返却、DO 委譲前にヘッダからトークン除去）。
  - テストクライアントは `post.id` キーの `Map` で一覧と WS イベントを一元管理し、再接続時の同期による作品二重表示を防止。

#### 2. 単体チェック・自動スモークテスト結果
- **単体チェック**: サブプロトコル認証（`401`/`403`/正常）、非公開フィールド除外、`ctx.getWebSockets()` 参照と片系送信失敗時の分離、読み取り専用、DO 例外時の DB 応答影響なし、ログへのトークン/`authorDiscordId` 非露出が全件合格。
- **実デプロイ自動スモークテスト**: 未認証 `401`・不正トークン `403`、テスト HTML トークン非含有、`ping -> pong` エッジ応答、クライアント送信の非ブロードキャスト、DB ロールバック（`409`）時の非配信、DB コミット後の 2 クライアント同時受信（公開 9 フィールドのみ）を確認。

#### 3. 2 ブラウザ実機検証結果（全 6 完了条件クリア）

| 検証項目 | 実機確認結果 |
| :--- | :--- |
| **1. Durable Objects WebSocket 接続（無料プラン）** | 2 つのブラウザで `/poc/realtime/demo` から `wss://.../poc/realtime/ws` へ接続成功（`CONNECTED`、別 `connectionId`）。 |
| **2. 2 ブラウザ同時受信・DB コミット後配信** | 1 件目登録（`[PoC-3] 2ブラウザ同時受信テスト`）直後、両ブラウザで同一 `post.created` を即時受信。`OK (9 keys / 非公開なし)`・重複 0 件を確認。 |
| **3. 切断→再接続→最新状態取得・二重表示防止** | ブラウザ A を手動切断中に 2 件目（`[PoC-3] 切断中の登録テスト`）を登録（ブラウザ B のみ即時受信）。ブラウザ A 再接続時に `GET /poc/realtime/posts` が自動同期され、両ブラウザとも重複なしの 2 件へ一致。 |
| **4. 10 分間無通信時の接続維持・Hibernation 確認** | 2 ブラウザ接続のまま **11 分超（`21:59:46` → `22:11:11 JST`）完全無通信** を維持し、3 件目（`[PoC-3] 10分無通信Hibernation後テスト`）を登録。両ブラウザとも切断ゼロで 3 件目を即時受信（両画面とも重複なし 3 件）。さらに DO Instance ID が **`ff8fcff0`（初回接続）→ `4591d868`（再接続）→ `d2646d64`（11 分無通信後の配信）** と切り替わっており、無通信中に DO が Hibernation（メモリ退避）した上でエッジが接続を維持し、イベント発生時に再起動・`ctx.getWebSockets()` から全接続へ配信できたことを実証。 |
| **5. テストデータ後片付け** | 実機検証で作成した 3 作品を個別 ID 指定で全件削除（`204 × 3`・一括削除不使用・残存作品 **`0` 件**確認）。 |

### PoC-2（2026-12-09 実施：Discord HTTP Interaction＋Service Binding 実機検証）

#### 1. デプロイ・構成・既存コード再利用結果
- **デプロイ済み Worker（無料プラン維持）**:
  - `logeek-bot-poc`（`284.85 KiB / gzip 51.17 KiB`、Startup Time `7〜9 ms`、`discord.js` 参照 `0` 件、`nodejs_compat` 不使用、Service Binding `BACKEND -> logeek-backend-poc`）
  - `logeek-backend-poc`（`1,230.09 KiB / gzip 218.91 KiB`、`/poc/internal/api/posts` 追加、Service Binding 経由でも `X-Internal-Secret` の SHA-256 定数時間比較認証を必須化）
- **Secrets 管理の確認**:
  - `logeek-bot-poc` の登録済み Secrets は `DISCORD_ALLOWED_CHANNEL_ID`, `DISCORD_ALLOWED_ROLE_ID`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`, `DISCORD_PUBLIC_KEY`, `INTERNAL_API_SECRET` の 6 件のみ。**`DISCORD_TOKEN`（Bot Token）は Worker 側へ一切登録されていない**ことを `wrangler secret list` で確認済み。
- **既存コードの無改変再利用**:
  - `packages/shared/src/*`（`createPostInputSchema` 等）、`apps/bot/src/guards/permission-guard.ts`、`apps/bot/src/services/backend-client.ts` を無改変のまま直接 import して再利用（`tsc --noEmit` 0 エラー、強制キャスト `any`/`as unknown` 0 件）。

#### 2. 実 Discord E2E 検証結果（`wrangler tail` 実測・全件 `outcome: ok`・例外 `0` 件）

| 検証項目（実施時刻 JST） | Discord 上の実動作 | HTTP | Bot CPU | 応答 / 総経過時間 | 備考 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **Endpoint URL 保存（`PING → PONG`）**<br>(`21:11:49`) | Developer Portal の検証通過（不正署名は `401` 拒否を自動テスト＋curl で確認） | `200` | `3 ms` | `4 ms` | `colo: ATL`、raw bytes 署名検証 |
| **権限拒否（非許可チャンネル）**<br>(`21:13:54`) | エフェメラル「この操作を実行する権限がありません。」表示 | `200` | `9 ms` | `11 ms` | Backend 未呼出 |
| **コールド登録（Neon 70 分超休止後）**<br>(`21:19:22` モーダル → `21:19:55` 送信) | 初期選択「開発中」無操作のまま送信→3 秒以内に公開メッセージ表示（重複なし） | `200` | モーダル `8 ms`<br>送信 **`10 ms`** | モーダル `9 ms`<br>送信 **`2,447 ms`**<br>(`wall: 2,449 ms`) | `ctx.waitUntil` 完了・`outcome: ok`・Neon DB 永続化確認 |
| **入力バリデーションエラー**<br>(`21:21:03` → `21:21:13`) | `javascript:alert(1)` 送信→エフェメラルで URL エラー表示 | `200` | モーダル `2 ms`<br>検証拒否 `3 ms` | モーダル `3 ms`<br>検証拒否 `4 ms` | Backend 未呼出 |
| **ウォーム登録（公開済み・`@everyone`・全角読点タグ）**<br>(`21:22:10` → `21:22:39`) | ステータス「公開済み」＋タグ「`poc-s4-bot-hono, poc-s4-bot-pg`」公開表示、`@everyone` メンション発火なし | `200` | モーダル `2 ms`<br>送信 **`9 ms`** | モーダル `3 ms`<br>送信 **`1,855 ms`**<br>(`wall: 1,858 ms`) | `allowed_mentions.parse: []`・`ctx.waitUntil` 完了・Neon DB 永続化確認 |

#### 3. 自動テスト（12 ケース）＆実デプロイ Backend 内部 API・障害注入検証結果
- **Vitest 自動テスト（12/12 合格）**:
  - Ed25519 不正署名/ヘッダ欠落 `401`、タイムスタンプ期限超過リプレイ `401`、`PING → PONG`、DM 拒否・非許可ギルド/チャンネル/ロール拒否（コマンド実行時＋モーダル送信時の双方）、PR #42 準拠モーダル JSON（`Label(18)` + `StringSelect(3, required: false, wip default)`）、`ctx.waitUntil` でのエフェメラル defer → `@original` 編集 → 公開 FollowUp（`allowed_mentions: { parse: [] }`）、2,000 文字切り詰め（API 送信値無欠損）、Backend タイムアウト/`500`/不正 `201` JSON 時の `UNKNOWN_REGISTRATION_MESSAGE` vs `REGISTERED_WITHOUT_DETAILS_MESSAGE` 切り分け、DB 登録成功後の Discord 公開 FollowUp 失敗時の区別（「作品は登録されましたが、チャンネルへの公開通知に失敗しました。作品一覧で確認してください。」）、PoC インメモリ重複検知、ログへのトークン/シークレット非露出を網羅検証。
- **実デプロイ Backend 内部 API（`POST /poc/internal/api/posts`）実測（`wrangler tail`、`colo: NRT`）**:
  - 認証拒否: ヘッダなし `401`、不正シークレット `403`。
  - 正常登録 3 回: 全件 `201`・`outcome: ok`・`connectionClosed: true`、経過時間 `409〜472 ms`、**Backend CPU 時間 `30 ms` / `12 ms` / `11 ms`**（Step 4.5 同様、書込系は Workers Free の 10 ms 上限を超過）。
  - 障害注入 4 パターン（PoC 専用・本番持ち込み禁止）: `timeout-12s`（1.5 秒でクライアント中断・タイムアウト確認）、`error-503`（`503`, `cpu: 7 ms`）、`db-write-then-500`（`500` 返却かつ `persistedInDb: true`, `cpu: 18 ms`）、`db-write-then-bad-201`（`201` 非 JSON 本文かつ `persistedInDb: true`, `cpu: 8 ms`）。
  - 検証データクリーンアップ: スクリプト作成 5 作品・3 タグ、および実 Discord 作成 2 作品・4 タグを ID/タグ名個別指定で削除済み（一括削除不使用・残存作品 `0` 件確認）。
  - ※ Service Binding 経由サブリクエストは別プロセスの `wrangler tail logeek-backend-poc` にストリームされない仕様のため、Bot 経由の Backend 側トレース照合は Cloudflare Dashboard（`logeek-backend-poc` → Observability、JST `21:11〜21:25`）で確認可能。

#### 4. 実機検証で判明した `workerd` 互換性課題（重要知見）
1. **`fetch(..., { redirect: "error" })` の非対応**:
   - 既存 `apps/bot/src/services/backend-client.ts`（L142）の `redirect: "error"` は Node.js（`undici`）では正常だが、Cloudflare Workers（`workerd`）では `TypeError` を即時スローする（初回の実機送信が「考え中…」のまま停止した原因の 1 つ）。
   - PoC では既存コードを変更せず Service Binding ラッパー内で `redirect: "manual"` へ変換＋`3xx` 応答を明示拒否して解消した。本番移行時は `apps/bot/src/services/backend-client.ts` 側への反映が必要。
2. **`globalThis.fetch` のレシーバ束縛（`Illegal invocation`）**:
   - `params.fetchFn(...)` のようにオブジェクトメソッド形式で未バインドの `globalThis.fetch` を呼ぶと `workerd` で `TypeError: Illegal invocation` が発生する。デフォルト実装を `(input, init) => globalThis.fetch(input, init)` とし、ローカル変数経由で呼び出すことで解消。

#### 5. 本番設計への申し送り事項（PoC-2 条件対応）
- **インメモリ重複検知は PoC 限定（二重登録防止は 2 系統を区別）**: Workers は複数アイソレートへ分散するため `PocInMemoryInteractionDeduplicator` は本番の二重登録防止を保証しない。正式実装では以下を明確に区別して設計する：
  - **① 同一 Interaction の再処理**（Discord 側リトライ等で同一 `interaction.id` が重複到達するケース）：`Idempotency-Key`（`interaction.id`）と PostgreSQL の UNIQUE 制約による原子的な重複排除。
  - **② 利用者による再送**（タイムアウト・登録結果不明エラー後にユーザーが再度 `/register` を送信し、別の `interaction.id` が発行されるケース）：`interaction.id` では防げないため、登録結果不明時に安易な再登録を促さない UX（PR #42）に加え、必要に応じ同一投稿者＋同一 URL の短時間重複チェック等を検討する。
- **障害注入フックの本番持ち込み禁止**: `poc/cloudflare-backend/src/internal-poc-routes.ts` の `X-Poc-Fault` 処理は PoC 専用であり、本番実装へは一切持ち込まない。
- **Workers Free CPU 制限に対する評価**: Bot Worker 単体は初回応答 `2〜9 ms`、`ctx.waitUntil` 込みの登録全工程も `9〜10 ms`（全件 `outcome: ok`）と極めて軽量だが `10 ms` 境界に近接している。一方、Backend Worker の書込処理は `11〜30 ms` で Free 枠上限を超過するため、PoC-1 Step 4.5 の判定（Workers Free での無条件な本番安定運用は未達）は維持する。

### Step 4.5（2026-12-09 実施：Hyperdrive + `pg.Client` 限定的な CPU 削減検証）

- **目的**: 既存の業務ロジック・入力 Zod バリデーション・認証・所有者チェック・`FOR UPDATE`・トランザクションを維持したまま、1 項目ずつ改善を適用して Workers Free（CPU 10 ms 制限）への適合可否を検証。
- **トレース欠損率の管理**:
  - ベースライン計測（280 ms ペーシング）では高速な `GET` 系で `wrangler tail` のトレース欠損が `30〜55%` 発生した。
  - 改善 1〜3 の計測では最低間隔を **`1,050 ms`** へ調整し、全ランで **トレース欠損率 `0.00%`**（Opt 1: `115/115`、Opt 2: `85/85`、Opt 3: `115/115`）を達成した。
- **事前調査（ソースコード＋Node.js 純 JS マイクロ計測）**:
  - 既存 `apps/backend/src/` に `db.query.*` の使用箇所は **0 件** であり、`drizzle(client, { schema })` が毎リクエスト実行する `extractTablesRelationalConfig` / `RelationalQueryBuilder` 構築は省略可能であることを確認（Node.js 計測: `0.0315 ms` vs `0.0018 ms`）。
  - `postsListResponseSchema.parse()` は Node.js 上でも 10 件 `0.13 ms` → 50 件 `0.57 ms` → 100 件 `1.01 ms`（軽量契約検証なら `0.0044 ms`）と線形増加。
  - `localeCompare`（3 タグ）単体は `0.0009 ms` と極小であり、書込 CPU の主因ではないことを確認。

#### 改善の段階的比較（1 項目ずつ適用・すべて `exceededCpu = 0`・全件 `connectionClosed = true`）

| 計測段階（UTC 時間帯） | 適用変更 | トレース捕捉 / 欠損率 | 全体 CRUD 10 件<br>CPU 平均 / 中央値 / p95 / 最大 (`>10ms` 率) | `POST` CPU 平均 / 中央値 / p95 (`durationMs` 平均) | `PATCH`（タグあり）CPU 平均 / 中央値 / p95 (`durationMs` 平均) | `PATCH`（タグなし）CPU 平均 / 中央値 / p95 | `DELETE` CPU 平均 / 中央値 / p95 |
| :--- | :--- | :---: | :--- | :--- | :--- | :--- | :--- |
| **Baseline**<br>(`10:39:55〜10:42:49Z`) | 現行実装そのまま（`{ schema }` あり・タグ 3 クエリ・一覧フル Zod） | `70 / 95`<br>(`26.3%` 欠損) | `10.77` / `7.5` / `25` / `70 ms`<br>(`34.3%`) | `19.7` / `16.5` / `70 ms`<br>(`476 ms`) | `16.3` / `17.0` / `25 ms`<br>(`630 ms`) | `5.5` / `5.0` / `7 ms`<br>(`0%`) | `8.4` / `9.0` / `14 ms`<br>(`20%`) |
| **Opt 1**<br>(`10:50:38〜10:54:12Z`) | **Drizzle `{ schema }` 省略のみ** | `85 / 85`<br>(**`0.0%`**) | `10.53` / `9.0` / `22` / `61 ms`<br>(`37.7%`) | `14.5` / `13.0` / `26 ms`<br>(`482 ms`) | `13.7` / `13.0` / `22 ms`<br>(`637 ms`) | `10.5` / `10.0` / `16 ms`<br>(`40%`) | `7.3` / `6.0` / `17 ms`<br>(`13.3%`) |
| **Opt 2**<br>(`10:57:58〜11:00:01Z`) | Opt 1 + **タグ紐付け `INSERT...SELECT` 統合（3→2 クエリ）・`FOR UPDATE` 2 列取得・Collator 静的化** | `85 / 85`<br>(**`0.0%`**) | `9.55` / `9.0` / `17` / `22 ms`<br>(`34.1%`) | `12.0` / `12.0` / `21 ms`<br>(**`395 ms`**, -18%) | `11.9` / `12.0` / `22 ms`<br>(**`554 ms`**, -13%) | `11.3` / `10.5` / `18 ms`<br>(`50%`) | `6.9` / `5.0` / `15 ms`<br>(`20%`) |
| **Opt 3**<br>(`11:02:18〜11:05:52Z`) | Opt 1+2 + **一覧取得出力側の軽量ランタイム契約検証**（入力側 Zod は全維持） | `85 / 85`<br>(**`0.0%`**) | `9.49` / **`6.0`** / **`28`** / `69 ms`<br>(`22.4%`) | `17.3` / `12.0` / `52 ms`<br>(`396 ms`, `53.3%`) | `18.1` / `12.0` / `69 ms`<br>(`556 ms`, `60.0%`) | **`5.8` / `5.5` / `8 ms`**<br>(**`0%`**) | `7.5` / `7.0` / `12 ms`<br>(`13.3%`) |

#### 一覧取得（`GET /posts`）の件数スケーリング比較（10 件・50 件・100 件、各 3 タグ）

> ※ 以下の Opt 3 一覧 CPU 計測結果は、URL 検証を `isAllowedHttpUrlFast` から共有スキーマ `@logeek/shared` の `httpUrlSchema.safeParse()` へ統一する変更前の実測値である。

| 作品数 | Baseline（フル Zod・欠損率） | Opt 1（`{ schema }` 省略・フル Zod・欠損 `0%`） | **Opt 3（軽量契約検証・欠損 `0%`）** | 改善量（Opt 1 → Opt 3） |
| :---: | :--- | :--- | :--- | :--- |
| **10 件** | avg `4.56` / med `4` / p95 `6 ms`<br>(`>10ms`: `0%`, 欠損 `55%`) | avg `11.53` / med `8` / p95 `61 ms`<br>(`>10ms`: `20%`, 欠損 `0%`) | **avg `3.87` / med `4` / p95 `7 ms`**<br>(**`>10ms`: `0%`**, `durationMs`: `88 ms`) | **平均 -66% / 中央値 -50% / 超過率 20% → 0%** |
| **50 件** | avg `7.25` / med `6` / p95 `13 ms`<br>(`>10ms`: `8.3%`, 欠損 `40%`) | avg `16.00` / med `16` / p95 `28 ms`<br>(`>10ms`: `80%`, 欠損 `0%`) | **avg `5.87` / med `6` / p95 `10 ms`**<br>(**`>10ms`: `0%`**, `durationMs`: `103 ms`) | **平均 -63% / 中央値 -63% / 超過率 80% → 0%** |
| **100 件** | avg `19.21` / med `18` / p95 `33 ms`<br>(`>10ms`: `78.6%`, 欠損 `30%`) | avg `17.33` / med `17` / p95 `26 ms`<br>(`>10ms`: `100%`, 欠損 `0%`) | **avg `6.20` / med `6` / p95 `13 ms`**<br>(**`>10ms`: `6.7%`**, `durationMs`: `156 ms`) | **平均 -64% / 中央値 -65% / 超過率 100% → 6.7%** |

- **回帰テスト＆クリーンアップ結果**:
  - 最適化版 `/poc/crud/hyperdrive-opt` に対し全 11 項目の回帰テスト（認証 `401`/`403`、登録/一覧/詳細/編集/削除、ベースラインとのバイト単位出力一致、所有者制限 `403`、登録/更新ロールバック実データ 0 件、5 並行 `PATCH`、並行 `PATCH+DELETE`、`ON DELETE CASCADE`）が全件合格、データ不整合 0 件。
  - 100 作品のベンチマークデータおよび 18 個の検証タグは個別指定で全件削除済み（残存作品 `0` 件）。
- **Cloudflare Dashboard 照合ガイド**:
  - Workers & Pages → `logeek-backend-poc` → **Metrics / Observability** で上記 UTC 時間帯（JST `19:39〜20:08`）を指定し、`Errors / Exceeded CPU = 0` および p50 / p95 / p99 CPU 時間の集計値を `wrangler tail` 結果と照合可能。
- **残存リスク（目標未達箇所の誠実な整理）**:
  - 読取系（10 件・50 件一覧、`GET /:id`）と `PATCH（タグなし）` は **p95 ≤ 10 ms・超過率 `0%`**、100 件一覧も **`6.7%`（中央値 `6 ms`）** まで劇的に改善した。
  - 一方で、タグ付き書込（`POST`・`PATCH`）はホット状態で `5〜10 ms` だが、リクエスト単位 `pg.Client`＋`nodejs_compat`＋5〜7 SQL トランザクションの基礎 CPU が 10 ms 境界に近く、加えて `17〜69 ms` の CPU スパイク（V8 の JIT/GC やアイソレート切替等が要因と推測されるが、プロファイラによる確定原因の特定までは未実施の仮説）により **全体 CPU p95 < 10 ms 目標は未達**（Opt 3 全体 p95 `28 ms`、`>10ms` 率 `22.4%`）。
  - したがって、今回の検証範囲で `exceededCpu` は 0 件だったが（Cloudflare の built-in flexibility による救済）、**本番環境での安定性を保証するものではない**。無料枠限界時は「Workers Free 継続優先 → チーム判断で Workers Paid（月額最低 \$5・従量課金の可能性あり）検討 → 有料運用不可時は Node.js フォールバック検討（代替配備先は未確保）」の順で対応し、自動的な有料プラン変更は行わない。
  - なお、Opt 3 で検証した一覧出力の軽量契約検証については、正式実装（#46）時に型安全性・契約整合性の安全性をレビューしたうえで採否・範囲を確定する。

### Step 4（2026-12-09 実施：既存マイグレーション・CRUD・排他制御・ロールバック・性能検証）

#### 1. WSS マイグレーション適用・冪等性確認
- **対象 DB 一致検証**: `wrangler hyperdrive get <YOUR_HYPERDRIVE_ID>` のオリジン（PoC 専用 Neon Direct ホスト `<your-poc-neon-host>` / `neondb` / `neondb_owner`）と `poc/cloudflare-backend/.dev.vars` の `DATABASE_URL` および `POC_EXPECTED_DB_HOST` が完全一致することを確認（ルート `.env`・本番環境変数は参照せず）。
- **初回適用 (`node scripts/migrate-ws.mjs`)**:
  - 適用前状態: `database: neondb`, `search_path: "$user", public`, `publicTables: []`, `publicEnums: []`, `migrationTableExists: false`
  - 適用時間: `1,939 ms`
  - 適用後状態: `publicTables: ["post_tags", "posts", "tags"]`, `publicEnums: ["post_status"]`, 両 FK（`post_tags_post_id_posts_id_fk`, `post_tags_tag_id_tags_id_fk`）とも `deleteAction: "c"`（`ON DELETE CASCADE`）、7 制約/インデックス作成確認、`drizzle.__drizzle_migrations` に `id: 1, created_at: 1796567754976, hash: f51dcf934bfcc0cc9599c0099f9a5beef0ebd5b743e58eea94ca77d813065347`（`_journal.json` と完全一致）。
- **冪等性再実行 (`node scripts/migrate-ws.mjs --verify-idempotency`)**:
  - 実行時間: `598 ms`、エラーなし、`drizzle.__drizzle_migrations` 1 件維持・テーブル構成変化なし。

#### 2. 依存関係・重複バンドル対策・既存コード再利用範囲
- **バージョン一致**: `drizzle-orm@0.39.3`, `pg@8.23.1`, `hono@4.13.23`, `zod@3.25.76` を `apps/backend` / `packages/shared` と完全一致させた（ルート `pnpm-lock.yaml` 無変更）。
- **重複バンドル解消**: 初回 `dry-run` でルート側 `../../node_modules/` と PoC 側 `node_modules/` の二重バンドル（`1,394 KiB / gzip 279 KiB`）を検出し、`wrangler.jsonc` の `alias` 設定でルート側参照 0 件の単一実体へ統合（`1,211.79 KiB / gzip 217.01 KiB`、Startup Time `36 ms`）。
- **型安全性**: `any` / `as unknown` の強制キャスト 0 件で `tsc --noEmit` 通過。
- **再利用 vs PoC 独自実装の区分**:
  - **直接再利用（無改変）**: `packages/shared/src/*`、`apps/backend/drizzle/*`、`apps/backend/src/db/schema.ts`、`errors/app-error.ts`、`utils/parse-json-body.ts`、`utils/validate-input.ts`、`middleware/error-handler.ts`。さらに **Hyperdrive + `pg.Client` では `services/post-write-service.ts`（`createPost`/`updatePost`/`deletePost`）および `services/post-read-service.ts`（`createDrizzlePostReadRepository`/`createPostReadService`）をキャストなしで直接呼び出し**。
  - **PoC 独自実装**:
    - 作品詳細取得 `getPostByIdPoc`（既存 `apps/backend` に `GET /api/posts/:id` が未実装のため）
    - ロールバック検証フック・実 DB 検査・テストタグ個別削除（`poc-crud-extensions.ts`、認証必須）
    - `poc-neon-post-service.ts`（既存 `apps/backend/src/db/client.ts` の `Database` 型が `NodePgDatabase` 固定であり既存コード変更・強制キャストを避けるため `NeonDatabase<typeof schema>` 型で実装。本番で Neon WS 採用時は `Database` 型を `PgDatabase<PgQueryResultHKT, typeof schema>` へ 1 行一般化すれば不要）。

#### 3. 全 11 項目の機能・排他・ロールバック検証結果（デプロイ済み Worker 実測）
両方式（`/poc/crud/hyperdrive/*`・`/poc/crud/neon-ws/*`）で全アサーション合格、レスポンス形式（9 キー、`authorDiscordId` 非露出、バリデーションエラー `details`、403/404/204 空ボディ）も完全一致を確認：
- **認証拒否**: 全 CRUD・ロールバック/検査/削除プローブ 10 ルートすべて、未認証 `401`・不正トークン `403`。
- **登録・一覧・詳細（PoC 独自）・編集・タグ関連付け**: 重複タグ正規化、部分更新時の未指定フィールド＆タグ維持、タグ差し替え時のソート、空配列 `[]` での `post_tags` 全解除（`linkCount: 0`）、不正入力 `400`、不存在 UUID `404` を確認。
- **所有者制限**: 非所有者の `PATCH` / `DELETE` は双方 `403 FORBIDDEN`、実データ無変更。
- **トランザクション失敗時の実データロールバック**:
  - 登録途中失敗（`409`, `connectionClosed: true`）→ `posts` 不存在、`post_tags` 0 件、新規タグも `tags` に残存せず（`[]`）。
  - 更新途中失敗（`409`, `connectionClosed: true`）→ 元のタイトル・コメント・`post_tags` 完全維持、新規タグも `tags` に残存せず。
- **`FOR UPDATE` 排他制御・並行更新**:
  - 同一作品へ 5 並行 `PATCH`: 両方式とも 5/5 が `200`・`connectionClosed: true`、最終の `title`・`comment`・`tags` が単一の勝者リクエストとアトミック一致（部分混在なし）。
  - 並行 `PATCH × 2 + DELETE × 1`: Hyperdrive は `200 / 200 / 204`、Neon WS は `200 / 404 / 204`（いずれも許容される直列化状態遷移のみ、500 エラー 0 件）、最終状態は `postExists: false`・`postTagLinkCount: 0`。
- **削除と `ON DELETE CASCADE`**: `204`（本文 0 バイト）、`posts` 不存在・`post_tags` 0 件、再削除 `404`。検証用テストデータ（作品・`poc-s4-*` タグ）は個別指定で全件クリーンアップ済み。

#### 4. 性能・CPU 時間ベンチマーク比較（同一 10 作品 × 3 タグ・各 90 ウォーム + コールド復帰）

| 指標（Cloudflare Edge `NRT` → Neon Singapore） | Hyperdrive + `pg.Client`（キャッシュ無効） | Neon WebSocket Pool |
| :--- | :--- | :--- |
| **総ウォームリクエスト数（成功 / 失敗 / 5xx）** | `90`（成功 `90` / 失敗 `0` / 5xx `0`） | `90`（成功 `90` / 失敗 `0` / 5xx `0`） |
| **`wrangler tail` 捕捉件数** | `68 / 90`（`seq_get_detail` 15 件含む 22 件は tail ドロップ） | `73 / 90`（17 件は tail ドロップ） |
| **全体ウォーム CPU 時間（平均 / 中央値 / p95 / 最大）** | `8.63` / `7.0` / **`17 ms`** / `31 ms` | `9.40` / `7.0` / **`25 ms`** / `56 ms` |
| **全体ウォーム `> 10 ms` 超過率** | **`25.00%`**（`17 / 68`） | **`28.77%`**（`21 / 73`） |
| **`exceededCpu` 発生件数 / 発生率** | **`0`（`0%`）** | **`0`（`0%`）** |
| **全体ウォーム Worker 内応答時間 (`durationMs` 平均 / 中央値 / p95 / 最大)** | **`299` / `94` / `773` / `2,467 ms`** | `557` / `363` / `1,160` / `2,818 ms` |
| **操作別 `durationMs` 平均（`GET list` / `GET detail` / `POST` / `PATCH` / `DELETE`）** | **`91` / `89` / `475` / `635` / `316 ms`** | `339` / `329` / `756` / `956` / `548 ms` |
| **操作別 CPU 時間 p95（`GET list` / `POST` / `PATCH` / `DELETE` / `5並行PATCH` / `10並行GET`）** | `12` / `10` / **`30`** / `10` / `17` / `31 ms` | `22` / `14` / **`56`** / `13` / `12` / `14 ms` |
| **操作別 `> 10 ms` 超過率（`GET list` / `POST` / `PATCH` / `DELETE`）** | `30%` / `0%` / **`90%`** / `0%` | `80%` / `10%` / **`40%`** / `20%` |
| **コールド復帰 `GET /posts`（7 分半無通信後）** | `200`, `durationMs: 1,472 ms`（直後ウォーム `118 ms`）, `cpuTime: 21 ms` | `200`, `durationMs: 1,212 ms`（直後ウォーム `360 ms`）, `cpuTime: 23 ms` |
| **全リクエスト接続解放 (`X-Poc-Connection-Closed`)** | 全件 `true` | 全件 `true` |

#### 5. Step 4 での最重要発見（Workers Free 10 ms CPU 制限に関する評価）
- **接続方式の優劣**: レイテンシ（読取 `-73%`・書込 `-34〜42%`）、CPU 時間分布（p95 `17 ms` vs `25 ms`、最大 `31 ms` vs `56 ms`）、既存サービス無改変再利用のすべてで **Hyperdrive + `pg.Client` が明確に優位**。
- **重要警告（Free プラン 10 ms 目標未達）**:
  - 今回の計測では `exceededCpu` は両方式とも 0 件・HTTP 200 率 100% だったが、**CPU 時間 p95 は Hyperdrive `17 ms`（10 ms 超過率 `25.0%`、特に `PATCH` は `90%`・p95 `30 ms`）、Neon WS `25 ms`（超過率 `28.8%`）となり、目標の「p95 < 10 ms」を満たせなかった**。
  - 一時的な 10 ms 超過が Cloudflare 側で許容されて 200 を返したに過ぎず、**このままの実装・設定で「Workers Free での安定本番運用可能」と断定してはならない**。
  - 主な CPU 消費要因（コード確認による推定・Step 5 前の最適化候補）:
    1. 毎リクエスト `drizzle(client, { schema })` でリレーション設定を再構築している点（`db.query` 未使用なら `{ schema }` 省略可）
    2. `GET /api/posts` で全件に対して `postsListResponseSchema.parse()`（全行の `new URL()`・正規表現検証）を走らせている点（作品数増加に比例して CPU 増）
    3. `PATCH /api/posts/:id` で 1 リクエスト内に最大 8 SQL ラウンドトリップ＋Zod `.refine()`＋タグソートを実行している点
    4. Cloudflare Workers Free の CPU 10 ms 制限に対する余裕度を確保するため、上記 CPU 削減策の検証（および無料枠限界時の Workers Paid［月額最低 \$5・従量課金の可能性あり］／既存 Node.js フォールバック比較判断）が Go/No-Go 判定前の必須論点となる。

### Step 3（2026-12-09 実施：実 Cloudflare Workers デプロイ実測比較）
> **※ 以下は Cloudflare Workers Free プラン上へデプロイした `logeek-backend-poc`（エッジ: `NRT` / 東京 → Neon Free Singapore, PostgreSQL `16.16`）での実測結果。ローカル `wrangler dev` の結果とは明確に区別して記録する。**

- **デプロイ構成**:
  - Worker 名: `logeek-backend-poc`（`https://logeek-backend-poc.<your-subdomain>.workers.dev`）
  - バンドルサイズ: `683.75 KiB / gzip: 151.83 KiB`、Worker Startup Time: `23 ms`
  - Hyperdrive: `logeek-poc-hd`（ID: `<YOUR_HYPERDRIVE_ID>`、`--caching-disabled`）
  - Hyperdrive 接続方式: リクエスト単位の `pg.Client`（`pg@8.23.1`、`connectionTimeoutMillis` + `query_timeout` 設定、正常・異常・タイムアウトいずれでも `client.end()` をガード付き実行）
  - Secrets: `DATABASE_URL` / `POC_API_TOKEN` を Wrangler Secrets（`secret_text`）として登録済み（ログ・レスポンス非露出）
  - 同一クエリ条件: 1 リクエストごとに `SELECT 1` + `current_database() / server_version` + `db.transaction(txid_current())` + 接続解放
  - CPU 時間計測手段: `wrangler tail --format json` の実トレースイベント（`cpuTime` / `wallTime` / `outcome` / `colo`）

#### 認証・入力バリデーション（項目 10）
- `GET /health`: `200`（`{"ok":true}`）
- `GET /undefined-route`: `404`
- `GET /poc/db/neon-ws`・`GET /poc/db/hyperdrive` 認証なし: `401 UNAUTHORIZED`（`34〜35 ms`、DB 接続なし）
- `GET /poc/db/neon-ws`・`GET /poc/db/hyperdrive` 不正トークン: `403 FORBIDDEN`（`47〜65 ms`、DB 接続なし）
- `timeoutMs` 範囲外（`10`, `99999`）・非数値（`abc`）: ローカル回帰テストにて `400 BAD_REQUEST`（`13〜23 ms`、DB 接続なし）

#### 2 方式の比較実測結果（項目 1〜7）

| 検証項目 | Phase 1: Neon WebSocket Pool | Phase 2: Hyperdrive + `pg.Client`（キャッシュ無効） |
| :--- | :--- | :--- |
| **1. `SELECT 1`** | `200` / `selectOneOk: true` | `200` / `selectOneOk: true` |
| **2. トランザクション (`db.transaction`)** | `200` / `transactionVerified: true` | `200` / `transactionVerified: true` |
| **初回リクエスト** | `1,595 ms`（Neon コールド復帰含む、`wallTime: 1,693 ms`, `cpuTime: 13 ms`） | `472 ms`（Neon ウォーム状態、`wallTime: 483 ms`, `cpuTime: 15 ms`） |
| **3. ウォーム連続 5 回 (`durationMs`)** | `671 / 724 / 630 / 661 / 628 ms`（平均 **`663 ms`**） | `453 / 420 / 445 / 405 / 371 ms`（平均 **`419 ms`**, **-37%**） |
| **3. ウォーム連続 5 回 (`wallTimeMs`)** | `758 / 818 / 712 / 747 / 710 ms`（平均 **`749 ms`**） | `460 / 424 / 449 / 410 / 373 ms`（平均 **`423 ms`**, **-43%**） |
| **3. ウォーム連続 5 回 (`cpuTimeMs`)** | `5 / 5 / 4 / 5 / 4 ms`（平均 **`4.6 ms`**） | `8 / 5 / 6 / 6 / 4 ms`（平均 **`5.8 ms`**） |
| **4. 並行 5 本（全体 / 個別 `durationMs`）** | 全体 **`1,134 ms`** / 各 `696〜931 ms`（平均 `859 ms`）、全件 `200` | 全体 **`535 ms`**（**-53%**） / 各 `373〜450 ms`（平均 `417 ms`）、全件 `200` |
| **4. 並行 5 本 (`cpuTimeMs`)** | `4 / 27 / 39 / 16 / 32 ms`（平均 **`23.6 ms`**, 最大 **`39 ms`**） | `4 / 5 / 5 / 17 / 9 ms`（平均 **`8.0 ms`**, 最大 **`17 ms`**） |
| **5. 異常時解放 (`?simulate=tx-error`)** | `500 SIMULATED_TX_ERROR` / `connectionClosed: true` / `685 ms` (`cpu: 5 ms`) | `500 SIMULATED_TX_ERROR` / `connectionClosed: true` / `451 ms` (`cpu: 5 ms`) |
| **5. タイムアウト解放 (`?timeoutMs=50`)** | `504 DB_TIMEOUT` / `connectionClosed: true` / `50 ms` (`cpu: 5 ms`) | `504 DB_TIMEOUT` / `connectionClosed: true` / `50 ms` (`cpu: 2 ms`) |
| **接続解放率（全件）** | 全件 `connectionClosed: true` / 例外リーク 0 件 | 全件 `connectionClosed: true` / 例外リーク 0 件 |

#### 自動休止・復帰（項目 8：期間完全分離・ポーリングなし）

| 測定フェーズ | アクティブ終了時刻 | 無通信待機時間（ポーリングなし） | 復帰 1 回目（コールド） | 直後の 2 回目（ウォーム） | レイテンシ差分 / ステータス |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **Phase 1（Neon WS Pool 単独）**<br>※Hyperdrive 一度も未呼出 | `14:56:58 JST`<br>(`05:56:58 UTC`) | **7 分 39 秒** | `15:04:37 JST`<br>`200`, `durationMs: 1,403 ms`<br>(`wall: 1,490 ms`, `cpu: 16 ms`) | `200`, `durationMs: 703 ms`<br>(`wall: 795 ms`, `cpu: 7 ms`) | **`+700 ms`** / エラーなし・正常復帰 |
| **Phase 2（Hyperdrive + `pg.Client` 単独）** | `15:05:35 JST`<br>(`06:05:35 UTC`) | **7 分 37 秒** | `15:13:12 JST`<br>`200`, `durationMs: 1,496 ms`<br>(`wall: 1,503 ms`, `cpu: 17 ms`) | `200`, `durationMs: 410 ms`<br>(`wall: 414 ms`, `cpu: 5 ms`) | **`+1,086 ms`** / エラーなし・正常復帰 |

- **確認済み事実**:
  - 両方式とも、約 7 分半の無通信後に初回リクエストで `+700〜1,086 ms` のコールド復帰スパイクが観測され、直後の 2 回目でウォーム水準（`703 ms` / `410 ms`）へ戻った。
  - **Hyperdrive 経由でも 7 分 37 秒アイドル後の初回リクエストが stale connection による `500` エラーを起こさず、`200 OK` で透過的に復帰した**。
  - **Neon Console（Monitoring / Usage）での実目視確認結果（2026-12-09 確認）**:
    - **Hyperdrive 使用後も `Endpoint Inactive`（自動休止）へ遷移することを確認**。
    - **Compute**: `0.21 CU-hours`（Free 上限 `100 CU-hours/月` に対し現時点で十分な余裕あり）
    - **Storage**: `0.03 GB`
    - **History**: `0.01 GB`
    - **Network transfer**: `0 GB`
    - ※ 注意点: Neon Console の Usage は累積値であり、Neon WebSocket Pool と Hyperdrive の接続方式ごとの正確な CU-hours 消費量は分離できていない。また、使用量の画面反映には遅延がある点に留意する。

#### 技術的発見と残課題
1. **レイテンシ・並行耐性は Hyperdrive + `pg.Client` が明確に優位**: キャッシュ無効でもウォーム連続 `-37%`（`wallTime` は `-43%`）、並行 5 本全体 `-53%` の短縮を確認。Neon WS Pool は毎回エッジ→シンガポール間で WSS/TLS/SCRAM ハンドシェイクとクローズ往復が発生するため約 `660〜750 ms` かかる。
2. **Workers Free プランの CPU 時間（10 ms 制限）に関する重要発見**:
   - ウォーム単発リクエストは両方式とも 10 ms 以内（Neon WS Pool: `4〜5 ms`, Hyperdrive: `4〜8 ms`）。
   - 一方、コールド起動・並行 5 本バースト時は `wrangler tail` 上の `cpuTime` が **Neon WS Pool で最大 `39 ms`（5 本中 4 本が 16〜39 ms）**、**Hyperdrive で最大 `17 ms`（5 本中 1 本のみ 17 ms、他 4 本は 4〜9 ms）** を記録した（今回はいずれも `outcome: "ok"` / `200` で完走）。
   - Workers Free の公式 CPU 上限は `10 ms`（超過時は Error 1102 / `exceededCpu`）であり、Step 4 で実テーブルの CRUD・Zod バリデーション・タグ結合クエリを載せた際に 10 ms を安定して下回るか（特に並行バースト時）を重点確認する必要がある。
3. **CU-hours（項目 9）の方式別分離**: Neon Console 上で Hyperdrive 使用後の `Endpoint Inactive` 遷移および累積 `0.21 CU-hours`（無料枠 100 CU-hours に対し十分な余裕）を確認済み。ただし Usage は累積値・遅延反映のため方式別分離は未確定であり、Step 4/5 の負荷検証でも継続監視する。

### Step 3（2026-12-09 実施：Hyperdrive バインディング設定 & ローカル直接接続検証）
> **※ 以下は「ローカル直接接続（`wrangler dev` エミュレーション）」の結果であり、上記の実 Cloudflare Workers デプロイ実測結果とは区別して記録する。**

- **Hyperdrive リソース**: `logeek-poc-hd`（ID: `<YOUR_HYPERDRIVE_ID>`、`--caching-disabled` で作成済み）
- **設定・ビルド確認**:
  - `wrangler.jsonc` へ `HYPERDRIVE` バインディング追加（`localConnectionString` は記載せず環境変数運用）
  - `wrangler types` で `HYPERDRIVE: Hyperdrive` が自動生成、`tsc --noEmit` エラー 0 件
  - `wrangler deploy --dry-run`: `679.77 KiB / gzip: 151.02 KiB`
- **ローカル直接接続（`wrangler dev` + `pg@8.23.1` → Neon）での実測結果と重要な発見**:

| 検証項目 | 環境 / 経路 | HTTP | 結果 | 計測時間 | `poolEnded` |
| :--- | :--- | :---: | :--- | :--- | :---: |
| `GET /poc/db/hyperdrive` → Neon | ローカル直接 TCP:5432 | `504` | `DB_TIMEOUT`（タイムアウト処理・解放は正常） | `10,006〜10,076 ms` | 全件 `true` |
| `GET /poc/db/hyperdrive?timeoutMs=5` | ローカル直接 TCP:5432 | `504` | `DB_TIMEOUT` | `21 ms` | `true` |
| 接続失敗（到達不能ホスト＋ダミー秘匿値） | ローカル直接 | `500` | `DB_CONNECTION_ERROR`（本文・stderr 機密非露出） | `48 ms` | `true` |
| Step 2 回帰（`GET /poc/db/neon-ws` → Neon） | ローカル WSS:443 | `200` | `selectOneOk: true`, `transactionVerified: true` | `850 ms` | `true` |

- **タイムアウト原因の切り分け結果（確認済み事実）**:
  - Neon ホストへの直接 TCP 疎通を計測したところ、**ポート `5432` はタイムアウト（`3,037 ms`）**、**ポート `443` は疎通成功（`103 ms`）** であった。
  - Node.js 単体の `pg.Client` でも Neon:5432 への接続は `5,007 ms` タイムアウト（`channel_binding` 除去後も `5,012 ms` タイムアウト）。
  - **設計・運用上の知見**:
    1. 現在のネットワーク環境では外部 TCP ポート `5432` への接続が失敗する事実を確認したため、ローカル `wrangler dev` の Hyperdrive 直接接続エミュレーションや `drizzle-kit migrate`（TCP 5432）では Neon へ直接到達できない。
    2. 一方、**Neon WebSocket Pool（`@neondatabase/serverless`）はポート `443`（WSS）を使うため、同じネットワーク環境でもローカルから Neon へそのまま接続できる**。
    3. **実 Hyperdrive 経由の接続**は Cloudflare エッジから Neon:5432 へ接続するため、クライアント側ネットワークでの TCP:5432 失敗に影響されない。実 Hyperdrive の疎通・レイテンシ・Neon 自動休止影響は Cloudflare 上へのデプロイ後に実測する。

### Step 2（2026-12-09 実施：Neon WebSocket Pool 接続基盤検証・マイグレーション未実施）
- **依存関係互換性**: 既存バックエンドと同一バージョンの **`drizzle-orm@0.39.3`** ＋ `@neondatabase/serverless@1.2.2` で型チェック（`tsc --noEmit`）・Workers バンドル（`nodejs_compat` 不要）・実接続・`db.transaction()` すべて正常動作を確認（`drizzle-orm` のアップグレード不要）
- **接続先**: Neon Free（Singapore リージョン、PostgreSQL `16.16`、`neondb`）
- **検証結果サマリー（1 リクエストあたり `SELECT 1` + メタ情報 + `db.transaction(txid_current)` + `pool.end()`）**:

| 検証項目 | HTTP | 結果 | 計測時間（`durationMs` / クライアント） | `poolEnded` |
| :--- | :---: | :---: | :--- | :---: |
| 初回接続（コールドスタート復帰含む） | 200 | `selectOneOk: true`, `transactionVerified: true` | `2,967 ms` / `2,981 ms` | `true` |
| 連続リクエスト（5 回直列） | 200 × 5 | 全件成功 | `900 / 805 / 795 / 992 / 793 ms`（平均 `857 ms`） | 全件 `true` |
| 並行リクエスト（5 本同時） | 200 × 5 | 全件成功（ソケット衝突・I/O エラーなし） | 各 `763〜791 ms` / 全体 `829 ms` | 全件 `true` |
| 異常時の Pool 解放（`?simulate=tx-error`） | 500 | `SIMULATED_TX_ERROR`（ロールバック＋解放） | `788 ms` / `796 ms` | `true` |
| タイムアウト処理（`?timeoutMs=5`） | 504 | `DB_TIMEOUT`（タイムアウト＋解放） | `169 ms` / `212 ms` | `true` |
| 接続設定不足（`DATABASE_URL` 空） | 500 | `CONFIG_ERROR` | `0 ms` / `33 ms` | — |
| 接続失敗（到達不能ホスト＋ダミー秘匿値） | 500 | `DB_CONNECTION_ERROR`（本文・stderr とも機密非露出） | `261 ms` / `340 ms` | `true` |

- **得られた知見**:
  - Neon の自動休止からの初回復帰＋日本→シンガポール往復は約 **3.0 秒** かかるため、Discord HTTP Interaction では DB アクセス前に即時エフェメラル保留（`type: 5, flags: 64`）を返す設計が必須であることを実測で裏付けた。
  - ウォーム状態でもリクエスト毎の WebSocket ハンドシェイク＋複数 SQL RTT により約 800 ms かかるため、Step 3 の Hyperdrive 比較でレイテンシ差と Neon 自動休止への影響を評価する。

### Step 1（2026-12-09 実施）
- **実行環境**: Windows / Node.js `v24.22.1` / pnpm `9.15.0` / Wrangler `4.172.1` / Hono `4.13.24` / TypeScript `5.9.3`
- **依存関係独立性**: `poc/cloudflare-backend/pnpm-lock.yaml` のみ生成され、ルート `pnpm-lock.yaml` および `apps/`・`packages/` に変更なし
- **型定義・型チェック**: `wrangler types` で `worker-configuration.d.ts` を生成し、`tsc --noEmit` がエラー 0 件で成功
- **ローカル起動 (`wrangler dev`)**:
  - 初回、`<user-home>\OneDrive\デスクトップ\...` のような日本語パス配下で `workerd/util/sqlite.c++: SQLITE_CANTOPEN` が発生（**実地検証での重要発見**）
  - `--persist-to "$env:TEMP\logeek-poc-wrangler-state"` を指定することで正常起動を確認
- **HTTP 応答確認**:
  - `GET /health` → `HTTP/1.1 200 OK` / `{"ok":true}`
  - `GET /undefined-route` → `HTTP/1.1 404 Not Found` / `{"error":{"code":"NOT_FOUND","message":"指定されたリソースが見つかりません"}}`
