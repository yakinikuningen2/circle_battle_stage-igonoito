# Staging Backend 自動配備

既存の Cloudflare Worker `logeek-backend-staging` のみが対象です。GitHub の `main` への push で CI が成功し、**現在稼働中のコミットから CI で検証した最新 main まで**の累積差分に Backend・Shared・依存関係の変更があるときだけ配備します。PR・fork からは配備しません。文書だけの push でも、直前の Backend 変更がまだ配備されていなければ、その変更を含む検証済み main を配備します。累積差分が対象外なら確認だけで終わります。本番、Frontend、Bot、Discord コマンド、Worker ルート、DB マイグレーション、シークレット値は変更しません。

## 初回の有効化（既定では無効）

1. Cloudflare で、対象アカウント、既存 Worker の稼働バージョンが100%で最新アップロードと同一であること、Staging Hyperdrive / Durable Object v1、従来の変数とログ設定を確認します。バージョンプレビューは無効であることが前提です。
2. GitHub Environment **`staging-backend`** を作り、配備可能なブランチを **main のみ**に制限します。同 Environment に Variable **`CLOUDFLARE_STAGING_ACCOUNT_ID`** と Secret **`CLOUDFLARE_STAGING_API_TOKEN`** を登録します。[Cloudflare の Account API Tokens](https://developers.cloudflare.com/workers/authorization/workers/) で **Specified Workers → `logeek-backend-staging` のみ → Editor** を選んだアカウント所有トークンを使います。アカウント全体の Workers Scripts Write/Editor/Admin や Routes 権限は付けません。絞れない場合は有効化しません。Discord Token、DB 接続文字列、本番トークンは不要です。
3. 対象 main から `node apps/backend/scripts/deploy-staging-ci.mjs reviewed-tree` を実行し、DB履歴・Hyperdriveの接続先・スキーマ、Wrangler 設定を担当者が確認したら、出力を Repository Variable **`STAGING_BACKEND_REVIEWED_TREE`** に設定します。このコマンドは追跡済みファイルの指紋を出すだけで、DBに接続しません。
4. アカウントIDと対象Worker専用の読取トークンをローカル環境変数 `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` に設定し、`node apps/backend/scripts/deploy-staging-ci.mjs inspect` を実行します。既存の認証・ログ・バインディングを確認し、出力の `approvedCfSettings` を Environment Variable **`STAGING_BACKEND_APPROVED_CF_SETTINGS`** に設定します。
5. 稼働中の版にこのワークフローの `gh-<Git SHA>-<run>-<attempt>` タグがなければ、過去の配備記録などからその版の正確なコミットを確認し、同 Environment の **`STAGING_BACKEND_BOOTSTRAP`** に **`<inspectで表示された稼働バージョンUUID>:<その版の40桁のGit SHA>`** を設定します。コミットが不明なら現在の main を推測で登録せず、下記の手動復旧で出所がわかる版を用意します。
6. Backend の `/health` と公開作品一覧 `/api/posts` を未認証で確認し、現在の版を控えます。最後に Repository Variable **`STAGING_BACKEND_AUTODEPLOY`** を小文字の **`true`** に設定します。初回は Environment にレビュー承認を設定してから始めても構いません。

## 安全確認と切り戻し

- 配備ジョブは直列に待機し、CIで検証したSHAが最新mainかをアップロード前と切替前に確認します。候補は `--env staging --name logeek-backend-staging --keep-vars` でアップロードし、固有タグ・稼働版の設定・バインディングを照合します。配備前後で公開の `/health` と `/api/posts` を GET し、応答形式を確認します。手動配備・設定変更はジョブと並行しないでください。
- 切替後の確認に失敗したら、まず **`STAGING_BACKEND_AUTODEPLOY`** を無効にし、Staging Worker の Deployments から実行サマリーに記録された旧版へ戻します。CLIなら `pnpm --filter @logeek/backend exec wrangler rollback <旧版ID> --config wrangler.jsonc --env staging --name logeek-backend-staging` です。続けて `/health` と `/api/posts` を確認します。DB・Discordの状態は版の切り戻し対象ではありません。

## 切り戻し後・未配備版が残った場合の復旧

Cloudflare の切り戻しは旧版を稼働させますが、**最新アップロードの版は変わりません**。未配備版が残る限り自動配備は止まり、フラグ変更や指紋更新だけでは再開しません。失敗した候補を最新に揃えるために稼働させないでください。

1. フラグを無効にしたまま、自動ジョブが終了したことと、既知の正常な Staging 版が100%で稼働していることを確認します。その正常版の ID、対応する Git SHA、承認済みランタイム設定を控えます。
2. 担当者が別途承認された手動配備として、既知の正常なコードと設定で**新しい版**を作ります。秘密は不明な最新アップロードから継承せず、Cloudflare [Versions API](https://developers.cloudflare.com/api/workers/versions/methods/create/) の `inherit` で各秘密の継承元に正常な稼働バージョンUUIDを明示するか、管理者が確認済みの保管先から安全に再設定します。正常版の設定を再現・確認できない場合は停止します。確認した新しい版だけを Staging に100%適用し、`/health` と `/api/posts` を再確認します。
3. `inspect` が成功し、新しく稼働したUUIDを示すことを確認します。配備記録と設定を再確認し、手順4・5どおり **`STAGING_BACKEND_APPROVED_CF_SETTINGS`** と **`STAGING_BACKEND_BOOTSTRAP`** を更新してから、最後にフラグを有効にします。

OAuthやログの設定を変更する場合は、[Discordログイン側の検証](../api/discord-login.md#staging-の準備実環境は未検証)を別途行います。この自動配備でOAuth設定やログ設定は追加しません。
