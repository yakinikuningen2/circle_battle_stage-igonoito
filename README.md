# LoGeek 技術アーカイブ＆リアルタイムSNSギャラリー

LoGeek Gallery は、サークル生が Discord から登録した作品を、公開 Web サイトで紹介する技術アーカイブです。まず Discord Bot、API、データベース、Web 画面をつなぐ MVP を開発し、その後リアルタイム更新や技術ノードグラフを追加します。

## MVP の目標

サークル生限定の Discord チャンネルで `/register` を実行すると作品が登録され、公開 Web サイトをリロードすると作品カードが一覧に表示される状態を目指します。

```text
Discord Bot → Hono API → PostgreSQL → Next.js 一覧画面
```

現在は開発初期段階です。フロントエンドの初期画面、バックエンドのヘルスチェック（`GET /health`）、Discord Bot の起動・権限チェック基盤があります。作品の登録・一覧表示は今後実装します。

## MVP のスコープ

| 領域 | MVP で実装する機能 | MVP 後に追加する機能 |
| :--- | :--- | :--- |
| Discord Bot | 限定チャンネルの権限チェック、`/register` と入力モーダル、登録 API の呼び出しと結果返信 | `/edit`、URL 差し替え、削除、ステータス切り替え |
| バックエンド・DB | 共通 Zod スキーマ、DB テーブル、内部認証付き `POST /api/posts`、`GET /api/posts`、CORS、Railway への初期デプロイ | SSE 配信、GitHub・OGP 解析、`GET /api/graph`、更新・削除 API |
| フロントエンド | 作品カード一覧、タイトル・コメント・ステータス・手動タグ・外部リンク、シンプルなレイアウト | `/graph`、アニメーション、リロードなしの更新、タグ検索、詳細モーダル |

`/register` の入力項目は、タイトル、URL、一言コメント、ステータス、手動タグを予定しています。

## 技術スタック

| 領域 | 技術 | 用途 |
| :--- | :--- | :--- |
| 言語・パッケージ管理 | TypeScript、Node.js、pnpm Workspaces | モノレポと共通型の管理 |
| フロントエンド | Next.js（App Router）、Tailwind CSS、shadcn/ui | 作品一覧と UI |
| バックエンド | Hono、PostgreSQL、Drizzle ORM、Zod | API、データ保存、入力検証 |
| Discord Bot | discord.js | コマンド、モーダル、権限チェック |
| インフラ | Railway | Bot、API、PostgreSQL の運用を予定 |
| テスト・CI | Vitest、Playwright、GitHub Actions | テストと CI を予定。初期は PR 時の型チェックを中心に運用 |
| MVP 後の機能 | SSE、Octokit、Cheerio、react-force-graph-2d、Motion | リアルタイム更新、外部データ解析、グラフと演出を予定 |

上記には採用予定の技術を含みます。現時点ですべての機能や依存パッケージが実装済みではありません。

## リポジトリ構成

```text
apps/
├── frontend/       # Next.js の画面
├── backend/        # Hono API・DB 関連
└── bot/            # Discord Bot
docs/
└── database/
    └── er-diagram.md  # DB スキーマ・ER 図・冪等性・マイグレーション運用仕様
packages/
└── shared/         # 共通スキーマ・型定義
.github/            # GitHub 関連の設定
.gitattributes      # マイグレーション SQL の改行コード（LF）統一設定
.env.example        # 環境変数の例
CONTRIBUTING.md     # 開発ルール
project.md          # プロジェクトガイド
```

## セットアップ

Node.js 22.13.0 以上の 22 系、または 24 系と Corepack を用意してください。Node.js は 22 系の最新パッチ版を推奨します。パッケージマネージャーには pnpm 9.15.0 を使用します。

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
```

`apps/frontend/.env.local` を作成し、次の設定を追加してください。ファイルがすでにある場合は、このキーを更新してください。

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:8787
```

開発中にこの設定を変更した場合はフロントエンドを再起動してください。本番用の値はフロントエンドのビルド前に設定してください。

`.env.example` を参考に、必要な環境変数を設定してください。環境変数の設定先や読み込み方法は各機能の実装に合わせて整備します。`.env` やトークンなどの機密情報はコミットしないでください。

