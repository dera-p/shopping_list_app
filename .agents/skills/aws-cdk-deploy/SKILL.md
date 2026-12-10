---
name: aws-cdk-deploy
description: >-
  このリポジトリの AWS CDK デプロイおよび GitHub Actions OIDC 自動デプロイパイプラインの運用手順・安全制約を提供する。
  デプロイ作業、CI/CD ワークフロー修正、IAM OIDC ロール更新、GitHub Secrets 管理時に使用する。
---

# AWS CDK & GitHub Actions OIDC デプロイガイド

## 自動デプロイの仕組み

- **ワークフロー**: `.github/workflows/deploy.yml`
- **トリガー**: `master` ブランチへの push、または GitHub Actions からの手動実行（`workflow_dispatch`）
- **同時実行制御**: `concurrency.group: deploy-production`（`cancel-in-progress: false`）で CloudFormation の競合を防止
- **認証方式**: OIDC（長期アクセスキー不使用）
  - IAM ロール: `KaimonoListGitHubActionsDeployRole`（`lib/kaimono-list-cdk-stack.ts` で管理）
  - 信頼条件: `repo:dera-p/shopping_list_app:ref:refs/heads/master` に限定
  - リージョン: `ap-northeast-1`

## 必要な GitHub Secrets

| シークレット名 | 用途 |
| :--- | :--- |
| `AWS_ROLE_ARN` | `KaimonoListCdkStack` の出力 `GitHubActionsDeployRoleArn` |
| `VITE_LIFF_ID` | フロントエンドビルド時に注入する LINE LIFF ID |

## デプロイ時の安全ルール

1. **`cdk destroy` の厳禁**:
   - `WebsiteBucket`（S3）と `ShoppingListTable`（DynamoDB `KaimonoList`）は開発設定のまま `RemovalPolicy.DESTROY` になっている。スタック削除は本番データ消失につながるため絶対に実行しない。
2. **IAM ロールの `description` 制約**:
   - `AWS::IAM::Role` の `description` は ASCII / Latin-1 のみ許可される。日本語を含めるとデプロイ時にバリデーションエラー（400）でロールバックされる。
3. **ワークフロー変更時の GitHub 権限**:
   - `.github/workflows/` 配下を push するには認証トークンに `workflow` スコープが必要（未付与時は `gh auth refresh -h github.com -s workflow` + `gh auth setup-git`）。
4. **ローカルからの手動デプロイ手順（緊急時・初回セットアップ時）**:
   ```powershell
   Set-Location frontend; npm run build
   Set-Location ..; npm run build
   npx cdk diff
   npx cdk deploy
   ```
   - `cdk deploy` 実行前には必ずユーザーの確認を得て、`npx cdk diff` で意図しないリソース置換・削除がないか確認する。
