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
   個別 Worker の権限で必要な API を利用できない場合は、権限を広げずに停止。
4. リポジトリ変数 LOGEEK_PRODUCTION_DEPLOY_ENABLED は未設定のままにする。
   検証用の Worker と Environment に別の資格情報を使い、同等の手順をそれぞれ先に確認する。
   本番のトークンを使わない Plan、他人承認、自己承認または承認なしの拒否、対象の照合、
   新旧バージョンの照合、配備後の読み戻しを確認。実環境検証と別途の有効化承認後だけ true を設定。
   オフに戻す場合は変数を削除し、待機中・未完了の実行もキャンセルする。

## リリースの流れ

1. 配備候補を準備する担当者が、CI 成功済みの最新 main の正確なコミットから
   **本番設定を保った不活性バージョン**を作り、Cloudflare の version tag に完全なコミット SHA を付ける。
   Bot・Backend は Wrangler の versions upload、Frontend は Vinext / Cloudflare Build Output
   から versions create --prebuilt の手順を、対象 Worker と CLI バージョンごとに事前に確認する。
   通常の deploy コマンドで候補を作らない。ここで使う公開環境の URL、Backend 接続先、
   OAuth、既存 Secret の継承、DB 接続、公開上のバインディングをリリース担当者が確認する。
   いまのリポジトリ既定設定はそのまま本番向けではないため、**候補のビルド・アップロードはこの Workflow に含めない**。
   タグは照合用で、バイナリがその SHA から生成されたことの暗号学的証明ではない。
   信頼済みの作成経路、ビルドログ、対象設定、Version ID をレビューに添付する。
2. メンバーが GitHub → Actions → LoG production release → Run workflow で main と対象を選び、
   候補 ID と現在 100% 配信中の ID を入力する。apply を外したまま実行すれば Cloudflare には接続せず、
   main と CI を確認するだけ。候補は使い回さず、main または現行版が変わったら作り直す。
3. 本番に出すときだけ apply を選ぶ。GitHub の別担当者が SHA、対象、候補と現行、互換性、
   戻し方を確認し承認する。切替処理は GitHub の承認履歴と承認者を読み戻し、
   指定 Worker、直前版、候補タグとバインディング等が一致する場合のみ1回だけ切り替える。
   3つ同時に切り替えない。関連変更の順序は個別のリリースに明記し、後方互換があることを確認。
4. Cloudflare の配信比率と Version ID を確認し、対象ごとに読み取り中心の動作確認をする。
   Frontend は表示・一覧・Discord OAuth の導線、Backend は /health と公開一覧、
   Bot は検証済みの既存コマンドの応答。不明な出力や失敗後はリトライせず、先に実際の配信状態を読む。
   戻すときは別担当者と合意の上、Cloudflare の承認済み運用で手順2に記録した直前版へ戻す
   （この Workflow は古い SHA のロールバックを自動実行しない）。

## この下書きの状態

- ワークフローは手動実行のみで、自動配備は設定しない。main、成功した CI、別担当者による今回の承認、
  同じ名前の本番 Worker、旧版の100%配信、候補のタグと設定の確認で失敗したら停止。
- ローカルの模擬 API テストのみ実施。GitHub Environment の作成、権限付与、
  Cloudflare へのアップロード・切替、Secrets の設定は未実施。
- バインディングの Secret は名称・種類を確認し値は読まない。候補が Secret を継承したことは
  配備候補の作成時に別途確認する。
- 参考: [GitHub Environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)、
  [Workers の個別権限](https://developers.cloudflare.com/workers/authorization/workers/)、
  [Cloudflare Version 作成](https://developers.cloudflare.com/api/workers/versions/methods/create/)。
