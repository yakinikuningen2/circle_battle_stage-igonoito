# LoGeek 本番切替手順：Discord Bot の差し替え

関連：[本番デプロイ Issue #13](https://github.com/yakinikuningen2/circle_battle_stage-igonoito/issues/13)

## 変更範囲

- 新しい本番 Discord アプリ／Bot に切り替える。Cloudflare のアカウント・既存 Worker・ルーティング、LOG の公開 URL、DB の接続先・スキーマ・既存データは維持する。Worker の更新は新しいアプリの設定と、必要性を確認したコードの配備に限る。
- DB のマイグレーション、バックアップからの復元、Hyperdrive の差し替えは行わない。必要なスキーマが現行 DB にない場合は、今回の切替を中止して別途判断する。
- Staging と旧 Activity 設定は変更しない。Web ガチャや Staging の `/gacha-activity` は今回の対象外。既存の Discord `/gacha` は、配備対象の main にあるコマンドとして扱う。
- この文書は手順書。本番への配備・設定変更・書き込み試験は、対象と切替時間を確定して承認を得てから行う。

## 1. 着手前に確認する

- [ ] Cloudflare 上で、現行 LOG の公開 URL に対応する Frontend、Backend、Bot と `/interactions` の経路を特定する。リポジトリ上の本番候補は `logeek-backend` と `logeek-bot`。デプロイ名や PoC の初期値を本番の実名とみなさない。
- [ ] 各 Worker の稼働版・配備先、現在の Bot の所属と権限、Discord Portal の設定、復旧用アクセスを控える。旧アプリ、旧認証情報、旧版を切替確認が終わるまで残す。トークン等の**値**は記録しない。
- [ ] 新アプリの招待先サーバー、コマンド許可チャンネル／ロール、Web ログイン・編集用の現役生ロールを確認する。権限は必要なものだけ付与する。
- [ ] コードも更新する場合は、CI が通った main のコミットを固定し、実際の本番 DB の構成・マイグレーション履歴・権限が対応するか読み取り専用で確認する。対象コードが必要とするマイグレーション（例：`0006_development_activity.sql`、`0007_gacha_only.sql`）が未適用なら進めない。公開閲覧と Backend の `/health` は切替前にも確認する。
- [ ] 同じ `/interactions` で署名検証に使える公開鍵は現行実装では一つ。鍵の切替から新アプリの確認完了まで、Discord 操作が一時的に止まる前提で作業時間と切り戻し期限を決める。旧アプリのコマンドも一覧に残る場合がある。

## 2. 設定する値と保存先

- **Discord Developer Portal（新アプリ）**：新 Bot を対象サーバーに招待。OAuth2 Redirects に、変更しない LOG の HTTPS オリジンに `/api/auth/callback` を付けた URL を完全一致で登録する。Bot の Interactions Endpoint URL は既存の本番 `/interactions`。
- **Bot Worker**：新アプリの `DISCORD_CLIENT_ID` と `DISCORD_PUBLIC_KEY` を設定する。確認済みの `DISCORD_GUILD_ID`、`DISCORD_ALLOWED_CHANNEL_ID`、既存のロール制限 `DISCORD_ALLOWED_ROLE_ID` は意図せず緩めない。`BACKEND` Service Binding と Backend に対応する `INTERNAL_API_SECRET` を維持する。HTTP 方式の Bot Worker に Bot Token は不要。
- **Backend Worker**：同じ新アプリの `DISCORD_CLIENT_ID`、OAuth2 の **Client Secret** を `DISCORD_CLIENT_SECRET`、**Bot Token** を `DISCORD_BOT_TOKEN` に設定する。Web 側の対象は `DISCORD_GUILD_ID` と `DISCORD_ACTIVE_MEMBER_ROLE_ID`。`LOG_WEB_ORIGIN` は既存の本番 LOG のオリジンのみ（末尾の `/` なし）。`LOG_AUTH_SESSION_SECRET` は Discord の値とは別の本番用乱数。既存の正常な値は、セッション鍵を更新する理由がない限り維持する。
- **コマンド登録を実行する環境**：新アプリの Bot Token を `DISCORD_TOKEN`、同じアプリの ID を `DISCORD_CLIENT_ID`、対象サーバーを `DISCORD_GUILD_ID` に設定する。Worker のデプロイだけではコマンドは登録されない。登録用トークンはコマンドラインや履歴、Git に書かない。
- **Frontend Worker**：公開 URL、既存ルート、接続先 Backend は維持する。OAuth 用の秘密情報は置かない。実 OAuth の前に、Frontend のコールバックのクエリが Workers Logs、Traces、転送先やプロキシに残らないことを、認証に使えない模擬値で確認する。Cookie、認可コード、state、トークンをログや実施記録に残さない。

## 3. 切り替える

1. 新 Bot を招待し、OAuth2 Redirects とサーバー権限を準備する。旧アプリは停止・削除・トークン失効しない。アプリが二つ表示される間は、試験担当者に新旧の見分け方を共有する。旧アプリが出した操作パネルは使い回さず、新アプリからコマンドを開き直す。
2. 作業時間に入ったら、Bot Worker に新しい Application ID と公開鍵を同じ配備で反映する。新アプリの Interactions Endpoint を既存 URL に保存し、Discord の署名付き PING が通ることを確認する。通らなければコマンドを公開せず切り戻す。
3. Backend の OAuth 用 Application ID、Client Secret、Bot Token を同じ新アプリの組として有効にする。現行 Frontend が必要な認証・編集にすでに対応していれば再配備しない。必要な場合だけ特定済みの既存 Frontend Worker を更新する。切替中の OAuth は最初からやり直す。Web セッションはアプリ ID に結び付くため、切替後は LOG に再ログインする。
4. 新アプリの対象サーバーにだけコマンドを登録する。既存のコマンド群を一括削除・置換したり、全サーバー向けに登録したりしない。

   ```bash
   pnpm --filter @logeek/bot register:commands --worker
   ```

   main の対象は `/register`、`/edit`、`/profile`、`/gacha`、`/challenge`。途中で失敗したら、再実行前に新アプリの ID と対象サーバー、登録済みコマンドを確認する。

## 4. 完了確認と切り戻し

- [ ] 同じ公開 URL で、ゲストの一覧・既存作品詳細・画像、Backend のヘルスチェックが正常。既存データが表示される。
- [ ] 新アプリで、対象ロールの LOG ログイン・ログアウトと自分の作品の編集導線が正常。ゲスト、ロールなし、他人の作品は編集できない。実際の保存は承認済みのテスト作品だけで確認する。
- [ ] 新 Bot が許可チャンネルで応答し、対象外のチャンネルやロールでは利用できない。まず `/register` の入力画面を開くだけにして、送信はしない。`/gacha` は引いた時点で抽選履歴を書き込むため、`/register` の送信と同様、別途承認された試験に限る。未実施の試験は記録する。
- [ ] 作業時刻、配備版、確認結果を記録する。旧 Bot の削除、旧コマンドの解除、旧トークンの失効は、切替後の確認が終わってから別途判断する。

PING・コマンド・OAuth が通らない、権限に穴がある、または公開閲覧が壊れた場合は、試験を中止する。変更した Worker と設定を控えていた旧構成へ戻し、**Bot の旧 Application ID／公開鍵と Backend の旧 OAuth 設定を対応させる**。Cloudflare の版を戻すだけでは Discord Portal の設定やコマンド登録は元に戻らない。新 Bot を停止・非表示にする必要があれば、旧 Bot を残したまま新アプリ側だけを対象にする。旧 Bot の応答と公開 URL を再確認する。DB は切り戻し対象にしない。

参考：[Bot のコマンド登録](../../apps/bot/README.md)・[LOG の Discord ログイン](../api/discord-login.md)・[作品編集](../api/discord-work-edit.md)・[Discord の Interactions](https://docs.discord.com/developers/interactions/receiving-and-responding)・[Cloudflare Workers の切り戻し](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
