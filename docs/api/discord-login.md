# LOG の Discord ログイン（Issue #90）

LOG は引き続き、未ログインでも作品一覧・作品詳細を閲覧できる。追加するのはヘッダーのログイン・表示名・ログアウトだけ。サイト専用パスワードは作らない。作品編集、作品作成・削除、Web ガチャは対象外で、Discord の既存コマンドと Activity も変更しない。

## 認証と権限

- Discord OAuth2 の `identify` で本人を確認。指定サーバーへの所属と指定の現役生ロールはサーバー側で確認する。チャンネル閲覧権限は不要。
- Frontend の同一オリジン `/api/auth/{login,callback,session}` から Backend の認証処理を呼ぶ。Discord から Frontend へのコールバックは標準の GET。Frontend から Backend にはクエリなしの固定 URL に必要な値だけ JSON POST する。Backend は PKCE と、暗号化済みの state Cookie に保存された値との一致を確認する。帰着先は LOG のトップに固定。未所属・ロールなし・認可のキャンセルや期限切れでも公開ギャラリーは利用できる。
- Discord のアクセストークンや Bot トークンをブラウザーに返さない。LOG セッションは 30 分の暗号化済み HttpOnly Cookie で扱い、認証状態と表示名だけをヘッダーへ返す。OAuth 標準の一時的なコールバック用コード・state は処理後に URL に残さない。
- セッションを確認できない通信障害は「未ログイン」と区別し、再確認またはログアウトできる。同一オリジンのログアウトは Frontend が認証用 Cookie を削除するため、Backend が応答しない間も使える。別タブで既に開いていた画面も認証状態を再取得し、Cookie のない次のリクエストでは認証できない。Discord アプリ自体からはログアウトしない。サーバーにセッションを保存しないため、すでに別環境へコピーされた Cookie を個別に失効させることはできない。将来、編集などの権限が必要な操作を追加するときは署名・期限に加え、指定サーバー・現役生ロールを最新の状態でサーバー側から確認する。クライアントの表示だけで許可しない。

## Staging の準備（実環境は未検証）

1. 対象が Staging の LOG、Backend、Discord アプリ、テストサーバーであることを確認する。配備前に現行 Frontend/Backend の版・対象設定・切り戻し先を控える。
2. Frontend の `NEXT_PUBLIC_API_URL` を対象 Backend に、Backend の `LOG_WEB_ORIGIN` を対象 LOG の HTTPS オリジン（末尾の `/` なし）に設定。既存の CORS 許可先を残す。
3. Discord Developer Portal の OAuth2 Redirects に `<LOG_WEB_ORIGIN>/api/auth/callback` を完全一致で追加する。既存のコールバック、Interaction Endpoint、Activity の URL マッピングは上書きしない。ローカルの HTTP はループバックに限定。
4. Backend に同じ Discord アプリの `DISCORD_CLIENT_ID`、`DISCORD_GUILD_ID`、認証用の `DISCORD_ACTIVE_MEMBER_ROLE_ID` を設定。コマンド用のチャンネルやロールとは分ける。シークレットは `DISCORD_CLIENT_SECRET`、`DISCORD_BOT_TOKEN`、環境ごとに異なる十分に長い乱数の `LOG_AUTH_SESSION_SECRET`。Frontend、Git、ログに入れない。認証設定が未投入でも公開閲覧は維持される。
5. **認証を有効にする前に、配備先のログ経路を確認する。** 受信時の OAuth コールバック URL をアプリ内で書き換えるだけでは、Worker の自動記録を止められない。Frontend の [Workers Observability 設定](https://developers.cloudflare.com/workers/configuration/cloudflare-config/)では URL のクエリを除外する。配備済みの Worker でも設定の反映を確認し、Workers Logs・Traces に加えて、使用中なら [Logpush](https://developers.cloudflare.com/workers/observability/logs/logpush/)・Tail・外部転送・手前のプロキシのログを対象に含める。リクエスト本文・Cookie・OAuth 値を記録する設定は使わない。無害な模擬クエリで記録に値が出ないことを確認できるまで、実 OAuth の有効化は見送る。この作業では稼働環境のログ設定・挙動は検証していない。
6. 上記の構成変更・実Discord試験は、対象を明示して別途承認を得てから実施する。デプロイ・Botのコマンド再登録はログイン実装そのものの実施範囲に含めない。

| 確認項目 | ローカル確認方法 | 実環境に残る確認 |
| --- | --- | --- |
| ゲストの作品一覧・作品詳細 | 実ブラウザー、ローカル API データ | Staging で未ログインの一覧・既存作品詳細を確認 |
| 現役生のログインと表示名、ログアウト | 模擬 Discord OAuth、API とブラウザー結合 | 指定アプリ・ロールで実ログイン、ヘッダー表示、ログアウト |
| ロールなし、サーバー未所属、同意キャンセル | 模擬プロバイダーで利用不可の案内を確認 | 承認済みテストアカウントで確認 |
| セッション期限切れ、別タブでのログアウト | 有効期限を進めた計測・Cookie 再確認。認証確認が失敗しても再試行でき、Backend 不通中のログアウトでも Cookie が削除される | スマートフォン・デスクトップの実ブラウザーで再確認 |
| Discord の既存コマンド | 既存 Bot の模擬テスト | 同じ Staging Bot を使い `/register`、`/challenge`、`/gacha` の既存導線を確認 |

テストではユーザー情報、実 OAuth コード、Cookie をログに残さない。記録するのは配備版、確認時刻、合否・理由だけ。本番設定や Discord コマンドはこの Issue では変更しない。
