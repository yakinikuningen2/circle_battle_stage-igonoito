# フロントエンド Cloudflare 配備 PoC（#50）

## 現状と選定

- Next.js の静的出力は未登録の動的作品 URL を生成できない。画像なし作品を含む既存画面や直接 URL を維持するため、動的処理に対応する Workers 方式を検証した。
- OpenNext は Windows のシンボリックリンク作成が `EPERM` となりビルドできなかった。Linux 環境での比較は未実施。
- vinext の Workers ビルドを比較候補として使用し、チームの staging で画面と API 連携を確認した。vinext はベータ版で、正式採用はチームの構成合意後に判断する。
- 詳細画面の PR #63 と配信基盤の PR #57 はマージ済み。本 PoC にも最新 main の変更を取り込んだ。フロントエンドのリアルタイム更新 #17 は別ブランチで実装中。

## 確認結果（2026-12-13）

- PR #63 の `5843e56`、#17 の `d6862f6` のフロントエンド変更と main のイベント契約を含む PoC をチーム用 `logeek-frontend-staging` に配備した（Worker version `7f100402-2fb2-4491-a92f-1eaea57386e0`、互換日付 `2026-11-23`）。これは複数ブランチを重ねた検証ビルドであり、単一のコミットではない。
- staging で一覧・技術マップを表示し、ブラウザーで一覧からの遷移と再読み込み、未登録の作品 ID に対する 404 を確認した。
- Backend staging `/health`・`/api/posts` と CORS を確認。staging に登録済みの実作品 2 件をブラウザーから取得し、390px 幅でカード・詳細モーダル・詳細 URL・再読み込みを確認した。実在作品の HTTP 応答は 200、未登録作品は 404。
- 同一アカウントの Backend Worker をサーバー側から取得するため `global_fetch_strictly_public` を設定した後、未登録の有効形式 ID は 500 から 404 になった。
- 一時的に有効化されたバージョンプレビュー URL は無効に戻し、API で `previews_enabled: false` を確認した。
- Backend staging に main `b13f19f` を配備し（Worker version `6b620bcb-4706-4a91-bc5e-0efb7a7a229e`）、ヘルス・一覧 API・CORS と WebSocket の `connected` / ping・pong を確認した。
- ローカルの検証用 API と #17 の画面で、作品の追加が再読み込みなしで反映されること、切断中の更新が再接続後に同期されることを実ブラウザーで確認した。staging では実ブラウザーから WebSocket を切断し、再接続後に一覧 API が再取得されることを確認した。
- staging では作品 2 件を取得した状態で WebSocket を切断し、再接続後に一覧 API の再取得と作品の表示維持を確認した。実作品の更新時に `post.updated` 通知を受信した。更新通知に伴う画面の自動反映は直接確認しておらず、実トラフィックでの CPU・無料枠内の継続運用も未検証。#50 は完了していない。
- 更新通知に伴う画面の反映について、ユーザーからチーム側で確認済みとの連絡を受けた。具体的な確認手順や結果の詳細は未取得で、上記のこちら自身の観測とは区別する。
- この PoC は互換日付 `2026-11-23` を指定する。固定されたローカル workerd が `2026-12-10` をサポートしないためで、ローカルプレビューと実クラウドでトップ 200 と未登録作品 404 を確認した。

## 再現手順

この設定は実験用であり、通常の `pnpm dev` / `pnpm build` を変更しない。対象アカウントや上書き先を確認せず配備しない。本番移行の手順ではない。

1. リポジトリで `pnpm install --frozen-lockfile` を実行する。Node.js のバージョンはリポジトリ指定に従う。
2. 検証用 API の HTTPS URL を `NEXT_PUBLIC_API_URL` に設定する。ブラウザー公開値なので秘密情報を入れない。Backend の CORS はフロントの検証用 Origin を許可する。
3. `pnpm --filter @logeek/frontend run build:workers-poc` でビルドし、`pnpm --filter @logeek/frontend run preview:workers-poc` でローカルプレビューする。ローカル API を使う場合、API 側の CORS はプレビューの Origin を許可する。
4. 配備する場合は `apps/frontend/cloudflare.config.ts` の Worker 名、認証済み Cloudflare アカウント、配備先の環境を確認し、チームで決めた検証用 Worker を指定する。既定名 `logeek-frontend-poc` は既存 staging を指さない。`pnpm --filter @logeek/frontend exec cf deploy --prebuilt --no-provision` を実行する。
5. 一覧・動的詳細・直接 URL・再読み込み・404・API と CORS を確認する。#17 と #57 の導入後、更新通知と再接続時の最新状態取得を検証する。

この設定は `previewUrls: false` を指定する。CLI の操作後も既存の Workers.dev とバージョンプレビューの設定を確認する。`global_fetch_strictly_public` は Worker の fetch の振る舞いに影響するため、他の接続を追加する際は再検証する。

## 無料枠と残存リスク

Workers の無料枠にはリクエスト数や CPU 時間などの制限がある。詳細と最新の数値は [Cloudflare Workers の制限](https://developers.cloudflare.com/workers/platform/limits/) を確認する。今回の疎通だけでは本番での性能を保証できない。使用量とエラーを監視し、有料プランへの変更や本番切替はチームの判断を経る。

vinext、Next.js、Cloudflare の互換性と実ページの操作、共有アカウントの権限・CI・障害時の切り戻しも正式移行前に確認する。検証用 API やダミーデータを本番ビルドへ含めない。
