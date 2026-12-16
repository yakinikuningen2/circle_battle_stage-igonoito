# LOG Web お題ガチャの接続手順

`/gacha` は LOG の `/?gacha=1` を開くリンクだけを返します。LOG から直接開いた場合も、ユーザー ID や権限を URL から受け取らず、同じ Discord OAuth2 で本人確認します。既存の Discord Activity 設定は不要で、削除もしません。

## 環境ごとの設定

- Discord アプリの管理者が OAuth2 Redirects に **LOG の Frontend** の `<LOG_WEB_ORIGIN>/api/gacha/callback` を追加します。Staging の例：`https://logeek-frontend-staging.ikumi-w0613.workers.dev/api/gacha/callback`。既存のリダイレクト先は残します。スコープは `identify` のみです。
- Backend の `LOG_WEB_ORIGIN` は Bot と同じ HTTPS オリジンを末尾のスラッシュなしで指定します。ローカル開発のみ `http://localhost:3000` なども可。既存のギャラリー用 `CORS_ORIGIN` にもこのオリジンが必要です。Frontend の `NEXT_PUBLIC_API_URL` は対象 Backend のオリジン。ブラウザからのガチャ API はすべて LOG と同一オリジンのプロキシ経由です。
- Backend に同じ Bot の `DISCORD_CLIENT_ID`、`DISCORD_GUILD_ID`、`DISCORD_ALLOWED_CHANNEL_ID` を指定。ロール制限ありなら **必ず** Bot と同じ `DISCORD_ALLOWED_ROLE_ID` を指定します。未設定時はサーバーの参加済みメンバー全員が対象です。通知先で Bot にチャンネル閲覧・送信権限が必要です。
- Backend のシークレットは `DISCORD_CLIENT_SECRET`、`DISCORD_BOT_TOKEN`、`LOG_GACHA_SECRET`（環境ごとに独立した 32 バイト以上の乱数を Base64 等で指定）。公開環境変数や Git、ログに入れません。OAuth コード・Cookie を記録しないようアクセスログも確認してください。

## 登録と検証

公開ギャラリーの閲覧権限は変更しません。Web の抽選と確定には対象 Discord サーバーへの現在の所属と、設定されている場合は指定ロールが必要です。利用者本人に通知先チャンネルの閲覧権限は要求しません。指定チャンネルの閲覧・送信権限が必要なのは通知を送る Bot です。

`GET /api/gacha/login` → Discord → `GET /api/gacha/callback` は state と PKCE を使用し、成功後は LOG のモーダルに戻ります。HttpOnly セッションは 30 分。本人確認と挑戦開始の権限判定を分け、開始権限を失った本人も Web から既存挑戦を終了できます。セッションの確認は `GET /api/gacha/session`、ブラウザの Cookie 破棄は `POST /api/gacha/logout`。POST はすべて LOG の Origin と JSON が必須です。

1. `POST /api/gacha/draw` に `{}` を送り、候補と 15 分間有効な本人専用のチケットを受け取ります。引き直し・閉じるだけでは DB 書き込みや通知はありません。
2. 決定時だけ `POST /api/gacha/confirm` に `{ "ticket": "…" }` を送信。サーバー所属とロールを再確認し、既存の `gacha_players` を行ロックして登録します。抽選時に表示した Discord 表示名が変更されていれば引き直しが必要です。DB 変更用マイグレーションは不要です。
3. Web のリタイアは `POST /api/gacha/retire`。セッションで本人を特定し、セッション識別子と対象の挑戦 ID が両方一致する場合だけ終了します。対象サーバーからの退出やロールの喪失後も、Discord で本人確認できれば自分の挑戦を終了できます。Discord への追加通知は行いません。
4. Staging では許可されたテストユーザーとチャンネルで、お題・表示名・開始時刻が「開発中」一覧に出ること、Discord の通知が一件であることを確認します。既存の `/challenge` と作品登録の処理を引き続き使えます。

コミット後の Discord 通知はベストエフォートです。レスポンスの `notification` は `sent`（送信成功）、`failed`（失敗または到達不明）、`already_started`（同じ確認の再送）です。Discord の一時障害やタイムアウト、短いレート制限の際は、同じ nonce で通知を一度だけ再試行します（Discord 側で重複抑止）。同じ挑戦の確定を再送しても登録と別の通知は行わず、元の通知結果は不明として扱います。長い障害やプロセス停止を越えた永続再送や Outbox はありません。最終的に通知に失敗しても登録は維持し、Web で通知結果を案内します。構造化ログは終端失敗ごとに一件（`event: web_gacha_discord_notice_failed`、`outcome`、失敗段階・要因の分類、送信試行回数）を記録します。識別子、認証情報、URL、通知本文、上流エラー本文は記録しません。

## 切り戻し

Bot、Frontend、Backend の対象環境だけを直前の版に戻します。Worker の切り戻しでは既に登録した挑戦や送信済みの通知は戻りません。必要なら `LOG_GACHA_SECRET` を更新してセッションと未使用チケットを無効化します。別環境の Bot・Discord Activity・DB は変更不要です。
