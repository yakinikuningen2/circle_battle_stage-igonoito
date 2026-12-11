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

## 3. 初期同期・再接続・取りこぼし防止契約（`#17` / `#22` 向け）

Durable Object 配信ハブは履歴バッファや再送キューを保持しない（インメモリ履歴による無料枠・状態管理負荷を避けるため）。REST 応答時点と WebSocket 接続確立の隙間、および REST 取得中に届いたイベントの上書きを防ぐため、フロントエンド側は以下の手順で同期する。

1. **WebSocket を先に接続してイベントバッファを開始する（初回・再接続共通）**:
   - REST API を呼ぶ前に `/api/events` へ WebSocket 接続し、`"connected"` を受信する時点から届く差分イベント（`post.created` / `post.updated` / `post.deleted`）をメモリ上のバッファ配列へ順番に保持する（REST 同期が完了するまでバッファに積む）。
2. **接続確立後に REST スナップショットを取得する**:
   - WebSocket の接続確立を確認してから `GET /api/posts`（または `/graph` では `GET /api/graph`）を呼び出し、スナップショットを取得する。これにより REST 応答の DB スナップショットより後に確定した更新はすべて WebSocket バッファへ取り込まれる。
3. **スナップショット反映後にバッファを再生し、古いデータで上書きしない**:
   - REST 応答を画面状態へ反映した直後に、手順 1〜2 の間に受信したバッファ内イベントを受信順に適用する。
   - この際、古いスナップショットや遅延イベントで新しい状態を上書きしないよう以下を守る：
     - `post.created` / `post.updated`：同一 `post.id` が既に存在し、既存データの `updatedAt`（`/graph` では再同期前後の状態・削除済み記録）が新しい場合は古い応答で上書きせず、新しい方を維持して冪等に upsert する。
     - `post.deleted`：対象 `postId` を状態から削除する。また、同じ再同期サイクル中に `post.deleted` を受け取った `postId` 集合を記録しておき、直後に届いた古い REST スナップショットにその `postId` が含まれていても再出現させない。
4. **通常運転への切り替え**:
   - バッファの適用とクリアが完了したら、以後に受信する差分イベントをリアルタイムで直接状態へ適用する。切断後に再接続した場合も同じ手順 1〜4 を実行する。
