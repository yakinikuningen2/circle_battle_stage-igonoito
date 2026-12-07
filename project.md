# Project Guide：LoGeek 技術アーカイブ＆リアルタイムSNSギャラリー

## 1. MVP 第1ゴール
**Discord 限定チャンネルの `/register` コマンド → Hono → PostgreSQL → Next.js 一覧表示（リロード反映）** を最速で1本貫通させる。  
リアルタイム配信（SSE）・`/edit`・GitHub/OGP 自動解析・技術ノードグラフ（`/graph`）は MVP 開通後に順次追加する。

---

## 2. チーム役割分担と担当ディレクトリ

| 担当 | 役割 | 主な担当パス |
| :--- | :--- | :--- |
| **メンバーA** | フロントエンド専任 | `apps/frontend/` |
| **メンバーB** | Bot ＋ 書き込み系バック | `apps/bot/`、`apps/backend/src/routes/`（`POST` / `PATCH` / `DELETE`・内部認証） |
| **メンバーC** | コアバック ＋ DB・基盤 | `packages/shared/`、`apps/backend/src/db/`、`apps/backend/src/routes/`（`GET`・SSE・解析） |

---

## 3. コンフリクト回避ルール

1. **`apps/backend` は機能ごとにファイルを分ける**
   - `src/app.ts`（`createApp()`）や `src/index.ts` に直接ロジックを書かず、DB関連は `src/db/`、APIルートは `src/routes/`（書き込み系・読み込み系などで別ファイル）へ分割する。
   - `src/app.ts` には `app.route(...)` でのマウントのみを記述し、`src/index.ts` はサーバー起動のみを行う。

2. **`packages/shared` を最初に `main` へマージする**
   - 最初にメンバーCが `packages/shared/` の共通 Zod スキーマ・型定義を `main` にマージする。
   - メンバーA・Bは最新の `main` を `git pull` してから各自の機能ブランチで実装を進める。

3. **パッケージ追加・共通設定の変更は一言共有する**
   - `pnpm add` を行うと `package.json` と `pnpm-lock.yaml` が更新されるため、追加時はチームに共有し、可能なら単体で早めにマージする。
   - `.env.example` に環境変数を追加した場合も同様に共有する。

---

## 4. 開発フロー

- 1機能（1 Issue）= 1ブランチで作業し、PR 経由で `main` にマージする
- PR 作成前にワークスペース全体の型チェックを通す（コマンドは [CONTRIBUTING.md](./CONTRIBUTING.md) 参照）
