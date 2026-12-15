# データベース ER 図・スキーマ仕様

本ドキュメントは、以下の実装を唯一の正（Single Source of Truth）として整理した LoGeek Gallery の PostgreSQL データベース設計仕様です。

- Drizzle スキーマ: [`apps/backend/src/db/schema.ts`](../../apps/backend/src/db/schema.ts)
- マイグレーション SQL:
  - [`apps/backend/drizzle/0000_sad_joystick.sql`](../../apps/backend/drizzle/0000_sad_joystick.sql)
  - [`apps/backend/drizzle/0001_add_post_idempotency_keys.sql`](../../apps/backend/drizzle/0001_add_post_idempotency_keys.sql)
  - [`apps/backend/drizzle/0002_add_post_tags_source.sql`](../../apps/backend/drizzle/0002_add_post_tags_source.sql)
  - [`apps/backend/drizzle/0003_add_authors.sql`](../../apps/backend/drizzle/0003_add_authors.sql)
  - [`apps/backend/drizzle/0004_shorten_author_display_name.sql`](../../apps/backend/drizzle/0004_shorten_author_display_name.sql)
  - [`apps/backend/drizzle/0005_update_author_display_and_x_username_lengths.sql`](../../apps/backend/drizzle/0005_update_author_display_and_x_username_lengths.sql)

---

## 1. ER 図（Mermaid `erDiagram`）

> ※ Mermaid `erDiagram` 構文の互換性のため、図内の日時型は `timestamptz` と記載しています。PostgreSQL 上の正式型は `timestamp with time zone` です。

```mermaid
erDiagram
  posts {
    uuid id PK "NOT NULL, DEFAULT gen_random_uuid()"
    varchar(100) title "NOT NULL"
    text url "NOT NULL"
    text comment "NOT NULL, DEFAULT ''"
    post_status status "NOT NULL, DEFAULT 'wip' (ENUM: wip | published)"
    text ogp_image_url "NULL"
    varchar(64) author_discord_id "NOT NULL (非公開・API非露出)"
    integer tag_version "NOT NULL, DEFAULT 1 (タグ編集競合検出用・非露出)"
    timestamptz created_at "NOT NULL, DEFAULT now()"
    timestamptz updated_at "NOT NULL, DEFAULT now()"
  }

  tags {
    uuid id PK "NOT NULL, DEFAULT gen_random_uuid()"
    varchar(30) name UK "NOT NULL, UNIQUE (tags_name_unique)"
    timestamptz created_at "NOT NULL, DEFAULT now()"
  }

  post_tags {
    uuid post_id PK,FK "NOT NULL, FK -> posts.id (ON DELETE CASCADE)"
    uuid tag_id PK,FK "NOT NULL, FK -> tags.id (ON DELETE CASCADE)"
    varchar(16) source "NOT NULL, DEFAULT 'manual' (CHECK: 'manual' | 'auto')"
  }

  post_idempotency_keys {
    varchar(128) key PK "NOT NULL (Idempotency-Key / Discord Interaction ID)"
    varchar(64) request_hash "NOT NULL (SHA-256 hex)"
    uuid post_id FK,UK "NULL, UNIQUE, FK -> posts.id (ON DELETE SET NULL)"
    jsonb response_payload "NULL (post_id非NULL時はJSONオブジェクト必須: CHECK)"
    timestamptz created_at "NOT NULL, DEFAULT now()"
    timestamptz expires_at "NOT NULL (作成から24時間後)"
  }

  authors {
    uuid id PK "NOT NULL, DEFAULT gen_random_uuid() (公開用作者ID)"
    varchar(64) discord_user_id UK "NOT NULL, UNIQUE (非公開・API/URL非露出)"
    varchar(50) display_name "NOT NULL"
    varchar(39) github_username "NULL (自己申告・リンクはhttps://github.com/から組立)"
    varchar(30) x_username "NULL (自己申告・リンクはhttps://x.com/から組立)"
    timestamptz created_at "NOT NULL, DEFAULT now()"
    timestamptz updated_at "NOT NULL, DEFAULT now()"
  }

  posts ||--o{ post_tags : "has (ON DELETE CASCADE)"
  tags ||--o{ post_tags : "tagged by (ON DELETE CASCADE)"
  posts |o--o| post_idempotency_keys : "created via (ON DELETE SET NULL)"
  authors |o..o{ posts : "linked via discord_user_id = author_discord_id (任意・FKなし)"
```

