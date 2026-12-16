# Staging Backend 自動配備

対象は既存の Cloudflare Worker `logeek-backend-staging` のみです。GitHub の `main` への push で同じ SHA の CI が成功し、Backend・Shared・依存関係に対象差分があるときだけ動きます。PR・fork・文書だけの変更は配備しません。本番、Frontend、Bot、Discord コマンド、Worker ルート、DB マイグレーション、シークレット値は変更しません。

## 初回の有効化（既定では無効）

1. Cloudflare の対象アカウント、現在100%の稼働バージョン、同じ版が最新アップロードであること、Staging Hyperdrive / Durable Object v1、従来の変数とログ設定を確認します。バージョンプレビューは無効であることが前提です。合わない場合は手動レビューを行います。
2. GitHub Environment **`staging-backend`** を作り、配備可能なブランチを **main のみ**に制限します。同 Environment に Secret **`CLOUDFLARE_STAGING_API_TOKEN`** と Variable **`CLOUDFLARE_STAGING_ACCOUNT_ID`** を登録します。対象アカウント/Workerに絞れる最小権限（対象Workerの読取・バージョン作成・切替）を使用してください。同じアカウントでWorker単位に絞れない場合は本番にも届く資格情報をCIへ入れず、権限設計を確認してから有効化します。Discord Token、DB 接続文字列、本番トークンは不要です。
3. 対象 main から `node apps/backend/scripts/deploy-staging-ci.mjs reviewed-tree` を実行し、DB履歴・Hyperdriveの接続先・スキーマ、Wrangler 設定を担当者が確認したら、出力を Repository Variable **`STAGING_BACKEND_REVIEWED_TREE`** に設定します。このコマンドは追跡済みファイルの指紋を出すだけで、DBに接続しません。対象ファイルの変更後は、個別の承認と適用手順を経て指紋を更新するまで止まります。
4. 指定CloudflareアカウントIDと読取トークンを安全にローカル環境変数 `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` に設定し、`node apps/backend/scripts/deploy-staging-ci.mjs inspect` を実行します。表示はWorker名・現在の版・指紋だけです。既存のOAuth/内部認証・ログ・バインディングが想定どおりなら、出力の `approvedCfSettings` を Environment Variable **`STAGING_BACKEND_APPROVED_CF_SETTINGS`** に設定します。
5. 既存サイト、Backend `/health`、公開作品一覧を未認証で開けることを確認し、今の版を控えます。GitHubの Repository Variable **`STAGING_BACKEND_AUTODEPLOY`** を小文字の **`true`** に設定し、次の対象pushを確認します。初回は Environment にレビュー承認を設定してから始めても構いません。

## 安全確認と切り戻し

- 対象の SHA を固定し、`--env staging --name logeek-backend-staging --keep-vars` で版だけをアップロードします。候補版のバインディング・ランタイム設定を稼働版と照合し、一致していて現在も `main` の先頭であれば、その版だけを100%にします。ルートの変更や非バージョン設定を配備するコマンドは使いません。ダッシュボードでの手動配備・設定変更をジョブと並行して行わないでください。
- GitHubの実行サマリーに旧版・候補版・ヘルス確認結果が出ます。切り替え後の確認に失敗したら **`STAGING_BACKEND_AUTODEPLOY`** を無効にし、対象 Staging Worker の Deployments から旧版へ戻します。CLIの場合は `pnpm --filter @logeek/backend exec wrangler rollback <旧版ID> --config wrangler.jsonc --env staging --name logeek-backend-staging` です。続けて `/health` と公開作品一覧を確認します。DB・Discordの状態は版の切り戻し対象ではありません。
- 未配備の版がある、設定が変わった、Editorでの分割配信中、古いpushを新しいmainが追い越したなどの場合は、古い版や別の版を配備しません。失敗後に残った未配備の候補も自動採用しません。Cloudflareと現在のmainを確認し、必要に応じて手動配備・確認してから再開します。
- OAuthやログの設定を変更する場合は、[Discordログイン側の検証](../api/discord-login.md#staging-の準備実環境は未検証)を別途行います。この自動配備でOAuth設定やログ設定は追加しません。
