# リアルタイム差分配信 WebSocket 仕様（Issue #16）

公開 Web サイト（`#17` トップページ、`#22` `/graph`）向けの **Read-Only WebSocket** 接続・イベント・再同期仕様です。

## 1. 接続エンドポイント

- **Path**: `/api/events`（`@logeek/shared` の `POST_EVENTS_WS_PATH`）
- **Method**: `GET`（WebSocket Upgrade）
- **認証**: 不要（公開 WebSocket）。ただし接続ハンドシェイク時に `Origin` ヘッダを `CORS_ORIGIN` 許可リストで検証し、未設定・不一致オリジンは `403 FORBIDDEN` で拒否する。
- **読み取り専用**: クライアントからの送信で DB 変更やブロードキャストは一切行わない。
- **Keep-Alive（Hibernation 対応）**:
  - クライアントがテキスト `"ping"`（`POST_EVENTS_WS_PING_MESSAGE`）を送信すると、Durable Object を Hibernation から起動せずエッジが `"pong"`（`POST_EVENTS_WS_PONG_MESSAGE`）を自動返却する。
  - `"ping"` 以外の不要メッセージを規定回数以上または上限サイズ超で送信した場合は切断する。

## 2. サーバー送信 JSON メッセージ（`@logeek/shared`）

すべて `postStreamServerMessageSchema` で検証される `camelCase` JSON。`authorDiscordId` 等の非公開フィールドは含まない。

1. **接続確立（`connected`）**
   ```json
   {
     "type": "connected",
     "eventId": "<uuid>",
     "occurredAt": "2026-12-11T05:00:00.000Z"
   }
   ```
2. **新規登録（`post.created`）** — `POST /api/posts` コミット後（`Idempotency-Key` リプレイ時は配信しない）
   ```json
   {
     "type": "post.created",
     "eventId": "<uuid>",
     "occurredAt": "2026-12-11T05:00:00.000Z",
     "post": { "...": "PostResponse" }
   }
   ```
3. **更新（`post.updated`）** — `PATCH /api/posts/:id` コミット後
   ```json
   {
     "type": "post.updated",
     "eventId": "<uuid>",
     "occurredAt": "2026-12-11T05:00:00.000Z",
     "post": { "...": "PostResponse" }
   }
   ```
4. **削除（`post.deleted`）** — `DELETE /api/posts/:id` コミット後
   ```json
   {
     "type": "post.deleted",
     "eventId": "<uuid>",
     "occurredAt": "2026-12-11T05:00:00.000Z",
     "postId": "<uuid>"
   }
   ```

## 3. 再接続・取りこぼし復旧契約（`#17` / `#22` 向け）

Durable Object 配信ハブは履歴バッファや再送キューを保持しない（インメモリ履歴による無料枠・状態管理負荷を避けるため）。フロントエンド側は以下の手順で同期する。

1. **初回接続時**: `GET /api/posts`（または `/graph` では `GET /api/graph`）で初期一覧を取得した上で `/api/events` へ接続する。
2. **切断→再接続時**: WebSocket が再接続（`open` または `"connected"` 受信）したタイミングで、切断中に発生した取りこぼしを防ぐため **REST API（`GET /api/posts` / `GET /api/graph`）を再取得して状態を差し替える**。
3. **重複防止**: 一覧・グラフの状態更新時は `post.id` をキーとして冪等に upsert / delete する。