### カーディナリティ解説

- **`posts ||--o{ post_tags`**: 1 件の作品は 0 件以上の `post_tags` を持ち、`post_tags` は必ず 1 件の `posts` を参照する（作品削除時は `ON DELETE CASCADE`）。
- **`tags ||--o{ post_tags`**: 1 件のタグは 0 件以上の `post_tags` に参照され、`post_tags` は必ず 1 件の `tags` を参照する（タグ削除時は `ON DELETE CASCADE`）。
- **`posts |o--o| post_idempotency_keys`**:
  - 1 件の `posts` に対して `post_idempotency_keys` は 0 件（キーなしの Node.js Bot 経路等）または 1 件（`post_id` の `UNIQUE` 制約により最大 1 件）。
  - 1 件の `post_idempotency_keys` に対して `posts` は 1 件（登録完了後）または 0 件（予約中または作品削除後の `ON DELETE SET NULL`）。PostgreSQL の `UNIQUE` は `NULLS DISTINCT` のため、複数作品の削除後に `post_id = NULL` が複数行存在しても制約違反にならない。
- **`authors |o..o{ posts`（論理関連・FK なし）**:
  - プロフィール登録は任意であり、未登録者も従来どおり `/register`・`/edit` を利用できるため `posts.author_discord_id` に外部キー制約は張らない。
  - `authors.discord_user_id = posts.author_discord_id` により、プロフィール登録前後の本人の作品が同じ公開 ID（`authors.id`）に紐づき、同じ `display_name` を持つ別ユーザーの作品とは混ざらない。

---

## 2. Enum 定義

| スキーマ | Enum 名 | 許可値 | 用途 |
| :--- | :--- | :--- | :--- |
| `public` | `post_status` | `'wip'`, `'published'` | 作品の公開ステータス（`@logeek/shared` の `POST_STATUSES` と一致） |

---

## 3. テーブル別カラム定義

### 3.1 `public.posts`（作品）

| カラム名 | PostgreSQL 型 | NULL 許容 | デフォルト値 | 制約 | 説明 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `id` | `uuid` | NOT NULL | `gen_random_uuid()` | `PRIMARY KEY` | 作品 ID（UUID v4） |
| `title` | `varchar(100)` | NOT NULL | なし | — | 作品タイトル（1〜100 文字は API 検証） |
| `url` | `text` | NOT NULL | なし | — | 作品 URL（`http://` / `https://` のみ API 許可） |
| `comment` | `text` | NOT NULL | `''` | — | 一言コメント（最大 500 文字は API 検証） |
| `status` | `post_status` | NOT NULL | `'wip'` | — | 公開ステータス（`'wip'` / `'published'`） |
| `ogp_image_url` | `text` | NULL | なし | — | OGP 画像 URL（任意） |
| `author_discord_id` | `varchar(64)` | NOT NULL | なし | — | 投稿者の Discord ID（所有者検証用・**外部 API レスポンス非露出**） |
| `tag_version` | `integer` | NOT NULL | `1` | — | タグ編集・URL変更の競合検出用バージョン（**外部 API レスポンス非露出**） |
| `created_at` | `timestamp with time zone` | NOT NULL | `now()` | — | 作成日時（UTC） |
| `updated_at` | `timestamp with time zone` | NOT NULL | `now()` | — | 更新日時（UTC） |

### 3.2 `public.tags`（タグマスタ）

| カラム名 | PostgreSQL 型 | NULL 許容 | デフォルト値 | 制約 | 説明 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `id` | `uuid` | NOT NULL | `gen_random_uuid()` | `PRIMARY KEY` | タグ ID（UUID v4） |
| `name` | `varchar(30)` | NOT NULL | なし | `UNIQUE` (`tags_name_unique`) | タグ名（1〜30 文字は API 検証） |
| `created_at` | `timestamp with time zone` | NOT NULL | `now()` | — | 作成日時（UTC） |

### 3.3 `public.post_tags`（作品×タグ中間テーブル）

