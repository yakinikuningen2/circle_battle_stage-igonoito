# Contributing

## ディレクトリ構成

- `apps/frontend`: Next.js (App Router) + Tailwind CSS
- `apps/backend`: Hono + Drizzle ORM
- `apps/bot`: discord.js
- `packages/shared`: 共通 Zod スキーマ・型定義

## セットアップ

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
```

## よく使うコマンド

```bash
# 全ワークスペースの型チェック
pnpm typecheck

# 個別実行例
pnpm --filter @logeek/frontend dev
pnpm --filter @logeek/backend dev
pnpm --filter @logeek/bot dev
```

## 開発ルール

- 1 Issue = 1 ブランチで作業し、PR 前に `pnpm typecheck` を通す
- 担当領域外のファイル変更は最小限に抑える
- 機密情報（`.env` 等）はコミットしない
