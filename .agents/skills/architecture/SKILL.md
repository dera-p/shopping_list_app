---
name: architecture
description: >-
  このリポジトリ（Kaimono List App）のアーキテクチャ、ディレクトリ責務、コンポーネント間の依存関係ルール、
  およびフロントエンド/Lambda/CDK/DynamoDB の設計パターンを提供する。
  機能追加、リファクタリング、API 変更、インフラ構成変更の設計時に使用する。
---

# アーキテクチャ & 依存関係ガイド

## システム全体像

```text
[Browser / LINE LIFF]
   │  HTTPS (SPA配信)
   ▼
[CloudFront] ──► [S3 WebsiteBucket] (frontend/dist をデプロイ)
   │  REST API (X-Line-User-Id ヘッダー付与)
   ▼
[API Gateway (/prod)] ──► [Lambda: KaimonoListApiHandler (lambda/index.ts)]
                                │
                                ▼
                     [DynamoDB: KaimonoList]
                     (PK: listId, SK: itemId)
```

## ディレクトリ責務

| パス | 責務 | 主なファイル |
| :--- | :--- | :--- |
| `frontend/src/` | React SPA UI、5秒間隔のポーリング同期、LIFF 初期化と `X-Line-User-Id` 付与 | `App.tsx`, `ShoppingList.tsx`, `ShoppingListItem.tsx`, `AddItemForm.tsx`, `types.ts` |
| `lambda/` | API Gateway プロキシ統合ハンドラー（CRUD + `OPTIONS` CORS 応答 + CloudWatch への LINE ID ログ出力） | `index.ts` |
| `lib/`・`bin/` | AWS CDK インフラ定義（S3, CloudFront, DynamoDB, Lambda, API Gateway, GitHub OIDC ロール） | `lib/kaimono-list-cdk-stack.ts`, `bin/kaimono-list-cdk.ts` |
| `docs/` | 設計ドキュメント群（必要な時だけ参照する詳細資料） | `docs/api/api-spec.md`, `docs/infra/architecture.md`, `docs/infra/db-schema.md`, `docs/design/*.md` |

## 依存関係ルールと不変条件

1. **フロントエンド ↔ バックエンドの API 契約**
   - `frontend/src/App.tsx` と `lambda/index.ts` は REST パスとレスポンス型（`frontend/src/types.ts`）で疎結合に連携する。
   - エンドポイント一覧:
     - `GET /lists/{listId}`
     - `POST /lists/{listId}/items`
     - `GET / PUT / DELETE /lists/{listId}/items/{itemId}`
     - `OPTIONS`（全リソースで `apiLambda` が処理）
   - カスタムヘッダー（例: `X-Line-User-Id`）を追加・変更する場合は、必ず `lambda/index.ts` 側の CORS `Access-Control-Allow-Headers` と整合させる。
2. **フロントエンドビルド成果物と CDK の依存**
   - `lib/kaimono-list-cdk-stack.ts` の `BucketDeployment` は `./frontend/dist` を参照する。
   - CDK の `synth` / `deploy` 前に `frontend` のビルドが完了している必要がある。
3. **Lambda バンドル規則**
   - `NodejsFunction` は `esbuild` で `lambda/index.ts` をバンドルし、`@aws-sdk` は外部モジュール（ランタイム同梱）として扱う。
   - ルートの `package.json` は `"type": "module"` であり、`.gitignore` によりコンパイル済みの `*.js` / `*.d.ts` は Git 管理対象外。
4. **環境変数と機密情報**
   - フロントエンドは `VITE_LIFF_ID` をビルド時にインライン展開する（ローカルは `frontend/.env`、CI は GitHub Secrets `VITE_LIFF_ID`）。
   - `frontend/.env.example` のみ Git 管理し、実値を含む `.env` は絶対にコミットしない。

## 詳細ドキュメントへのポインタ

さらに詳しい仕様が必要な場合のみ以下を参照する：
- API 詳細: `docs/api/api-spec.md`
- DB スキーマ: `docs/infra/db-schema.md`
- インフラ構成: `docs/infra/architecture.md`
- 画面設計・遷移: `docs/design/screen-design.md`, `docs/design/screen-transition.md`