| カラム名 | PostgreSQL 型 | NULL 許容 | デフォルト値 | 制約 | 説明 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `post_id` | `uuid` | NOT NULL | なし | 複合 `PRIMARY KEY`, `FK -> posts(id) ON DELETE CASCADE` | 作品 ID |
| `tag_id` | `uuid` | NOT NULL | なし | 複合 `PRIMARY KEY`, `FK -> tags(id) ON DELETE CASCADE` | タグ ID |
| `source` | `varchar(16)` | NOT NULL | `'manual'` | `CHECK (source IN ('manual', 'auto'))` | タグ付与元区分（`'manual'` 手動 / `'auto'` URL自動抽出） |

### 3.4 `public.post_idempotency_keys`（登録 API 冪等性管理）

| カラム名 | PostgreSQL 型 | NULL 許容 | デフォルト値 | 制約 | 説明 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `key` | `varchar(128)` | NOT NULL | なし | `PRIMARY KEY` | `Idempotency-Key`（Discord Interaction ID 等。1〜128 文字の半角印字可能 ASCII は API 検証） |
| `request_hash` | `varchar(64)` | NOT NULL | なし | — | 正規化済み `CreatePostInput` 全 6 項目（`authorDiscordId` 含む）の SHA-256 小文字 hex |
| `post_id` | `uuid` | NULL | なし | `UNIQUE`, `FK -> posts(id) ON DELETE SET NULL`, `CHECK` | 登録された作品 ID。予約中および作品削除後は `NULL` |
| `response_payload` | `jsonb` | NULL | なし | `CHECK` | 初回成功時の `PostResponse` JSON オブジェクト。`post_id` が非 NULL のとき SQL `NULL`・JSONB `'null'`・非オブジェクトを `CHECK` 制約で拒否 |
| `created_at` | `timestamp with time zone` | NOT NULL | `now()` | — | 作成日時（UTC） |
| `expires_at` | `timestamp with time zone` | NOT NULL | なし | — | 保持期限（作成から 24 時間後をアプリ側で明示設定） |

### 3.5 `public.authors`（作者プロフィール）

| カラム名 | PostgreSQL 型 | NULL 許容 | デフォルト値 | 制約 | 説明 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `id` | `uuid` | NOT NULL | `gen_random_uuid()` | `PRIMARY KEY` | 公開用作者 ID（UUID v4。表示名や SNS 名を変更しても不変） |
| `discord_user_id` | `varchar(64)` | NOT NULL | なし | `UNIQUE` (`authors_discord_user_id_unique`) | Discord ユーザー ID（1 人 1 件保証・`posts.author_discord_id` と紐づけ・**外部 API / URL 非露出**） |
| `display_name` | `varchar(50)` | NOT NULL | なし | — | LoGeek 上の表示名（1〜50 文字は API 検証） |
| `github_username` | `varchar(39)` | NULL | なし | — | GitHub ユーザー名（任意・未設定時 `NULL`） |
| `x_username` | `varchar(30)` | NULL | なし | — | X（旧 Twitter）ユーザー名（任意・未設定時 `NULL`） |
| `created_at` | `timestamp with time zone` | NOT NULL | `now()` | — | 作成日時（UTC） |
| `updated_at` | `timestamp with time zone` | NOT NULL | `now()` | — | 更新日時（UTC） |

---

## 4. 制約・インデックス一覧

### 4.1 外部キー制約

| 制約名 | 参照元 | 参照先 | `ON DELETE` | `ON UPDATE` | 意図 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `post_tags_post_id_posts_id_fk` | `post_tags(post_id)` | `posts(id)` | `CASCADE` | `NO ACTION` | 作品削除時に紐付けを自動削除 |
| `post_tags_tag_id_tags_id_fk` | `post_tags(tag_id)` | `tags(id)` | `CASCADE` | `NO ACTION` | タグ削除時に紐付けを自動削除 |
| `post_idempotency_keys_post_id_posts_id_fk` | `post_idempotency_keys(post_id)` | `posts(id)` | `SET NULL` | `NO ACTION` | 作品削除後も冪等性キーを保持し、遅延リトライによる作品復活を防止 |

### 4.2 CHECK 制約

| 制約名 | 対象テーブル | 条件式 | 意図 |
| :--- | :--- | :--- | :--- |
| `post_idempotency_keys_post_id_payload_check` | `post_idempotency_keys` | `"post_id" IS NULL OR ("response_payload" IS NOT NULL AND jsonb_typeof("response_payload") = 'object')` | `post_id` 存在時に SQL `NULL`・JSONB `'null'::jsonb`・非オブジェクト（配列／スカラー）の保存を物理拒否しつつ、予約時（`NULL`/`NULL`）・完了時（UUID/JSON オブジェクト）・削除後（`NULL`/JSON オブジェクト）の 3 状態を許可 |
| `post_tags_source_check` | `post_tags` | `"source" IN ('manual', 'auto')` | タグ付与元区分が `'manual'` または `'auto'` であることを保証し、URL 変更時に旧自動抽出タグのみを安全に差し替える |

