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
- ローカルでは `feature/17-realtime-posts` の `d6862f6` を Next.js の開発サーバーで起動し、ローカルの検証用 API とブラウザーで、作品の追加が再読み込みなしで反映されること、切断中の更新が再接続後に同期されることを確認した。これは main 単独ではない。staging は上記の複合ビルドで、実ブラウザーから WebSocket を切断し、再接続後に一覧 API が再取得されることを確認した。
- staging では作品 2 件を取得した状態で WebSocket を切断し、再接続後に一覧 API の再取得と作品の表示維持を確認した。実作品の更新時に `post.updated` 通知を受信した。更新通知に伴う画面の自動反映は直接確認しておらず、実トラフィックでの CPU・無料枠内の継続運用も未検証。#50 は完了していない。
- 更新通知に伴う画面の反映について、ユーザーからチーム側で確認済みとの連絡を受けたが、具体的な確認範囲・手順は未取得。レビュアーのローカル main ではリロードによる更新のみ確認されており、main 単独の自動反映を確認したとは扱わない。
- この PoC は互換日付 `2026-11-23` を指定する。固定されたローカル workerd が `2026-12-10` をサポートしないためで、ローカルプレビューと実クラウドでトップ 200 と未登録作品 404 を確認した。

## 再現手順

この設定は実験用であり、通常の `pnpm dev` / `pnpm build` を変更しない。対象アカウントや上書き先を確認せず配備しない。本番移行の手順ではない。

1. `node --version` でバージョンを確認する。固定した `cf` 1.1.0 の `engines` は `^22.23.0 || ^24.22.0 || ^26.12.0`。このリポジトリの Node.js 指定との共通範囲は **22.23.0 以上の 22 系**または **24.22.0 以上の 24 系**。26 系はリポジトリ指定外。過去の Node.js 24.16.0 での動作記録は要件を満たすことを意味しない。その後 `pnpm install --frozen-lockfile` を実行する。
2. **ビルド前に**認証済みアカウント、環境、`apps/frontend/cloudflare.config.ts` の Worker 名、API URL を確認し、チームで決めた検証用の組み合わせを確定する。既定名 `logeek-frontend-poc` は共有 staging とは別。検証用 API の HTTPS URL を `NEXT_PUBLIC_API_URL` に設定する。ブラウザー公開値なので秘密情報を入れない。Backend の CORS は検証用フロントの Origin を許可する。
3. `pnpm --filter @logeek/frontend run build:workers-poc` を実行する。Worker 名・設定・公開 API URL を変える場合は、この手順から再ビルドする。`pnpm --filter @logeek/frontend run preview:workers-poc` でローカルプレビューする場合、ローカル API 側の CORS はプレビューの Origin を許可する。
4. **実配備前に成果物と対象を照合する。**リポジトリのルートで次を実行し、出力された `name` が手順 2 の承認済み Worker 名と完全に一致し、`compatibilityDate`・`compatibilityFlags`・`previewUrls` が意図どおりであることを目視確認する。差異があれば中止し、設定を修正して再ビルドする。`--prebuilt` はビルド済み成果物を使うため、ビルド後に設定ファイルだけ変更しても配備先は変更されない。

   ```sh
   node -e "const c=require('./apps/frontend/.cloudflare/output/v1/workers/default/worker.config.json'); console.log(JSON.stringify({name:c.name,compatibilityDate:c.compatibilityDate,compatibilityFlags:c.compatibilityFlags,previewUrls:c.previewUrls}, null, 2))"
   ```

5. `pnpm --filter @logeek/frontend exec cf deploy --prebuilt --dry-run --no-provision` を実行し、成功と成果物・バインディングの内容を確認する。ドライランはリモートの配備先・アカウントの正しさを保証しないため、手順 2 と 4 の照合を省略しない。Worker 名、環境、API URL、アカウントのいずれかを変更したら、ビルドからドライランまで再実行する。
6. チームで確認した検証先への配備を行う場合のみ、同じアカウントと成果物で `pnpm --filter @logeek/frontend exec cf deploy --prebuilt --no-provision` を実行する。実配備後は一覧・動的詳細・直接 URL・再読み込み・404・API と CORS を確認する。#17 の導入後、更新通知と再接続時の最新状態取得を検証する。

この設定は `previewUrls: false` を指定する。CLI の操作後も既存の Workers.dev とバージョンプレビューの設定を確認する。`global_fetch_strictly_public` は Worker の fetch の振る舞いに影響するため、他の接続を追加する際は再検証する。

## 無料枠と残存リスク

Workers の無料枠にはリクエスト数や CPU 時間などの制限がある。詳細と最新の数値は [Cloudflare Workers の制限](https://developers.cloudflare.com/workers/platform/limits/) を確認する。今回の疎通だけでは本番での性能を保証できない。使用量とエラーを監視し、有料プランへの変更や本番切替はチームの判断を経る。

vinext、Next.js、Cloudflare の互換性と実ページの操作、共有アカウントの権限・CI・障害時の切り戻しも正式移行前に確認する。検証用 API やダミーデータを本番ビルドへ含めない。
