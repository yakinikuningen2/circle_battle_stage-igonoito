# Discord Activity: お題ガチャ

`/gacha-activity` または Discord の App Launcher から、Discord 内の独立したガチャ画面を開きます。既存の `/gacha` と Web ギャラリーのガチャは別ルートです。Activity のお題は各自の画面内だけに保持され、他の参加者と共有せず、Discord の `/gacha` や `/challenge` に引き継ぎません。

## 手元で確認

```sh
pnpm --filter @logeek/frontend run dev:discord-activity --host 127.0.0.1 --port 3219
pnpm --filter @logeek/frontend run build:discord-activity
pnpm --filter @logeek/frontend run preview:discord-activity --host 127.0.0.1 --port 3219
```

`http://127.0.0.1:3219/` はブラウザーでのプレビューです。フルビルドは `apps/frontend/discord-activity/dist/` に生成されます。SDK は Discord のフレームにいる時だけ起動し、`ready()` 以外の Discord コマンドや OAuth 認証は要求しません。Asset・スクリプトは同じオリジンから配信し、API や DB には接続しません。

## Staging で実際に起動する前の確認

1. 許可を得た専用の Staging Discord アプリ・ギルドを選びます。Activity 配布前は原則アプリ所有者または開発チームのメンバーで検証します。[Discord の公式手順](https://docs.discord.com/developers/activities/building-an-activity)
2. Activity の `dist/` だけを専用 HTTPS ホストのドキュメントルートへ配信します。`/` が生成済み `index.html`、`/assets/...` が JS/CSS を返すことを確認します。既存ギャラリーのルートは使いません。Discord の Developer Portal の Activities → URL Mappings に Prefix `/`、Target にこの専用ホスト名を設定します。ホスト側のヘッダーで Discord の iframe 埋め込みを拒否しないことも先に確認します。[URL Mapping](https://docs.discord.com/developers/activities/development-guides/networking)
3. 同じアプリの既存 Discord Interactions Endpoint が署名検証つき Bot Worker を指すことを確認し、Worker の `DISCORD_GACHA_ACTIVITY_ENABLED` を `true` にします。この変数を持たない環境と既存の `/gacha` は変わりません。Activity 起動は同じ Bot のギルド・チャンネル・ロール制限に従います。
4. Developer Portal の Activities → Settings でテスト用アプリの Enable Activities を有効にします。Discord が自動作成する `Launch` は初期状態で Worker を経由しません。既存の許可チェックを App Launcher にも適用するため、テスト用アプリのグローバルコマンド一覧を取得し、対象の `type: 4` の ID を確認して **そのコマンドだけ** を `PATCH /applications/{appId}/commands/{commandId}` で `{"handler":1}` (`APP_HANDLER`) に設定します。既定の `DISCORD_LAUNCH_ACTIVITY` のまま運用しません。[Entry Point](https://docs.discord.com/developers/interactions/application-commands#entry-point-commands)
5. Staging 用の Bot 認証情報・アプリ ID・ギルド IDだけが入った環境で、`DISCORD_GACHA_ACTIVITY_ENABLED=true` を設定し、`node apps/bot/scripts/register-commands.mjs --activity` を実行します。このモードはギルドの `/gacha-activity` だけを個別登録します。`--worker` / `--gateway` の登録内容は今までと同じです。
6. 許可チャンネルで `/gacha-activity` と App Launcher の両方を実際に起動し、必要ならそのチャンネルの「アクティビティを使用」権限を確認します。1回の操作で落下から開封・結果まで自動で進むこと、動きを減らす設定、`/gacha` が既存どおり使えること、許可外チャンネルでは起動しないことを検証します。[起動応答 `LAUNCH_ACTIVITY`](https://docs.discord.com/developers/activities/how-activities-work#interaction-response)

このブランチではローカルビルドと署名付きリクエストのテストのみを行い、Discord の設定・コマンド登録やデプロイは行っていません。