### 4.3 主キー・一意制約・インデックス

| テーブル | 名称 | 種別 | カラム | 用途 |
| :--- | :--- | :--- | :--- | :--- |
| `posts` | `posts_pkey` | PRIMARY KEY | `id` | 主キー検索・`FOR UPDATE` 行ロック |
| `posts` | `posts_created_at_idx` | INDEX (B-tree) | `created_at` | 一覧降順取得（`GET /api/posts`） |
| `posts` | `posts_author_discord_id_idx` | INDEX (B-tree) | `author_discord_id` | 投稿者別の絞り込み・検索 |
| `tags` | `tags_pkey` | PRIMARY KEY | `id` | 主キー検索 |
| `tags` | `tags_name_unique` | UNIQUE | `name` | タグ名の一意性および `ON CONFLICT (name) DO NOTHING` |
| `post_tags` | `post_tags_post_id_tag_id_pk` | PRIMARY KEY | `(post_id, tag_id)` | 複合主キー（重複紐付け防止） |
| `post_tags` | `post_tags_tag_id_idx` | INDEX (B-tree) | `tag_id` | タグから作品への逆引き・`ON DELETE CASCADE` |
| `post_idempotency_keys` | `post_idempotency_keys_pkey` | PRIMARY KEY | `key` | 冪等性キーの一意性および `ON CONFLICT (key) DO NOTHING` |
| `post_idempotency_keys` | `post_idempotency_keys_post_id_unique` | UNIQUE | `post_id` | 1 作品＝最大 1 キーの保証（`NULLS DISTINCT`）および `ON DELETE SET NULL` 時の親削除検索高速化 |
| `post_idempotency_keys` | `post_idempotency_keys_expires_at_idx` | INDEX (B-tree) | `expires_at` | 期限切れレコードの手動／週次パージ高速化 |
| `authors` | `authors_pkey` | PRIMARY KEY | `id` | 公開作者 ID による主キー検索 |
| `authors` | `authors_discord_user_id_unique` | UNIQUE | `discord_user_id` | 1 Discord アカウント＝1 プロフィール保証および `ON CONFLICT (discord_user_id) DO UPDATE` |

---

## 5. 冪等性の仕組み（`POST /api/posts`）

- **対象**: Discord HTTP Interaction 等のリトライによる同一操作の二重登録防止（利用者が新たに `/register` を再送した別 `interaction.id` とは区別する）。
- **処理順序**: `internalAuth`（認証）→ JSON パース → `createPostInputSchema`（Zod 検証）→ `Idempotency-Key` 形式検証（1〜128 文字、半角印字可能 ASCII）→ DB 処理。認証・入力検証をバイパスするリプレイ経路は作らない。
- **ハッシュ正規化**: Zod 検証後（`trim()`・デフォルト値補完済み）の 6 項目を固定順 `["title", "url", "comment", "status", "tags", "authorDiscordId"]` でシリアライズし SHA-256（小文字 64 桁 hex）化。`tags` は自動抽出マージと基準を統一し、大文字・小文字を区別しない先出順重複除去＋最大 10 件（`mergePostTags(..., [], 10)`）を適用し、順序違いは別内容（`409`）として扱う。なお、変更前（24 時間保持期限内）に保存された既存キーの互換性維持のため、照合時は旧方式（大文字・小文字区別の `Array.from(new Set(input.tags))`）のハッシュとも一致判定を行う。
- **単一トランザクション（`READ COMMITTED` 明示）**:
  1. 先頭で `INSERT INTO post_idempotency_keys (...) ON CONFLICT (key) DO NOTHING RETURNING key` によりキーを予約。
  2. 予約成功（1 行）時は、作品登録・手動タグ登録・コミット前 `postResponseSchema.parse()` 検証・**同一 `UPDATE`** での `post_id` + `response_payload` 保存（1 行更新確認）を単一トランザクションで完結。途中失敗時は全体ロールバック。
     - ※ GitHub 言語タグ等の外部自動抽出は Phase 1 コミット後（トランザクション・Hyperdrive 接続外）に best-effort で `post_tags`（`source = 'auto'`）および `posts.updated_at` / `posts.tag_version` へ反映するが、**初回成功応答とリプレイ応答の同一性を維持するため、確定済みの `response_payload` および `Idempotency-Key` 付き初回 201 レスポンスは上書きしない。**
  3. 予約競合（0 行）時は `READ COMMITTED` の最新スナップショットで既存行を `SELECT` し、以下を判定する：
     - 取得不能: 汎用 `500`（暗黙の新規登録へ移行しない）
     - `request_hash` 不一致（現行ハッシュ・移行互換用旧ハッシュのいずれとも不一致）: `409 CONFLICT`
     - 保存済み `response_payload` の `postResponseSchema.safeParse()` 失敗または `id !== post_id`: 汎用 `500`（新規登録禁止）
     - `post_id IS NULL`（削除済み作品）: `409 CONFLICT`（作品復活禁止）
     - 一致・有効: `201 Created`＋初回同一 `PostResponse`＋`Idempotency-Replayed: true`（既存 `apps/bot/src/services/backend-client.ts` の `status === 201` 契約と互換）