Discord Bot の起動には `DISCORD_TOKEN`、`DISCORD_CLIENT_ID`、`DISCORD_GUILD_ID`、`DISCORD_ALLOWED_CHANNEL_ID`、`BACKEND_API_URL`、`INTERNAL_API_SECRET` を実行環境に設定してください。`DISCORD_ALLOWED_ROLE_ID` を設定すると、許可チャンネルでそのロールを持つメンバーに実行を限定します。リポジトリルートの `.env` を使ってローカル起動する場合は、`pnpm --filter @logeek/bot exec tsx --env-file=../../.env src/index.ts` を実行してください。

バックエンドの起動には `DATABASE_URL` を設定してください（`pnpm --filter @logeek/backend dev` や `pnpm dev` 実行時は、リポジトリルートの `.env` が存在すれば自動で読み込みます）。マイグレーション（`pnpm --filter @logeek/backend db:migrate`）を実行する際は、あらかじめ `DATABASE_URL` を環境変数に設定して実行してください。

```bash
# 全ワークスペースを開発モードで起動
pnpm dev

# 個別に起動
pnpm --filter @logeek/frontend dev
pnpm --filter @logeek/backend dev
pnpm --filter @logeek/bot dev

# 型チェックとビルド
pnpm typecheck
pnpm build
```

フロントエンドは通常 `http://localhost:3000`、バックエンドは既定で `http://localhost:8787` で起動します。バックエンドのポートは `PORT` で変更できます。

### バックエンド（Cloudflare Workers）の型生成・ビルド・ローカル起動

`apps/backend` は既存の Node.js エントリ（`src/index.ts`）を維持したまま、Cloudflare Workers 用エントリ（`src/worker.ts`）と `wrangler.jsonc` を備えています。`wrangler.jsonc` ではトップレベルに本番用 Hyperdrive（`logeek-backend-prod-hd`）、`env.staging` に検証用 Hyperdrive（`logeek-backend-staging-hd`）の ID を設定しており、ローカルでの型生成・ドライランビルドもそのまま実行可能です。

```bash
# 1. Workers 用ランタイム型定義（worker-configuration.d.ts、Git 管理対象外）を生成
pnpm --filter @logeek/backend run cf-typegen

# 2. Workers バンドルのドライランビルド（クラウドリソース操作・デプロイなし）
pnpm --filter @logeek/backend run build:worker

# 3. ローカルでの Workers 開発起動
#    ※ apps/backend/.dev.vars.example を参考に apps/backend/.dev.vars を設定してください
#    ※ /health 等の起動確認でも Hyperdrive ローカル接続文字列（ダミー値可）の設定が必要です
#       CRUD を試す段階では接続先のローカル PostgreSQL 等を起動し、その接続文字列を指定してください
# bash / zsh の場合:
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="postgresql://user:password@127.0.0.1:5432/logeek"
pnpm --filter @logeek/backend run dev:worker
```

PowerShell の場合は、起動前に次のように設定します：

```powershell
$env:CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgresql://user:password@127.0.0.1:5432/logeek"
pnpm --filter @logeek/backend run dev:worker
```

- 接続文字列や機密情報は `wrangler.jsonc` に記載せず、上記のシェル環境変数または Git 管理対象外の `apps/backend/.dev.vars` で管理してください。
- Windows でリポジトリパスに日本語を含む場合、`workerd` のローカル状態保存先でエラーになることがあるため、`pnpm --filter @logeek/backend exec wrangler dev --persist-to "$env:TEMP\logeek-backend-wrangler-state"` のように ASCII パスを指定して起動してください。
- Workers 実行時は `c.env` のみを参照し、`INTERNAL_API_SECRET` 未設定時は `process.env` へフォールバックせず書き込み API を拒否します。

#### Workers Secrets 管理・引き継ぎ手順（#49）

Backend Worker（`apps/backend`）では以下の Secrets を `wrangler secret` で管理し、Staging（`--env staging`）と Production で完全に分離します。

| Secret 名 | 用途 | 必須性 | 最小権限・運用上の注意 |
| :--- | :--- | :---: | :--- |
| `CORS_ORIGIN` | 許可するフロントエンドオリジン | 必須 | 環境別の公開オリジンのみ指定（`*` 不可） |
| `INTERNAL_API_SECRET` | Bot Service Binding / 書き込み API 内部認証 | 必須 | Bot Worker と同一のランダム値。Staging / Production で別値を設定 |
| `GITHUB_TOKEN` | GitHub 公開リポジトリ技術タグ抽出（#76 / #77）のレート制限緩和 | 任意（推奨） | **必ず `Public Repositories (read-only)` のみの Fine-grained PAT** を使用し、非公開リポジトリ権限は付与しない |

