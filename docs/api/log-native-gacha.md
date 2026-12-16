# LOG のお題ガチャ

メインナビゲーションで「作品一覧」の隣にある「お題ガチャ」から開く。「お題ガチャ」は既存の Discord ログインを確認できたときだけ表示する。サイトの閲覧は従来どおりログイン不要。抽選と決定には、既存の Discord ログインが必要。既存の /gacha、/challenge、Discord Activity、設定、DB マイグレーションは変更しない。

- ブラウザーの `POST /api/gacha/draw` と `POST /api/gacha/confirm` は同一オリジン限定。既存の `log-auth-session` Cookie だけを Backend の `/api/auth/gacha/*` に転送する。
- 抽選はDBを読み取るだけ。候補と 15 分有効のチケットを返し、ブラウザーには Discord ID を渡さない。抽選・決定のたびに現役生ロールを Discord で再確認する。決定時は抽選と同じセッションが必要。
- 既存の `gacha_players` を行ロックして一人一件の挑戦を登録。再送では同じ挑戦が返り、二重登録や再通知（一覧更新イベント）を行わない。あとから既存の `/challenge` と `/register` で扱える。
- ギャラリーの既存「開発中」欄に追加する。LOGからDiscordチャンネルへの新規メッセージ送信は行わない。Discord 側の挙動は現行のまま。

既存の Discord ログイン（`docs/api/discord-login.md`）の構成を再利用するため、別の OAuth アプリやシークレットの追加は不要。コードを切り戻しても、その間に作成した挑戦は残る。既存の `/challenge` からリタイアできる。
