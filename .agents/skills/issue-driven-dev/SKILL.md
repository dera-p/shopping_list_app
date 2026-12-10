---
name: issue-driven-dev
description: >-
  ユーザーからアプリの機能追加・改善・バグ修正の要望を受け取った際に、
  GitHub Issue の起票から作業ブランチ作成、実装、ローカル検証、PR 作成（Closes #N）、
  Copilot Code Review 対応までを一気通貫で自動実行する標準ワークフロー。
  アプリの改善要望や新機能開発・不具合修正の依頼を受けたら最優先で使用する。
---

# Issue 駆動自動実装ワークフロー（Antigravity ローカル実装版）

ユーザーからやりたいこと（機能追加・UI/API 改善・バグ修正等）を伝えられたら、**マージ以外の全工程（Issue 起票 → 実装 → 検証 → PR 作成）をノンストップで実行**する。

> [!IMPORTANT]
> **`master` ブランチへのマージは絶対に行わない。**
> `master` マージと同時に AWS 本番環境へ自動デプロイされるため、最終マージは必ずユーザーが GitHub 上で確認して実行する。

---

## 実行手順

### 1. 要件整理（最小限の確認）
- 仕様が明確であれば質問せず即 Step 2 へ進む。
- ユーザーの意思決定が不可欠な分岐（デザイン方針・破壊的変更の有無・外部サービス選定等）がある場合のみ、着手前に簡潔に確認する。

### 2. GitHub Issue の起票
- `gh issue create` で日本語タイトル・構造化本文の Issue を作成し、発行された Issue 番号（`<N>`）を取得する。
- ラベルは変更種別に応じて付与する（新機能/改善: `enhancement`、不具合修正: `bug`、ドキュメント: `documentation`）。
- 本文テンプレート（必須項目）:
  ```markdown
  ## 概要・目的
  - 何を解決・改善するか

  ## 変更対象レイヤー
  - [ ] Frontend (`frontend/`)
  - [ ] Backend Lambda (`lambda/`)
  - [ ] Infrastructure CDK (`lib/`)
  - [ ] Tests / Docs (`test/`, `docs/`)

  ## 受け入れ条件（Acceptance Criteria）
  - [ ] 具体的な完了条件 1
  - [ ] 具体的な完了条件 2
  - [ ] フロントエンドビルド・CDK 合成・Jest テストが全件パスすること

  ## 対象外（スコープ外）
  - 今回変更しない範囲
  ```

### 3. 作業ブランチの作成
- 最新の `origin/master` から Issue 番号入りのブランチを作成する：
  - 機能追加・改善: `feat/issue-<N>-<short-slug>`
  - バグ修正: `fix/issue-<N>-<short-slug>`
  ```powershell
  git fetch origin
  git checkout -b feat/issue-<N>-<short-slug> origin/master
  ```

### 4. 実装とローカル検証
- 必要に応じて `architecture` / `testing-and-review` スキルを参照して実装する。
- 変更完了前に以下の検証コマンドをすべて実行し、終了コード `0` を確認する：
  ```powershell
  Set-Location frontend; npm run build
  Set-Location ..; npm run build
  npx cdk synth --quiet
  npm test
  ```
- テストを追加できる変更（CDK リソース追加、ビジネスロジック追加等）では、原則単体テストも併せて追加する。

### 5. コミット & 作業ブランチへの Push
- `git status` と `git diff` で機密情報・不要ファイル・ローカル絶対パスの混入がないか確認する。
- 日本語で簡潔なコミットメッセージを作成し、作業ブランチへ push する（作業ブランチへの通常 push は安全ゲートで自動許可される）：
  ```powershell
  git add <対象ファイル>
  git commit -m "<変更内容の要約> (#<N>)"
  git push -u origin <branch-name>
  ```

### 6. PR 作成（`Closes #<N>`）
- ベースブランチを `master` にして PR を作成する。本文先頭に `Closes #<N>` を必ず含める。
  ```powershell
  gh pr create --base master --title "<日本語PRタイトル>" --body "..."
  ```
- 本文には以下を含める：
  - `Closes #<N>`
  - 変更内容の要約
  - 受け入れ条件のチェック状況
  - ローカル検証結果（ビルド / `cdk synth` / `npm test`）
  - 動作確認ポイント（ユーザーが見るべき点）

### 7. 完了報告と Copilot Code Review 対応
- PR を作成すると GitHub 上で **CI（`.github/workflows/ci.yml`）** と **Copilot Code Review** が自動実行される。
- ユーザーへ以下を簡潔に報告して完了とする：
  - 作成した **Issue URL** と **PR URL**
  - 実装内容とローカル検証結果
  - 「CI と Copilot Code Review を確認のうえ、問題なければマージしてください（マージすると自動で AWS デプロイされます）。Copilot のレビュー指摘を反映したい場合はお知らせください。」
- ユーザーからレビュー指摘の対応を依頼された場合は、以下でレビューコメントを取得し、妥当な指摘を修正コミット→同じ作業ブランチへ push する：
  ```powershell
  gh api repos/dera-p/shopping_list_app/pulls/<PR番号>/comments
  ```
