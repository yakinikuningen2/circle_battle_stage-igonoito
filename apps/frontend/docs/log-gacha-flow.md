# LOG Web お題ガチャ

- LOG の「お題ガチャ」ボタン、または Discord の `/gacha` が返す `/?gacha=1` で同じモーダルを開く。Discord Activities の起動・描画はこの Web 経路に依存しない。
- 既存の公開挑戦一覧は、「決定」でサーバーから登録成功が返ってから再取得する。抽選・カプセル開封は登録しない。通知だけ失敗した場合は、登録済みと通知失敗を区別して表示する。
- `src/app/api/gacha/[action]/route.ts` は、許可したアクションだけ `NEXT_PUBLIC_API_URL` のバックエンドへ転送する。同一オリジンの Cookie と OAuth リダイレクトが必要なため、クライアントからバックエンドの認証 API を直接呼ばない。OAuth のコールバックには LOG の `/api/gacha/callback` を指定する。Frontend に Discord クライアントシークレットを設定しない。
- `log-gacha.test.tsx` と `log-gacha-proxy.test.ts` は、入口、演出状態、セッション Cookie、リダイレクト、同一オリジンの契約を検証する。ローカル確認ではブラウザを `/?gacha=1` から開き、テスト用認証・メモリ内 DB で抽選→カプセルを開く→決定→「開発中」を確認する。実サーバーや実 Discord へは書き込まない。