- **後方互換**: `Idempotency-Key` 未指定時は従来の `createPost` と同一経路で新規登録する（既存 Node.js Bot 互換）。
- **保持期限とパージ**: `expires_at` は作成から 24 時間。Neon の自動休止を妨げるため定期ポーリングパージは実装せず、手動／週次クリーンアップ（#49 運用手順）で削除する。**パージ実行後の同一キー再送に対する重複排除は保証されない。**

---

## 6. マイグレーション管理・運用上の注意事項

1. **管理スキーマ・管理テーブルの作成はロールバック対象外**:
   - Drizzle ORM の `migrate()` は、`CREATE SCHEMA IF NOT EXISTS "drizzle"` および `CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations"` を**トランザクション外**で先に実行し、各 SQL ファイル本文と履歴レコードの `INSERT` をトランザクション内で実行します。
   - そのため、初回マイグレーションの SQL 本文途中でエラーが発生して業務テーブルがロールバックされても、空の `drizzle` スキーマおよび `drizzle.__drizzle_migrations` テーブル自体は DB に残ります。
2. **SQL 改行コード（LF）統一とハッシュ不一致リスク・履歴直接書き換え禁止**:
   - Drizzle ORM はマイグレーション SQL ファイルの生バイト列そのままの SHA-256 ハッシュを `drizzle.__drizzle_migrations.hash` へ保存します。OS 間での改行コード差（CRLF / LF）によるハッシュ不一致を防ぐため、リポジトリルートの [`.gitattributes`](../../.gitattributes) で `apps/backend/drizzle/*.sql text eol=lf` を強制し、`apps/backend/scripts/migrate-ws.mjs` も CRLF を含む SQL での実行を拒否します。
   - 万一、既に適用済みの DB との間でハッシュ不一致が検知された場合、**`drizzle.__drizzle_migrations` の履歴レコードを直接 UPDATE / DELETE で書き換えることは禁止**します。原因（改行コード差・別ブランチ SQL・接続先誤認等）を特定したうえで対処してください。
3. **DB ロール分離方針（Step 5 以降）**:
   - Staging・Production ともに、**マイグレーション専用ロール**（DDL および `drizzle` スキーマ管理権限あり・WSS Direct 接続専用）と、**アプリケーション専用ロール**（例：`logeek_app`、`public` の業務 4 テーブルに対する `SELECT / INSERT / UPDATE / DELETE` のみ・DDL 不可・`drizzle` スキーマ不可・Hyperdrive 接続専用）を分離して運用します。
4. **本番・検証環境の認証情報完全分離と `MIGRATION_PRODUCTION_DB_HOST` 必須運用**:
   - 本番（Production）と検証（Staging）の Neon プロジェクト・接続文字列・ロールパスワード・環境変数ファイル・Hyperdrive リソース・Worker Secrets は完全に分離し、同一ファイルへ混在させません。
   - **本番 DB の構築後は、Staging / Production いずれのマイグレーション適用時でも `MIGRATION_PRODUCTION_DB_HOST` の指定を必須運用**とし、接続先の自己申告（`MIGRATION_TARGET_ENV`）だけに依存せず本番誤適用を物理的に防止します。
