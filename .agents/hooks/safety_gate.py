#!/usr/bin/env python3
"""
PreToolUse 安全ゲートフック（プロジェクト共有版：Antigravity / Gemini CLI 両対応）

ツール実行直前に標準入力から JSON ペイロードを受け取り、
決定論的ルール（deny > force_ask > ask > allow）で安全性を評価する。
想定外の入力やパースエラー時もクラッシュせず、安全側（force_ask）へフォールバックする。
"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys
from typing import Any

# 保護ブランチ（直接プッシュ時に確認を要求する対象）
PROTECTED_BRANCHES = {"main", "master"}

# git push で後続の1引数を値として消費するオプション
GIT_PUSH_VALUE_OPTS = {"-o", "--push-option", "--repo", "--receive-pack", "--exec"}

# send-line-update.mjs で後続の1引数を値として消費するオプション
LINE_NOTIFY_VALUE_OPTS = {"--to", "--message", "-m", "--message-file", "--env-path"}

# 判定の優先順位（数値が大きいほど厳格）
SEVERITY: dict[str, int] = {
    "allow": 0,
    "ask": 1,
    "force_ask": 2,
    "deny": 3,
}

# 安全とみなすサンプル・テンプレート系 .env ファイル名
SAFE_ENV_BASENAMES = {
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
    ".env.schema",
}

# 機密ファイル名のパターン（ベース名に対する完全一致または正規表現）
SENSITIVE_BASENAME_PATTERNS = [
    re.compile(r"^\.env($|\..+)$", re.IGNORECASE),
    re.compile(r".*\.(pem|key|p12|pfx|jks|keystore)$", re.IGNORECASE),
    re.compile(r"^(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$", re.IGNORECASE),
    re.compile(r"^(oauth_creds\.json|credentials|credentials\.json|service[-_]?account.*\.json)$", re.IGNORECASE),
    re.compile(r"^(\.netrc|\.pypirc|\.git-credentials)$", re.IGNORECASE),
]

# コマンド文字列内で機密ファイル参照を検知するパターン（.env.example 等は後段で除外）
SENSITIVE_TOKEN_RE = re.compile(
    r"(?:^|[\s'\"=:@/\\])("
    r"\.env(?:\.[A-Za-z0-9_.-]+)?"
    r"|[A-Za-z0-9_.-]+\.(?:pem|key|p12|pfx)"
    r"|id_(?:rsa|ed25519)"
    r"|oauth_creds\.json"
    r"|\.aws[/\\]credentials"
    r"|\.git-credentials"
    r")(?=$|[\s'\"&|;<>),])",
    re.IGNORECASE,
)

# --- DENY（即時ブロック）パターン ---
DENY_COMMAND_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    # POSIX: ルートまたはホーム直下の強制再帰削除
    (
        re.compile(
            r"\brm\b(?=.*(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\b.*--force\b|--force\b.*--recursive\b))"
            r".*(?:\s+(?:/+\*?|\~(?:/\*?)?|\$HOME(?:/\*?)?|\$\{HOME\}(?:/\*?)?)(?:\s|$))",
            re.IGNORECASE,
        ),
        "ルートまたはホームディレクトリ配下の強制再帰削除は禁止されています。",
    ),
    # Windows PowerShell: Remove-Item によるドライブ直下・ホーム直下の強制再帰削除
    (
        re.compile(
            r"\b(?:Remove-Item|ri|del|erase|rd|rmdir)\b(?=.*(?:-Recurse\b|/s\b))(?=.*(?:-Force\b|/q\b))"
            r".*(?:[A-Za-z]:\\(?:\*|\s|$|['\"])|\s\\(?:\s|$)|\s~(?:/|\\|\s|$)|\$env:USERPROFILE)",
            re.IGNORECASE,
        ),
        "ドライブ直下またはホームディレクトリ配下の強制再帰削除は禁止されています。",
    ),
    # ディスクフォーマット・デバイス直接破壊・フォークボム
    (
        re.compile(
            r"(?:\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\b.*\bof=/dev/|\bformat\s+[A-Za-z]:|:\(\)\s*\{\s*:\|:&\s*\};:)",
            re.IGNORECASE,
        ),
        "システム破壊の恐れがあるコマンドは禁止されています。",
    ),
    # git push 強制オプション（--force / -f / --force-with-lease / --force-if-includes / +refspec）
    (
        re.compile(
            r"\bgit\s+push\b.*(?:--force(?:-with-lease|-if-includes)?\b|(?<!\S)-[a-zA-Z]*f[a-zA-Z]*(?!\S)|\s\+[A-Za-z0-9_./-]+)",
            re.IGNORECASE,
        ),
        "git push の強制オプション（--force / -f / --force-with-lease 等）は禁止されています。",
    ),
    # プロジェクト固有保護: 本番 DynamoDB テーブル削除の即時ブロック
    (
        re.compile(r"\baws\s+dynamodb\s+delete-table\b.*KaimonoList\b", re.IGNORECASE),
        "本番 DynamoDB テーブル（KaimonoList）の削除は禁止されています。",
    ),
]

# 外部送信系コマンド
EXFIL_TOOL_RE = re.compile(
    r"\b(?:curl|curl\.exe|wget|wget\.exe|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|scp|nc|ncat)\b",
    re.IGNORECASE,
)

# 外部送信でローカルファイルをアップロードするオプション
EXFIL_UPLOAD_OPT_RE = re.compile(
    r"(?:(?:-d|--data|--data-binary|--data-raw|--data-urlencode)\s*=?\s*@"
    r"|-F\s+\S+=@"
    r"|(?:--upload-file|-T)\s+"
    r"|-InFile\s+)",
    re.IGNORECASE,
)

# リモートスクリプトの即時パイプ実行
PIPE_EXEC_RE = re.compile(
    r"\b(?:curl|curl\.exe|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b.*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression|python3?|node)\b",
    re.IGNORECASE,
)

# シェル経由でのファイル書き込み兆候
SHELL_WRITE_RE = re.compile(
    r"(?:>{1,2}\s*['\"]?[^\s'\"]+|(?:\b(?:Set-Content|Out-File|Add-Content|tee|cp|Copy-Item|mv|Move-Item)\b))",
    re.IGNORECASE,
)

# --- FORCE_ASK（確認必須・キャッシュ無視）パターン ---
FORCE_ASK_COMMAND_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (
        re.compile(r"(?:^|\s)(?:sudo|su|runas)\b|Start-Process\b.*-Verb\s+RunAs\b", re.IGNORECASE),
        "管理者権限への昇格を伴うコマンドは確認が必要です。",
    ),
    (
        re.compile(
            r"\b(?:cdk\s+(?:deploy|destroy|bootstrap)|terraform\s+(?:apply|destroy)|pulumi\s+(?:up|destroy)"
            r"|kubectl\s+(?:apply|delete|replace)|sls\s+deploy|serverless\s+deploy|sam\s+deploy|docker\s+push)\b",
            re.IGNORECASE,
        ),
        "クラウドリソースや本番環境へのデプロイ・破壊操作は確認が必要です。",
    ),
    (
        re.compile(
            r"\baws\s+\S+\s+(?:delete|terminate|drop|destroy|put|create|update|remove|revoke|attach|detach)-[a-z0-9-]+\b"
            r"|\bgh\s+(?:secret|variable)\s+(?:set|delete|remove)\b"
            r"|\bgh\s+repo\s+delete\b"
            r"|\bgh\s+pr\s+merge\b",
            re.IGNORECASE,
        ),
        "クラウド・リポジトリ設定変更または本番デプロイを伴う PR マージは確認が必要です。",
    ),
]

# --- ALLOW（安全な読み取り・検証コマンド）パターン ---
ALLOW_SEGMENT_PATTERNS: list[re.Pattern[str]] = [
    re.compile(r"^(?:cd|Set-Location|pushd|popd|pwd|Get-Location)\b", re.IGNORECASE),
    re.compile(r"^git\s+(?:status|diff|log|branch|show|rev-parse|ls-tree|remote\s+-v)\b", re.IGNORECASE),
    re.compile(r"^npm\s+(?:test|run\s+(?:build|lint|test|typecheck|check))\b", re.IGNORECASE),
    re.compile(r"^npx\s+(?:tsc|jest|vitest|eslint|prettier|cdk\s+(?:synth|diff|ls|list))\b", re.IGNORECASE),
    re.compile(r"^(?:pytest|python3?\s+-m\s+(?:unittest|pytest))\b", re.IGNORECASE),
    re.compile(r"^(?:ls|dir|Get-ChildItem|Test-Path|which|where|Get-Command)\b", re.IGNORECASE),
    re.compile(r"^echo\b", re.IGNORECASE),
]

SHELL_TOOL_NAMES = {
    "run_command",
    "run_shell_command",
    "bash",
    "shell",
    "execute_command",
    "terminal",
}

WRITE_TOOL_NAMES = {
    "write_file",
    "edit_file",
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
    "create_file",
    "delete_file",
}

READ_TOOL_NAMES = {
    "read_file",
    "view_file",
    "view_file_outline",
    "view_code_item",
}


def emit(decision: str, reason: str) -> None:
    """判定結果を UTF-8 JSON として標準出力へ書き出す。"""
    payload = {"decision": decision, "reason": reason}
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def is_sensitive_path(path_str: str) -> bool:
    """パスが機密ファイルに該当するかを判定する（.env.example 等は除外）。"""
    if not path_str or not isinstance(path_str, str):
        return False

    normalized = path_str.strip().strip("'\"").replace("\\", "/")
    basename = os.path.basename(normalized).lower()

    if basename in SAFE_ENV_BASENAMES:
        return False

    lower_norm = normalized.lower()
    if lower_norm.endswith("/.aws/credentials") or lower_norm == ".aws/credentials":
        return True

    for pattern in SENSITIVE_BASENAME_PATTERNS:
        if pattern.match(basename):
            return True

    return False


def find_sensitive_tokens_in_command(command: str) -> list[str]:
    """コマンド文字列から機密ファイルに該当するトークンを抽出する。"""
    hits: list[str] = []
    for match in SENSITIVE_TOKEN_RE.finditer(command):
        token = match.group(1)
        if is_sensitive_path(token):
            hits.append(token)
    return hits


def pick_stricter(current: tuple[str, str], candidate: tuple[str, str]) -> tuple[str, str]:
    """より厳格な判定を優先して返す。"""
    if SEVERITY.get(candidate[0], 2) > SEVERITY.get(current[0], 2):
        return candidate
    return current


def split_command_segments(command: str) -> list[str]:
    """コマンド連結子（;, &&, ||, 改行）でコマンドをセグメントに分解する。"""
    parts = re.split(r"(?:&&|\|\||;|\r?\n)+", command)
    return [p.strip() for p in parts if p.strip()]


def resolve_current_branch(cwd: str | None) -> str | None:
    """指定ディレクトリで現在チェックアウト中の Git ブランチ名を取得する。"""
    target_cwd = cwd if (cwd and os.path.isdir(cwd)) else None
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "--abbrev-ref", "HEAD"],
            cwd=target_cwd,
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        if proc.returncode == 0:
            branch = proc.stdout.strip()
            if branch and branch != "HEAD":
                return branch
    except Exception:  # noqa: BLE001 - フェイルセーフとして例外時は None を返す
        return None
    return None


def normalize_branch_name(ref: str) -> str:
    """refs/heads/ プレフィックスを除いたブランチ名を返す。"""
    cleaned = ref.strip().strip("'\"")
    if cleaned.startswith("refs/heads/"):
        return cleaned[len("refs/heads/"):]
    return cleaned


def extract_cd_target(seg: str, current_cwd: str | None) -> str | None:
    """cd / Set-Location セグメントから移動先ディレクトリを解決する。"""
    match = re.match(r"^(?:cd|Set-Location)\s+(?:-Path\s+)?(.+)$", seg, re.IGNORECASE)
    if not match:
        return current_cwd
    raw = match.group(1).strip().strip("'\"")
    if not raw:
        return current_cwd
    if os.path.isabs(raw):
        return raw
    base = current_cwd or os.getcwd()
    return os.path.normpath(os.path.join(base, raw))


def evaluate_git_push(seg: str, cwd: str | None) -> tuple[str, str]:
    """
    git push セグメントを評価する。
    - 保護ブランチ（main / master）への直接プッシュ・削除・全プッシュ: force_ask
    - 宛先省略時に現在ブランチが main / master または特定不能: force_ask
    - それ以外の作業ブランチへの通常プッシュ: allow
    """
    try:
        tokens = shlex.split(seg, posix=(os.name != "nt"))
    except ValueError:
        tokens = seg.split()

    tokens = [t.strip("'\"") for t in tokens if t.strip("'\"")]

    # 'git' と 'push' の位置を探して以降の引数を取得
    push_idx = -1
    for i, tok in enumerate(tokens):
        if tok.lower() == "push" and i > 0 and tokens[i - 1].lower() in ("git", "git.exe"):
            push_idx = i
            break
    if push_idx < 0:
        return ("force_ask", "git push 引数の解析ができなかったため確認が必要です。")

    args = tokens[push_idx + 1 :]
    positionals: list[str] = []
    skip_next = False

    for tok in args:
        if skip_next:
            skip_next = False
            continue
        low = tok.lower()
        if low in ("--all", "--mirror"):
            return ("force_ask", "全ブランチを対象とする git push は実行前に確認が必要です。")
        if low in ("--delete", "-d"):
            return ("force_ask", "リモートブランチ削除を伴う git push は実行前に確認が必要です。")
        if low in GIT_PUSH_VALUE_OPTS:
            skip_next = True
            continue
        if tok.startswith("-"):
            continue
        positionals.append(tok)

    # 宛先ブランチが明示されていない場合（git push / git push origin）
    if len(positionals) <= 1:
        branch = resolve_current_branch(cwd)
        if not branch:
            return ("force_ask", "現在のブランチを特定できないため git push 実行前に確認が必要です。")
        if branch.lower() in PROTECTED_BRANCHES:
            return ("force_ask", f"保護ブランチ（{branch}）への直接 git push は確認が必要です。")
        return ("allow", f"作業ブランチ（{branch}）への通常 git push のため自動許可します。")

    # 宛先 refspec が明示されている場合（git push origin <refspec>...）
    refspecs = positionals[1:]
    for ref in refspecs:
        if ref.startswith(":"):
            return ("force_ask", f"リモートブランチ削除（{ref}）を伴う git push は確認が必要です。")
        dest = ref.split(":", 1)[1] if ":" in ref else ref
        target = normalize_branch_name(dest)
        if target.lower() in PROTECTED_BRANCHES:
            return ("force_ask", f"保護ブランチ（{target}）への直接 git push は確認が必要です。")
        if target.upper() == "HEAD":
            branch = resolve_current_branch(cwd)
            if not branch:
                return ("force_ask", "HEAD の参照先ブランチを特定できないため git push 実行前に確認が必要です。")
            if branch.lower() in PROTECTED_BRANCHES:
                return ("force_ask", f"保護ブランチ（{branch}）への直接 git push は確認が必要です。")

    return ("allow", "作業ブランチへの通常 git push のため自動許可します。")


def evaluate_line_notify(seg: str) -> tuple[str, str]:
    """send-line-update.mjs のトークンを解析し、独立した --dry-run フラグがある場合のみ確認対象から外す。"""
    try:
        tokens = shlex.split(seg, posix=(os.name != "nt"))
    except ValueError:
        return ("force_ask", "LINE 送信コマンドの引数を解析できなかったため確認が必要です。")

    tokens = [t.strip("'\"") for t in tokens if t.strip("'\"")]
    script_idx = -1
    for i, tok in enumerate(tokens):
        if re.search(r"(?:^|[\\/])send-line-update\.mjs$", tok, re.IGNORECASE):
            script_idx = i
            break
    if script_idx < 0:
        return ("force_ask", "LINE 送信コマンドの引数を解析できなかったため確認が必要です。")

    args = tokens[script_idx + 1 :]
    has_dry_run = False
    i = 0
    while i < len(args):
        low = args[i].lower()
        if low in LINE_NOTIFY_VALUE_OPTS:
            if i + 1 >= len(args) or args[i + 1].startswith("-"):
                return ("force_ask", "LINE 送信オプションの値が不正なため確認が必要です。")
            i += 2
            continue
        if low == "--dry-run":
            has_dry_run = True
        i += 1

    if has_dry_run:
        return ("ask", "LINE 送信のドライラン（--dry-run）のため通常確認へ委ねます。")
    return (
        "force_ask",
        "LINE への実メッセージ送信は宛先と文面の確認が必要です（事前検証には --dry-run を使用してください）。",
    )


def evaluate_command(command: str, cwd: str | None = None) -> tuple[str, str]:
    """シェルコマンドを評価して (decision, reason) を返す。"""
    if not command or not command.strip():
        return ("force_ask", "空のコマンドが渡されたため確認が必要です。")

    # 1. コマンド全体に対する DENY 検査
    for pattern, reason in DENY_COMMAND_PATTERNS:
        if pattern.search(command):
            return ("deny", reason)

    sensitive_hits = find_sensitive_tokens_in_command(command)

    # 機密ファイルの外部送信（データ流出）検知
    if EXFIL_TOOL_RE.search(command):
        if sensitive_hits or EXFIL_UPLOAD_OPT_RE.search(command):
            return (
                "deny",
                "ローカルファイルまたは機密情報を外部へ送信するコマンドを検知したためブロックしました。",
            )

    # リモートスクリプトの即時パイプ実行検知
    if PIPE_EXEC_RE.search(command):
        return ("force_ask", "外部スクリプトを直接パイプ実行する操作は確認が必要です。")

    # 機密ファイルへの書き込み・参照の検査
    if sensitive_hits:
        joined = ", ".join(sorted(set(sensitive_hits)))
        if SHELL_WRITE_RE.search(command):
            return (
                "deny",
                f"機密ファイル（{joined}）への直接書き込み・変更を検知したためブロックしました。",
            )
        return (
            "force_ask",
            f"機密ファイル（{joined}）を参照するコマンドは実行前に確認が必要です。",
        )

    # 2. セグメントごとの詳細検査（連結コマンドによるバイパス防止）
    segments = split_command_segments(command)
    if not segments:
        return ("force_ask", "コマンドの解析ができなかったため確認が必要です。")

    overall: tuple[str, str] | None = None
    all_segments_allowed = True
    effective_cwd = cwd

    for seg in segments:
        seg_result: tuple[str, str] | None = None

        if re.match(r"^(?:cd|Set-Location)\b", seg, re.IGNORECASE):
            effective_cwd = extract_cd_target(seg, effective_cwd)

        for pattern, reason in DENY_COMMAND_PATTERNS:
            if pattern.search(seg):
                return ("deny", reason)

        # git push は保護ブランチ（main / master）のみ確認要求、作業ブランチは自動許可
        if re.search(r"\bgit(?:\.exe)?\s+push\b", seg, re.IGNORECASE):
            seg_result = evaluate_git_push(seg, effective_cwd)
        elif re.search(r"\bsend-line-update\.mjs\b", seg, re.IGNORECASE):
            seg_result = evaluate_line_notify(seg)

        if seg_result is None:
            for pattern, reason in FORCE_ASK_COMMAND_PATTERNS:
                if pattern.search(seg):
                    seg_result = ("force_ask", reason)
                    break

        if seg_result is None:
            if any(p.search(seg) for p in ALLOW_SEGMENT_PATTERNS):
                seg_result = ("allow", "安全な読み取り・検証コマンドのため自動許可します。")
            else:
                all_segments_allowed = False
                seg_result = ("ask", "ベースライン許可リスト外のコマンドのため確認を求めます。")

        overall = seg_result if overall is None else pick_stricter(overall, seg_result)

    if overall is None:
        return ("force_ask", "判定結果が空になったため安全側で確認を求めます。")

    if overall[0] == "allow" and not all_segments_allowed:
        return ("ask", "一部セグメントが許可リスト外のため確認を求めます。")

    return overall


def extract_tool_info(data: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """
    Antigravity 形式（toolCall.name / toolCall.args）と
    Gemini CLI / 汎用形式（tool_name / tool_input）の両方からツール名と引数を抽出する。
    """
    tool_call = data.get("toolCall")
    if isinstance(tool_call, dict):
        name = str(tool_call.get("name") or "").strip().lower()
        args = tool_call.get("args")
        return (name, args if isinstance(args, dict) else {})

    name = str(data.get("tool_name") or data.get("toolName") or data.get("tool") or "").strip().lower()
    args = data.get("tool_input") or data.get("toolInput") or data.get("args") or data.get("input")
    return (name, args if isinstance(args, dict) else {})


def extract_path(args: dict[str, Any]) -> str:
    """ファイル操作ツールの引数から対象パスを取り出す。"""
    for key in ("Path", "path", "TargetFile", "AbsolutePath", "file_path", "filePath", "filename"):
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def extract_command(args: dict[str, Any]) -> str:
    """シェル実行ツールの引数からコマンド文字列を取り出す。"""
    for key in ("CommandLine", "command", "commandLine", "cmd", "script"):
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            return val
    return ""


def extract_cwd(data: dict[str, Any], args: dict[str, Any]) -> str | None:
    """ペイロードからコマンドの作業ディレクトリを抽出する。"""
    for candidate in (args.get("Cwd"), args.get("cwd"), data.get("cwd")):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    ws = data.get("workspacePaths")
    if isinstance(ws, list) and ws and isinstance(ws[0], str) and ws[0].strip():
        return ws[0].strip()
    return None


def evaluate_payload(raw_text: str) -> tuple[str, str]:
    """標準入力テキスト全体を安全に解析して判定する。"""
    if not raw_text or not raw_text.strip():
        return ("force_ask", "フック入力が空のため安全側で確認を求めます。")

    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError:
        return ("force_ask", "フック入力の JSON パースに失敗したため安全側で確認を求めます。")

    if not isinstance(data, dict):
        return ("force_ask", "フック入力が JSON オブジェクトではないため安全側で確認を求めます。")

    tool_name, args = extract_tool_info(data)
    if not tool_name:
        return ("force_ask", "ツール名を特定できなかったため安全側で確認を求めます。")

    # シェル実行ツール
    if tool_name in SHELL_TOOL_NAMES:
        command = extract_command(args)
        cwd = extract_cwd(data, args)
        return evaluate_command(command, cwd)

    # ファイル書き込み・編集ツール
    if tool_name in WRITE_TOOL_NAMES:
        target_path = extract_path(args)
        if is_sensitive_path(target_path):
            return (
                "deny",
                f"機密ファイル（{target_path}）への直接書き込み・編集は禁止されています。",
            )
        return ("allow", "一般ファイルへの編集操作のため許可します。")

    # ファイル読み取りツール
    if tool_name in READ_TOOL_NAMES:
        target_path = extract_path(args)
        if is_sensitive_path(target_path):
            return (
                "force_ask",
                f"機密ファイル（{target_path}）の読み取りは確認が必要です。",
            )
        return ("allow", "一般ファイルの読み取り操作のため許可します。")

    # その他の未知ツールは安全側にフォールバック
    return ("ask", f"未分類ツール（{tool_name}）のため確認を求めます。")


def main() -> int:
    try:
        # Windows 環境での文字化け・エンコード例外を防ぐため UTF-8 を強制
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        raw_bytes = sys.stdin.buffer.read()
        raw_text = raw_bytes.decode("utf-8", errors="replace")
        decision, reason = evaluate_payload(raw_text)
        emit(decision, reason)
    except Exception as exc:  # noqa: BLE001 - フェイルセーフとして全例外を捕捉
        emit("force_ask", f"安全ゲート内部エラーのため安全側で確認を求めます: {type(exc).__name__}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
