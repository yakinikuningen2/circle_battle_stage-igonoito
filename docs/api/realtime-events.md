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
   - **スナップショット・更新時刻の一意性契約（必須）**:
     - `GET /api/posts` および `GET /api/graph`（`#19` 側で `updatedAt` を含めてから `#22` で利用する前提）のいずれの REST スナップショット各作品にも、WebSocket イベント（`post.updatedAt`）と同一の `posts.updated_at` を元にした `updatedAt`（ISO 8601 UTC 日時文字列）を含める契約とする。
     - バックエンドの書き込み処理（`updatePost`）は対象行を `FOR UPDATE` で直列化したうえで `newUpdatedAt > previousUpdatedAt`（同一ミリ秒内の連続更新時は最低 `+1ms` 進める）を保証し、同一作品に対する異なる更新が同じ `updatedAt` を持たない単調増加契約とする。これにより、過去状態の無い初回同期時でもスナップショットとバッファ内イベントの新旧を直接比較できる。
3. **スナップショット反映後にバッファを再生し、古いデータで上書きしない**:
   - REST 応答を画面状態へ反映した直後に、手順 1〜2 の間に受信したバッファ内イベントを受信順に適用する。
   - この際、古いスナップショットや遅延イベントで新しい状態を上書きしないよう以下を守る：
     - `post.created` / `post.updated`：同一 `post.id` が既に存在する場合、受信イベントの `post.updatedAt` が既存データ（初回同期時は REST スナップショット自身）の `updatedAt` **より厳密に新しい（`event.post.updatedAt > existing.updatedAt`）場合のみ** 適用し、`<=`（古い、または同一時刻）のイベントは破棄して上書きしない。後述の削除済み Tombstone に含まれる `postId` も再出現させない。
     - `post.deleted`：対象 `postId` を状態から削除し、後述の削除済み Tombstone へ記録する。これにより、同じ再同期サイクルの古い REST スナップショットや遅延到着した更新イベントに該当 `postId` が含まれていても再出現させない。
4. **通常運転への切り替え**:
   - バッファの適用とクリアが完了したら、以後に受信する差分イベントをリアルタイムで直接状態へ適用する。切断後に再接続した場合も同じ手順 1〜4 を実行する。

## 4. 責任範囲・欠落補完・順序逆転防止方針（`#17` / `#22` 合意事項）

### 4.1 責任範囲の分界

| レイヤー | 担当責務 | 非スコープ（意図的に持たない責務） |
| :--- | :--- | :--- |
| **バックエンド（`#16`）** | DB コミット後のベストエフォート配信（`connected` / `post.created` / `post.updated` / `post.deleted`）、`Origin` 検証、`"ping"` / `"pong"` Keep-Alive | 永続的な再送キュー、イベント連番管理、過去イベント履歴バッファ（Cloudflare Workers / Durable Objects 無料枠制約のため） |
| **フロントエンド（`#17` / `#22`）** | 初回・再接続同期（第 3 節）、定期／タブ復帰 REST 再取得による取りこぼし補完、削除済み Tombstone と `updatedAt` 比較による順序逆転ガード | イベント損失ゼロのリアルタイム保証（最終的整合性モデルとして REST 再取得で自己修復する） |

### 4.2 配信失敗（欠落検知不能時）の補完 REST 再同期方針

バックエンドはベストエフォート配信のため、WebSocket 接続が維持されたままサーバー側の通知送信が一時失敗した場合、クライアントは切断イベントだけでは欠落を検知できない。そのため `#17`・`#22` 側で以下の軽量な再同期を組み合わせ、最終的整合性を確保する。

1. **切断・再接続時の再同期（必須）**:
   - WebSocket 切断後の再接続成功時は、第 3 節の手順 1〜4 に沿って REST スナップショットを全量再取得する。
2. **タブ再アクティブ時の REST 再同期（推奨）**:
   - `visibilitychange` でタブが `visible` に戻った際、前回の REST 同期（または更新）から一定時間（例：30 秒以上）が経過していれば `GET /api/posts` / `GET /api/graph` を再取得し、スリープやバックグラウンド中の取りこぼしを解消する。
3. **表示中の低頻度定期 REST 再同期（推奨）**:
   - タブが `visible` な状態に限って低頻度（例：60〜180 秒間隔）でバックグラウンドの REST 再取得を行い、非表示タブ時はタイマーを停止して Neon DB のオートサスペンドおよび Workers 無料枠への不要な負荷を抑える。
   - ※ 本番運用上の調整で定期再取得の間隔を変更する場合もバックエンド API 契約は変わらない。

### 4.3 更新・削除イベント順序逆転による削除済み作品再表示の防止

DB コミット後の非同期通知のタイミング等により、`post.deleted` の後に旧 `post.created` / `post.updated` が遅延到着した場合や、削除直前の古い REST 応答が遅れて反映された場合でも削除済み作品が再表示されないよう、フロントエンド側で以下を適用する。

- **通常運転中も含めた削除済み Tombstone の保持**:
  - `post.deleted` を受信した `postId` は再同期中だけでなく通常運転中も `deletedPostIds`（例：`Map<string, number>` で記録時刻を保持、TTL 5 分・最大 1,000 件等の上限付き）へ登録する。
  - `posts.id` は PostgreSQL で生成される UUID v4 であり削除後に同一 ID が再利用されることはないため、Tombstone 保持中に同一 `post.id` の `post.created` / `post.updated` が到着しても状態へ追加・復元せず破棄する。
- **REST スナップショットとの競合回避**:
  - 第 3 節のとおり REST 呼び出し前に WebSocket バッファを開始しつつ、REST 取得開始時刻以降に `post.deleted` を受け取った `postId`（および Tombstone 内の `postId`）は、直後の REST 応答に含まれていても除外して反映する。
  - 同一 `post.id` に対する `post.created` / `post.updated` と REST スナップショットの競合時は `updatedAt` が厳密に新しい方（`>`）のみを採用し、`<=` のイベントやスナップショットで上書きしない（バックエンドの `FOR UPDATE` 直列化＋単調増加 `updatedAt` 保証により、異なる更新が同一 `updatedAt` を持つことはない）。
