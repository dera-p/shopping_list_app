---
name: issue-driven-dev
description: >-
  ユーザーからアプリの機能追加・改善・バグ修正の要望を受け取った際に、
  GitHub Issue 起票 → 作業ブランチ作成 → 実装・ローカル検証 → PR 作成 →
  CI/Copilotレビュー自動監視・指摘修正 → Antigravity上での承認取得 →
  PRマージ＆AWS本番デプロイ完了通知までを Antigravity 上だけで完結させる標準ワークフロー。
  アプリの改善要望や新機能開発・不具合修正の依頼を受けたら最優先で使用する。
---

# Issue 駆動自動実装ワークフロー（Antigravity 完結・通知ベース）

開発者が GitHub ブラウザ画面を開かずに **Antigravity の通知とチャットだけで開発〜本番反映まで完結できる** ことを目的とする。

> [!IMPORTANT]
> **`gh pr merge`（`master` へのマージ）だけは、必ず Antigravity チャット上でユーザーの明示承認を得てから実行する。**
> `master` マージと同時に AWS 本番環境へ自動デプロイされるため、PR 作成〜CI/レビュー確認までは自動実行し、マージ直前で一度ユーザーへ確認通知を出す。

---

## 実行手順

### 1. 要件整理（最小限の確認）
- 仕様が明確であれば質問せず即 Step 2 へ進む。
- ユーザーの意思決定が不可欠な分岐（UI/UX の方向性・破壊的変更の有無・外部サービス選定等）がある場合のみ、着手前に簡潔に確認する。

### 2. GitHub Issue の起票
- `gh issue create` で日本語タイトル・構造化本文の Issue を作成し、発行された Issue 番号（`<N>`）を取得する。
- ラベルは種別に応じて付与する（新機能/改善: `enhancement`、不具合修正: `bug`、ドキュメント: `documentation`）。
- 本文には以下を含める：
  - `## 概要・目的`
  - `## 変更対象レイヤー`（Frontend / Backend Lambda / Infrastructure CDK / Tests・Docs）
  - `## 受け入れ条件（Acceptance Criteria）`（チェックリスト形式）
  - `## 対象外（スコープ外）`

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
- 変更完了前に以下をすべて実行し、終了コード `0` を確認する：
  ```powershell
  Set-Location frontend; npm run build
  Set-Location ..; npm run build
  npx cdk synth --quiet
  npm test
  ```
- テスト追加が可能な変更では、原則単体テストも併せて追加する。

### 5. コミット & 作業ブランチへの Push
- `git status` と `git diff` で機密情報・不要ファイル・ローカル絶対パスの混入がないか確認する。
- 日本語で簡潔なコミットメッセージを作成し、作業ブランチへ push する（作業ブランチへの通常 push は安全ゲートで自動許可）：
  ```powershell
  git add <対象ファイル>
  git commit -m "<変更内容の要約> (#<N>)"
  git push -u origin <branch-name>
  ```

### 6. PR 作成（`Closes #<N>`）
- ベースブランチを `master` にして PR を作成する（本文先頭に `Closes #<N>` を必須記載）。
  ```powershell
  gh pr create --base master --title "<日本語PRタイトル>" --body "..."
  ```

### 7. CI & Copilot Code Review の自動監視と指摘対応（Antigravity バックグラウンド）
- PR 作成後、GitHub 画面を見に行かせず、Antigravity 側で以下を自動確認する：
  1. **PR CI Check の完了待機**:
     ```powershell
     gh pr checks <PR番号> --watch
     ```
     - CI が失敗した場合はログを確認して自動修正 → コミット → push → 再検証する。
  2. **Copilot Code Review の確認**（最大 3 分待機してタイムアウト時は無限待ちしない）:
     ```powershell
     gh event listen --resource https://github.com/dera-p/shopping_list_app/pull/<PR番号> --event com.github.pull_request.review.submitted.v1 --timeout 180s
     gh api repos/dera-p/shopping_list_app/pulls/<PR番号>/reviews
     gh api repos/dera-p/shopping_list_app/pulls/<PR番号>/comments
     ```
     - 妥当なバグ・セキュリティ・エッジケース・アクセシビリティ指摘があれば **自動で修正コミット→再 push→CI 再確認** を行う。
     - 仕様判断を伴う指摘は、修正せずユーザーへの確認事項として要約する。

### 8. Antigravity 上でのマージ承認依頼（通知ポイント）
- 報告の直前に `pulls/<PR番号>/reviews` と `comments` を再取得し、遅延到着した Copilot レビューがないか最終確認する。
- CI 全パス＆Copilot レビュー確認が終わったら、ユーザーへ以下を簡潔に報告し、Antigravity 上でマージ可否を尋ねる：
  - Issue 番号・PR 番号と変更内容の要約（ファイルリンク付き）
  - ローカル検証・PR CI・Copilot レビュー結果（自動修正した指摘があればその内容）
  - **「この内容で `master` へマージして本番デプロイしてよろしいですか？」**

### 9. 承認後のマージ & 本番デプロイ完了通知
- ユーザーが Antigravity 上で承認（「はい」「マージして」等）したら、**`gh pr merge` を実行する直前に必ず `pulls/<PR番号>/reviews` をもう一度確認**し、承認待ちの間に遅延到着した未対応の Copilot 指摘があればマージを止めて先に報告・修正する。
- 未対応レビューがなければ以下を実行する：
  1. PR マージ＆リモートブランチ削除、ローカル `master` 同期：
     ```powershell
     gh pr merge <PR番号> --merge --delete-branch
     git checkout master
     git pull --ff-only origin master
     ```
  2. 自動起動する `Deploy to AWS` ワークフローを完了まで監視：
     ```powershell
     gh run list --workflow=deploy.yml --limit 1
     gh run watch <RUN_ID> --exit-status
     ```
  3. 本番デプロイ完了（および必要に応じて確認 URL）を Antigravity 上でユーザーへ最終通知して完了する。
