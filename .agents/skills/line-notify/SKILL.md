---
name: line-notify
description: >-
  買い物リストアプリの機能アップデートのお知らせを、LINE Messaging API（Multicast）経由で
  指定した個別 LINE ユーザーへ安全に送信するための手順を提供する。
  ユーザーが「LINEでアップデートを知らせて」「家族にLINEメッセージを送って」と依頼した際に使用する。
---

# LINE 機能アップデートお知らせ送信ガイド

## 前提設定（初回のみ・プロジェクトルート `.env`）

プロジェクトルートの `.env`（Git 管理外、テンプレートは `.env.example`）に以下を設定する：
- `LINE_CHANNEL_ACCESS_TOKEN`: Messaging API チャネルの長期アクセストークン
- `LINE_RECIPIENTS`: `"名前:Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx,名前2:Uyyyy..."` 形式
  - ※ 宛先の家族が公式アカウントを友だち追加している必要がある。
  - ※ LIFF チャネルと Messaging API チャネルが**同じプロバイダー配下**であれば、CloudWatch Logs（`/aws/lambda/KaimonoListApiHandler`）に出力された `LINE User ID:` の値をそのまま利用できる。

## 送信手順（必ず事前承認を挟むこと）

> [!IMPORTANT]
> **ユーザーの明示承認なしに本番の LINE 送信を実行してはならない。**
> 必ず「宛先」と「送信文面」をチャット上で提示して確認を取ってから送信する。

### 1. お知らせ文面の下書き作成
- 直近の変更履歴（`git log -n 10 --oneline` や直近のマージ済み PR）を確認し、家族に伝わりやすい親しみやすい日本語でアップデート内容をまとめる（アプリ URL `https://d2ram4vmfrjog4.cloudfront.net` や簡単な使い方を添える）。

### 2. ドライランで宛先・文字数・設定を検証
- Windows PowerShell 5.1 ではパイプ経由の日本語文字化けを防ぐため、一時 UTF-8 ファイルへ書き出して `--message-file` で渡す：
  ```powershell
  [System.IO.File]::WriteAllText("$env:TEMP\line-msg.txt", $msg)
  node scripts/send-line-update.mjs --to all --message-file "$env:TEMP\line-msg.txt" --dry-run
  ```
- トークンや完全な LINE User ID は絶対に画面・ログへ出力しない。

### 3. ユーザーへ文面と宛先を確認
- `--dry-run` の結果（宛先ラベル・人数）と実際の送信文面をユーザーに提示し、「この内容で送信してよろしいですか？」と確認する。

### 4. 承認後に本送信を実行
- ユーザーの承認を得たら `--dry-run` を外して実行する（安全ゲートにより本送信時は `force_ask` で再確認が掛かる）：
  ```powershell
  node scripts/send-line-update.mjs --to all --message-file "$env:TEMP\line-msg.txt"
  Remove-Item "$env:TEMP\line-msg.txt" -ErrorAction SilentlyContinue
  ```
- 送信結果（宛先人数・成功ステータス）を報告して完了する。

## 補助：CloudWatch Logs のアクセス済み ID をマスク確認するコマンド
完全な LINE User ID を端末やチャットログへ露出させないため、確認時はマスクして件数・末尾のみ参照する（`.env` へ登録する実 ID は AWS マネジメントコンソールの CloudWatch Logs `/aws/lambda/KaimonoListApiHandler` から直接確認してローカル設定すること）：
```powershell
aws logs filter-log-events --log-group-name /aws/lambda/KaimonoListApiHandler --filter-pattern '"LINE User ID:"' --limit 20 --query 'events[*].message' --output text | ForEach-Object { $_ -replace '(U[0-9a-f]{4})[0-9a-f]{24}([0-9a-f]{4})', '$1...$2' }
```