```bash
# 設定状況の確認（値自体は取得・出力しない）
pnpm --filter @logeek/backend exec wrangler secret list --env staging

# Secret の登録・ローテーション（対話入力、コマンド履歴やログへ値を残さない）
pnpm --filter @logeek/backend exec wrangler secret put GITHUB_TOKEN --env staging
```

- Production への `wrangler secret put` / `wrangler deploy` は事前の明示承認を得てから `--env ""`（トップレベル環境）を対象に実施してください。
- 担当交代・引き継ぎ時は、個人アカウントに紐づく PAT をそのまま共有せず、新しい最小権限の Fine-grained PAT を発行して `wrangler secret put` でローテーションしてください。

### データベース・ER 図・マイグレーション手順

全テーブル・制約（PK / FK / UNIQUE / CHECK）・インデックスおよび `POST /api/posts` の冪等性仕様は **[データベース ER 図 (docs/database/er-diagram.md)](./docs/database/er-diagram.md)** を参照してください。

- **ローカル PostgreSQL / TCP:5432 が疎通する環境**（従来手順）:
  ```bash
  # DATABASE_URL を環境変数へ設定してから実行
  pnpm --filter @logeek/backend db:migrate
  ```
- **Neon 向け WSS（TCP:443）マイグレーション**（TCP:5432 が遮断されるネットワーク環境でも実行可能。既存 `drizzle-kit migrate` と同一の `apps/backend/drizzle/` および `drizzle.__drizzle_migrations` を共有）:
  - 誤適用を防ぐため、暗黙的にルート `.env` や `.dev.vars` は読み込まず、実行時シェルの環境変数または `--env-file <path>` で明示指定した設定のみを使用します。
  - `DATABASE_URL` には Neon の **Direct 接続**（`-pooler.` を含まないホスト）を指定し、`MIGRATION_EXPECTED_DB_HOST` に完全ホスト名を明示設定してください。
  - **事前確認（非破壊・DDL 無実行）**:
    ```bash
    # 環境変数ファイル（Git 管理外）を指定して直接実行する例
    node apps/backend/scripts/migrate-ws.mjs --check --env-file apps/backend/.env.staging-migration.local

    # または実行時シェル環境変数で指定する例（bash / zsh）
    MIGRATION_EXPECTED_DB_HOST="ep-xxxx.ap-southeast-1.aws.neon.tech" \
    DATABASE_URL="postgresql://<migration-role>:<password>@ep-xxxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require" \
    node apps/backend/scripts/migrate-ws.mjs --check
    ```
  - **Staging 適用**（`MIGRATION_TARGET_ENV=staging` を必須化。**本番 DB 構築後は Staging 適用時であっても `MIGRATION_PRODUCTION_DB_HOST` の指定を必須運用**とし、本番ホストへの誤適用を物理ブロックする）:
    ```bash
    # 環境変数ファイル（Git 管理外）を指定して直接実行する例
    node apps/backend/scripts/migrate-ws.mjs --env-file apps/backend/.env.staging-migration.local

    # または実行時シェル環境変数で指定する例（bash / zsh）
    MIGRATION_TARGET_ENV="staging" \
    MIGRATION_EXPECTED_DB_HOST="<staging-neon-direct-host>" \
    MIGRATION_PRODUCTION_DB_HOST="<production-neon-direct-host>" \
    DATABASE_URL="<staging-migration-role-direct-url>" \
    node apps/backend/scripts/migrate-ws.mjs
    ```
  - **Production 適用**（`MIGRATION_TARGET_ENV=production`、`MIGRATION_PRODUCTION_DB_HOST` の必須指定および一致確認、`--confirm-production` フラグのすべてが必須。事前に `--check` の結果を確認すること）:
    ```bash
    # 環境変数ファイル（Git 管理外）を指定して直接実行する例
    node apps/backend/scripts/migrate-ws.mjs --env-file apps/backend/.env.production-migration.local --confirm-production

    # または実行時シェル環境変数で指定する例（bash / zsh）
    MIGRATION_TARGET_ENV="production" \
    MIGRATION_EXPECTED_DB_HOST="<production-neon-direct-host>" \
    MIGRATION_PRODUCTION_DB_HOST="<production-neon-direct-host>" \
    DATABASE_URL="<production-migration-role-direct-url>" \
    node apps/backend/scripts/migrate-ws.mjs --confirm-production
    ```
  - ※ `pnpm run` 経由で `--env-file` や `--confirm-production` 等の引数を渡すと、pnpm の `--` 転送仕様や Node.js 24 の組み込み `--env-file` オプションと衝突するため、上記の `node apps/backend/scripts/migrate-ws.mjs` による直接実行を推奨します。
