# LoG 本番リリース（導入用・初期状態は無効）

対象は名前に -staging が残る現行本番の3 Worker。古い #94 の検証用 Workflow、
検証専用の team-test Worker、Discord のコマンド設定、DB マイグレーションは対象外。

| Actions で選ぶ対象 | GitHub Environment  | Cloudflare Worker       |
| ------------------ | ------------------- | ----------------------- |
| bot                | production-bot      | logeek-bot-staging      |
| backend            | production-backend  | logeek-backend-staging  |
| frontend           | production-frontend | logeek-frontend-staging |

## 最初に管理者がすること（この下書きでは未実施）

1. 別ブランチに取り込み、普段のレビューと CI を通す。ワークフローとリリーススクリプトを
   無承認で差し替えられないよう、main に PR・レビュー・CI を必須化し、
   個別の管理者バイパスも許可しない。チームの実行担当者には GitHub のリポジトリ書き込み権限を付与。
2. 上表の Environment を **個別に作成**。Required reviewers に承認を任せる **2人以上の個人アカウント**を指定
   （各リリースでは1人の承認）。Prevent self-review をオン、管理者による保護ルールの
   バイパスをオフ。Deployment branches and tags は Selected branches and tags、
   Branch の main 一件だけ。GitHub の Production 承認と PR のレビューは別。
3. 各 Environment に CLOUDFLARE_ACCOUNT_ID と CLOUDFLARE_WORKER_ID（表示名ではなく、
   Cloudflare の Workers API が返す ID）を変数として置く。CLOUDFLARE_API_TOKEN は
   対応する **1 Worker にだけ権限のある**トークンをその Environment の Secret に置く。
   リポジトリ共通 Secret、個人のグローバルAPIキー、本番と検証の兼用トークンは使わない。
   LOGEEK_WORKER_BUILD_CONFIG に、現行本番と照合済みの、対象専用の非機密JSON設定を入れる。
   Bot/BackendはWrangler形式（main は src/worker.ts）、Frontendは Cloudflare Build Output 形式で、
   name・compatibilityDate・compatibilityFlags・observability・env を指定する。
   Frontendの配信素材は同じチェックアウトからビルドされ、ASSETS は維持する。
   認証情報はこのJSONに含めない。既存のSecretを維持する。
   構成が変わるリリースやストレージのマイグレーションは通常配備の対象にしない。
   個別 Worker の権限で必要な API を利用できない場合は、権限を広げずに停止。
4. リポジトリ変数 LOGEEK_PRODUCTION_DEPLOY_ENABLED は未設定のままにする。
   検証用の Worker と Environment に別の資格情報を使い、同等の手順をそれぞれ先に確認する。
   本番のトークンを使わない Plan、他人承認、自己承認または承認なしの拒否、対象の照合、
   新旧バージョンの照合、配備後の読み戻しを確認。実環境検証と別途の有効化承認後だけ true を設定。
   オフに戻す場合は変数を削除し、待機中・未完了の実行もキャンセルする。

## リリースの流れ

1. GitHub → Actions → LoG production release → Run workflow で main と対象を選び、
   現在100%配信中のVersion IDを入力する。apply を外した状態は、Cloudflareに接続しないチェックだけ。
2. 本番に出すときだけ apply を選ぶ。実行者とは別の担当者がSHA、対象、現行版、互換性、
   戻し方を確認して承認する。承認と最新 main のCI成功が確認できた場合だけ、同じ実行内で
   固定されたクリーンなチェックアウトから候補をビルドし、トラフィックを動かさず新しいVersionへアップロードする。
   アップロードが返したVersion IDとCloudflareのタグ（完全なSHAと実行ID）の両方が一致する場合だけ続行。
   手入力した候補Versionの昇格は扱わない。候補と現行の設定が合わなければ停止する。
3. 実行の最後に配信中のVersionとHTTP応答を確認する。FrontendはホームとCORS付きの作品一覧、
   Backendは /health とDBを使う /api/posts、Botは未署名リクエストの拒否。Bot実コマンドやDiscord OAuthの手動確認は別途実施。
   失敗時は直前版を出力して停止し、自動リトライも自動巻き戻しもしない。
   切り戻しは別担当者と合意の上、Cloudflareの承認済み運用で記録した直前版へ戻す。
   関連変更の順序は個別に明記し、複数Workerの後方互換を確認する。

## 手動操作との競合を防ぐ

- 通常の本番配備はこのActionsに一本化する。普段使いの個人CLIトークン・別ワークフロー・Cloudflare Git連携で、同じ本番Workerを配備しない。
- 障害対応で直接配備が必要なときは担当者を一人に決める。先に有効化フラグを無効にし、承認待ち・実行中の本番リリースをキャンセルする。すべて終了したことと、Cloudflare側の配信状態・履歴を読み戻したことを確認してから直接操作する。フラグを消すだけでは、既に実行中の処理は止まらない。
- Actions同士は直列化し、配備直前に前回と同じデプロイIDが100%配信中か、動作確認後にこの実行のデプロイIDがまだ配信中かを照合する。Cloudflareによる外部操作との原子的なロックではないため、上の運用を併用する。緊急対応後に新しい現行版を手順へ引き継ぎ、通常配備を再開するかを別途承認する。

## この下書きの状態

- ワークフローは手動実行のみで、自動配備は設定しない。main、成功した CI、別担当者による今回の承認、
  同じ名前の本番 Worker、旧版の100%配信、同じ実行で作った候補のID・タグ・設定の照合で失敗したら切り替えず停止。
- ローカルの模擬 API テストのみ実施。GitHub Environment の作成、権限付与、
  Cloudflare へのアップロード・切替、Secrets の設定は未実施。
- バインディングの Secret は名称・種類を確認し値は読まない。候補が Secret を継承したことは
  配備候補の作成時に別途確認する。
- 参考: [GitHub Environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)、
  [Workers の個別権限](https://developers.cloudflare.com/workers/authorization/workers/)、
  [Cloudflare Version 作成](https://developers.cloudflare.com/api/workers/versions/methods/create/)。
