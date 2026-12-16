# Discordログイン後の作品編集

作品の公開閲覧と Discord の `/register` は従来どおり。Web から新規投稿・削除はせず、
作品詳細で本人がタイトル・紹介文・作品URLだけを編集できる。

既存の [Discordログイン](./discord-login.md) とセッションを使う。Web 用に新しい
Discord アプリやフロント側の秘密情報は追加しない。Bot と認証対象を揃える場合は、
Backend Worker の `DISCORD_GUILD_ID` と `DISCORD_ACTIVE_MEMBER_ROLE_ID` に、
稼働中の Bot の `DISCORD_GUILD_ID` と `DISCORD_ALLOWED_ROLE_ID` と同じ ID を設定する。
Bot Worker の環境変数は別 Worker から直接読めない。ロール未指定で編集可能にはしない。

## ローカル・ステージング確認

- [既存の認証設定](./discord-login.md#staging-の準備実環境は未検証)と、実際に使う
  オリジンの `/api/auth/callback` の登録を済ませ、フロントと Backend を同じ環境に向ける。
- ゲスト・権限外の利用者は編集できず、公開閲覧はできる。
- 対象ロールを持つ本人は、自分の作品を開いて編集・保存できる。他人の作品は編集できない。
- ログイン後に対象ロールを外した場合も保存は拒否される。
- URL更新後に保存結果を確認できなかった場合は、再送前に作品詳細を開き直して確認する。
