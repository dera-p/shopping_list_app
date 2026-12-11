# AGENTS.md — Kaimono List App

家族向けリアルタイム共有買い物リストアプリのリポジトリ地図。
フロントエンド（React + Vite + Tailwind CSS + LIFF）とバックエンド/インフラ（AWS CDK: S3, CloudFront, API Gateway, Lambda, DynamoDB）で構成される。

## 主要ディレクトリ構成

- `frontend/`: React 19 + Vite + Tailwind CSS v4 + `@line/liff`（ビルド出力先 `frontend/dist/`）
- `lambda/`: REST API を処理する Lambda ハンドラー（`lambda/index.ts`）
- `lib/`・`bin/`: AWS CDK スタック定義（`KaimonoListCdkStack`）およびエントリポイント
- `test/`: Jest テストスイート（`test/kaimono-list-cdk.test.ts`）
- `docs/`: 画面設計・API 仕様・インフラ構成・DB スキーマの詳細資料
- `.github/workflows/`: `master` push 時の OIDC 自動デプロイ（`deploy.yml`）とドキュメント生成
- `.agents/`・`.gemini/`: ガードレール設定（`hooks.json` / `safety_gate.py` / `settings.json`）とスキル群

## コア不変ルール

1. **公開 API 契約の保護**: `/lists/{listId}`・`/lists/{listId}/items/{itemId}` のインターフェースおよび CORS（`X-Line-User-Id` 含む）を無断で破壊しない。
2. **機密情報の保護**: `frontend/.env` や各種認証情報をコミット・露出・外部送信・無断編集しない。
3. **破壊的操作の禁止**: `git push --force`・`cdk destroy`・本番 DynamoDB（`KaimonoList`）削除を独断で実行しない。
4. **完了前の検証義務**: 変更対象に応じ `frontend` ビルド・CDK ビルド・`npx cdk synth`・テストを完了前に必ず実行する。
5. **日本語優先**: ドキュメント・コメント・コミットメッセージは日本語で簡潔明瞭に記述する（AWS IAM の `description` 等 ASCII 必須項目を除く）。

## オンデマンドスキル（段階的開示）

詳細手順はコンテキスト汚染を防ぐため、該当タスク着手時にのみ読み込むこと。

- **Issue 駆動の自動実装（Issue 起票〜実装〜PR 作成）**: [issue-driven-dev](.agents/skills/issue-driven-dev/SKILL.md)
- **設計・ディレクトリ責務・依存ルール**: [architecture](.agents/skills/architecture/SKILL.md)
- **検証コマンド・テスト・自己レビュー基準**: [testing-and-review](.agents/skills/testing-and-review/SKILL.md)
- **AWS CDK・GitHub Actions OIDC デプロイ手順**: [aws-cdk-deploy](.agents/skills/aws-cdk-deploy/SKILL.md)
- **LINE アップデートお知らせ送信手順**: [line-notify](.agents/skills/line-notify/SKILL.md)
