# 公開作品詳細 API（#65）

`GET /api/posts/:id` は認証不要。既存の一覧と同じ CORS 設定を使う。パスの `id` は UUID で、大文字も受け付けて小文字に正規化する。

| HTTP | 応答                                                       |
| ---- | ---------------------------------------------------------- |
| 200  | 一覧の `posts[]` の 1 要素と同じ `PostResponse` を直接返す |
| 400  | UUID 不正（`BAD_REQUEST`）                                 |
| 404  | 未登録または削除済み（`NOT_FOUND`）                        |
| 500  | DB 障害や応答検証エラー（`INTERNAL_SERVER_ERROR`）         |

成功例

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440002",
  "title": "作品",
  "url": "https://example.com/work",
  "comment": "説明",
  "status": "wip",
  "tags": ["Hono", "Next.js"],
  "ogpImageUrl": null,
  "createdAt": "2026-12-08T10:00:00.000Z",
  "updatedAt": "2026-12-08T10:00:00.000Z"
}
```

タグは手動・自動をまとめて名前順に返す。タグなしは `[]`。投稿者の Discord ID、タグの取得元、編集用の `manualTags` は含まない。エラーは共通の `apiErrorResponseSchema` に従う。

## フロント担当 A への引き継ぎ（#50）

Backend 配備後に詳細ページの全件取得と ID 検索を個別取得に切り替え、成功時は `postResponseSchema` で検証する。API の 404 は詳細ページ側で処理し、直接アクセス時に Web ページ自体が HTTP 404 を返すことも確認する。500 や通信失敗は取得エラーとして扱う。

## Staging 比較（#64、未計測）

承認後、同一バージョン・同一データで既存の同じ作品を対象に、一覧取得後の ID 検索と個別取得で結果が一致することを確認する。初回を分けて各 30 回交互に GET し、作品数・対象タグ数・Worker の CPU 時間（中央値、p95）・非圧縮 JSON のバイト数・エラー数を記録する。ブラウザ側の検索時間は Worker CPU に含めない。