- **マイグレーション運用上の注意事項**:
  - **本番・検証環境の認証情報の完全分離**: Neon プロジェクト・接続文字列・ロールパスワード・環境変数ファイル・Hyperdrive リソース・Worker Secrets は Staging と Production で完全に分離し、同一ファイルや同一保管設定へ混在させないでください。
  - **本番構築後の `MIGRATION_PRODUCTION_DB_HOST` 必須運用**: 本番 Neon DB の構築後は、Staging / Production いずれのマイグレーション適用時でも `MIGRATION_PRODUCTION_DB_HOST` を必ず指定し、接続先の自己申告だけに依存しない保護を維持してください。
  - **改行コード（LF）統一とハッシュ不一致**: `.gitattributes` により `apps/backend/drizzle/*.sql` は全 OS で LF に統一されます。適用済み DB とのハッシュ不一致が検知された場合でも、**`drizzle.__drizzle_migrations` の履歴を直接書き換えることは禁止**です。
  - **ロールバック対象外の範囲**: Drizzle の管理スキーマ（`drizzle`）および管理テーブル（`drizzle.__drizzle_migrations`）の作成はトランザクション外で実行されるため、初回 SQL 本文の途中失敗で業務テーブルがロールバックされても空の管理スキーマ・管理テーブルは残ります。
  - **DB ロールの分離**: Neon（Staging / Production）では、DDL を実行するマイグレーション専用ロール（Direct WSS 接続用）と、業務 4 テーブルへの DML（`SELECT` / `INSERT` / `UPDATE` / `DELETE`）のみを持つアプリケーション専用ロール（Hyperdrive 接続用）を分離して運用します。

## チーム体制

| 担当 | 役割 | 主な担当範囲 |
| :--- | :--- | :--- |
| メンバー A | フロントエンド | `apps/frontend/`、作品一覧。MVP 後は SSE 受信とグラフ・演出 |
| メンバー B | Bot・書き込み系 | `apps/bot/`、登録 API、内部認証。MVP 後は編集・削除とイベント通知 |
| メンバー C | コアバック・DB・基盤 | 共通スキーマ、DB・マイグレーション、一覧 API、Railway。MVP 後は解析・SSE 配信基盤 |

## MVP の初期タスク案

以下の番号は計画上の識別子であり、実際の GitHub Issue 番号とは限りません。

- **共通基盤**
  - 1. pnpm Workspaces の初期セットアップと環境変数・開発ルールの整備
  - 2. `packages/shared` に投稿用 Zod スキーマと共通型を作成
- **メンバー A：フロントエンド**
  - 3. トップページと作品カードを作成し、ダミーデータを表示
  - 4. `GET /api/posts` と連携して作品一覧を表示
  - 5. ステータスバッジと作品 URL へのリンクを実装
- **メンバー B：Bot・書き込み系**
  - 6. 内部認証・入力検証・DB 保存を含む `POST /api/posts` を実装
  - 7. Bot の起動処理と限定チャンネルの権限チェックを実装
  - 8. `/register` と入力モーダルを作成し、登録 API に送信
- **メンバー C：DB・読み込み系・基盤**
  - 9. 投稿・タグ・中間テーブルのスキーマとマイグレーションを作成
  - 10. タグを含む作品一覧を新しい順に返す `GET /api/posts` と CORS を実装
  - 11. Railway に PostgreSQL・API・Bot の実行環境を構築し、疎通を確認

## 開発ロードマップ

1. **MVP**：Discord の `/register` から DB 保存、Web 一覧表示までを接続する。
2. **リアルタイム・編集**：SSE による自動更新と `/edit` による編集・削除を追加する。
3. **技術解析・グラフ**：GitHub・OGP 解析、最新 50 件とランダム 50 件の抽出、`/graph` を実装する。
4. **改善・仕上げ**：テストプレイで見つけた課題を Issue 化し、UI、エラー処理、デモ用データなどを整える。

## 開発への参加

Issue、ブランチ、PR の進め方やコーディング規則は [CONTRIBUTING.md](./CONTRIBUTING.md) を参照してください。プロジェクトの目標と役割分担は [project.md](./project.md) にもまとめています。
