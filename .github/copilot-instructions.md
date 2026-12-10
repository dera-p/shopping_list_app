# Copilot Code Review Instructions

このリポジトリの PR レビュー時は、ルート直下の `AGENTS.md` および `.agents/skills/testing-and-review/SKILL.md` を併せて参照し、**日本語で**レビューコメントを記述してください。

## 1. 最優先チェック項目（`AGENTS.md` コア規約）
- **公開 API / インターフェースの破壊的変更禁止**: `/lists/{listId}`・`/lists/{listId}/items/{itemId}` のパス・HTTP メソッド・レスポンス型（`frontend/src/types.ts`）および CORS ヘッダー（`X-Line-User-Id` 含む）に無断の破壊的変更がないか確認する。
- **テスト・検証要件**: 機能追加・バグ修正・CDK スタック変更に対して、`test/kaimono-list-cdk.test.ts` のアサーション追加やビルド整合（`frontend` / CDK `tsc`・`cdk synth`）が担保されているか確認する。
- **インフラ固有制約**: AWS IAM Role の `description` 等 ASCII 必須項目に非 ASCII 文字が含まれていないか、また `KaimonoList`（DynamoDB）や `WebsiteBucket`（S3）の意図しない置換・削除を招く変更がないか確認する。

## 2. セキュリティ & エッジケース重点チェック
- **機密情報・権限**: `frontend/.env`、API キー、認証トークン、AWS アカウント固有情報、ローカル絶対パス（`C:\Users\...` / `/Users/...`）のハードコードやコミット混入がないか。
- **インジェクション & 入力値検証**: DynamoDB クエリ／式属性、シェルコマンド、HTML/JSX、JSON パース（`event.body` 等）におけるインジェクションリスクや入力バリデーション漏れがないか。
- **エッジケース**: `null` / `undefined`、空配列・空文字、ゼロ除算、境界値、非同期処理（`fetch` / DynamoDB / LIFF 初期化）のエラーハンドリング漏れがないか。

## 3. 指摘スタイル
- 抽象的な指摘を避け、**該当箇所・問題となるシナリオ・具体的な修正コード案**をセットで提示する。
- 軽微な好みの問題より、バグ・セキュリティ・API 互換性・テスト不足を優先して指摘する。
