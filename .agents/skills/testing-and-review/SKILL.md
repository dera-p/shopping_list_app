---
name: testing-and-review
description: >-
  このリポジトリにおけるビルド、型チェック、CDK 合成検証、テスト実行手順、および変更完了前の自己レビュー基準を提供する。
  コード編集後の検証、PR 準備、バグ修正の最終確認時に使用する。
---

# テスト・検証・完了前レビュー手順

## 1. 検証コマンド一覧（Windows PowerShell 5.1 / POSIX 共通の考え方）

> [!NOTE]
> Windows PowerShell 5.1 環境では `&&` ではなく `;` と `$LASTEXITCODE` チェックを使用する。

### フロントエンド（型チェック + プロダクションビルド）
```powershell
Set-Location frontend
npm run build
```
- 内部で `tsc && vite build` が実行され、TypeScript 型エラーと Vite バンドルエラーを同時に検証できる。

### バックエンド / CDK（TypeScript ビルド + CloudFormation 合成）
```powershell
npm run build
npx cdk synth --quiet
```
- `npm run build` (`tsc`) で `lib/`・`bin/`・`lambda/` の型整合を確認する。
- `npx cdk synth --quiet` で Lambda の `esbuild` バンドルと CloudFormation テンプレート生成を検証する。

### ユニットテスト（Jest）
```powershell
npm test
```
- `jest.config.cjs` に基づき `test/**/*.test.ts` を実行する。

### インフラ変更時の差分確認（AWS 認証済み環境）
```powershell
npx cdk diff
```

## 2. 現状の注意点（未整備領域）

- `test/kaimono-list-cdk.test.ts` では `KaimonoListCdkStack` の主要リソース（DynamoDB / Lambda / S3 / API Gateway / GitHub OIDC ロール）を CDK Assertions で検証している。新機能追加時は対応するテストを追加する。
- `frontend/` には ESLint 設定ファイル（`.eslintrc*` / `eslint.config.*`）が未配置のため、`npm run lint` はそのままでは動作しない。型安全性は `npm run build`（`tsc`）で担保する。
- ルート `package.json` は `@types/node@22.7.9` と `vite@7.2.2` の peerDependency 競合があるため、CI 等でクリーンインストールする際は `npm ci --legacy-peer-deps` を使用する。

## 3. 変更完了前の自己レビュー基準

完了報告の前に以下をすべて確認する：

1. **ビルド・合成の通過**: 変更領域に応じた検証コマンドを実行し、終了コード `0` を確認したか。
2. **API / CORS 整合性**: `frontend/src/App.tsx` と `lambda/index.ts` のパス・メソッド・ヘッダー・レスポンス型が一致しているか。
3. **機密情報チェック**: `git status` と `git diff` を確認し、`.env`・API キー・トークン・個人認証情報が含まれていないか。
4. **ロックファイル互換性**: `package-lock.json` を更新した場合、GitHub Actions（`ubuntu-latest`）の `npm ci` に必要な Linux 向けオプショナル依存が欠落していないか。
5. **AWS 制約チェック**: IAM Role の `description` 等、CloudFormation が ASCII のみを許可するフィールドに日本語を入れていないか。
