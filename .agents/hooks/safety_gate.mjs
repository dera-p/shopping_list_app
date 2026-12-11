#!/usr/bin/env node
/**
 * PreToolUse 安全ゲートフック（プロジェクト共有版：Antigravity / Gemini CLI 両対応）
 *
 * ツール実行直前に標準入力から JSON ペイロードを受け取り、
 * 決定論的ルール（deny > force_ask > ask > allow）で安全性を評価する。
 * 想定外の入力やパースエラー時もクラッシュせず、安全側（force_ask）へフォールバックする。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// 保護ブランチ（直接プッシュ時に確認を要求する対象）
const PROTECTED_BRANCHES = new Set(['main', 'master']);

// git push で後続の1引数を値として消費するオプション
const GIT_PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

// send-line-update.mjs で後続の1引数を値として消費するオプション
const LINE_NOTIFY_VALUE_OPTS = new Set(['--to', '--message', '-m', '--message-file', '--env-path']);

// 判定の優先順位（数値が大きいほど厳格）
const SEVERITY = {
  allow: 0,
  ask: 1,
  force_ask: 2,
  deny: 3,
};

// 安全とみなすサンプル・テンプレート系 .env ファイル名
const SAFE_ENV_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.schema',
]);

// 機密ファイル名のパターン
const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env($|\..+)$/i,
  /.*\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i,
  /^(oauth_creds\.json|credentials|credentials\.json|service[-_]?account.*\.json)$/i,
  /^(\.netrc|\.pypirc|\.git-credentials)$/i,
];

// コマンド文字列内で機密ファイル参照を検知するパターン
const SENSITIVE_TOKEN_RE =
  /(?:^|[\s'"=:@/\\])(\.env(?:\.[A-Za-z0-9_.-]+)?|[A-Za-z0-9_.-]+\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519)|oauth_creds\.json|\.aws[/\\]credentials|\.git-credentials)(?=$|[\s'"&|;<>),])/gi;

// --- DENY（即時ブロック）パターン ---
const DENY_COMMAND_PATTERNS = [
  [
    /\brm\b(?=.*(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\b.*--force\b|--force\b.*--recursive\b)).*(?:\s+(?:\/+\*?|\~(?:\/\*?)?|\$HOME(?:\/\*?)?|\$\{HOME\}(?:\/\*?)?)(?:\s|$))/i,
    'ルートまたはホームディレクトリ配下の強制再帰削除は禁止されています。',
  ],
  [
    /\b(?:Remove-Item|ri|del|erase|rd|rmdir)\b(?=.*(?:-Recurse\b|\/s\b))(?=.*(?:-Force\b|\/q\b)).*(?:[A-Za-z]:\\(?:\*|\s|$|['"])|\s\\(?:\s|$)|\s~(?:\/|\\|\s|$)|\$env:USERPROFILE)/i,
    'ドライブ直下またはホームディレクトリ配下の強制再帰削除は禁止されています。',
  ],
  [
    /(?:\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\b.*\bof=\/dev\/|\bformat\s+[A-Za-z]:|:\(\)\s*\{\s*:\|:&\s*\};:)/i,
    'システム破壊の恐れがあるコマンドは禁止されています。',
  ],
  [
    /\bgit\s+push\b.*(?:--force(?:-with-lease|-if-includes)?\b|(?<!\S)-[a-zA-Z]*f[a-zA-Z]*(?!\S)|\s\+[A-Za-z0-9_./-]+)/i,
    'git push の強制オプション（--force / -f / --force-with-lease 等）は禁止されています。',
  ],
  // プロジェクト固有保護: 本番 DynamoDB テーブル削除の即時ブロック
  [
    /\baws\s+dynamodb\s+delete-table\b.*KaimonoList\b/i,
    '本番 DynamoDB テーブル（KaimonoList）の削除は禁止されています。',
  ],
];

// 外部送信系コマンド
const EXFIL_TOOL_RE =
  /\b(?:curl|curl\.exe|wget|wget\.exe|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|scp|nc|ncat)\b/i;

// ローカルファイルを外部送信するオプション
const EXFIL_UPLOAD_OPT_RE =
  /(?:(?:-d|--data|--data-binary|--data-raw|--data-urlencode)\s*=?\s*@|-F\s+\S+=@|(?:--upload-file|-T)\s+|-InFile\s+)/i;

// リモートスクリプトの即時パイプ実行
const PIPE_EXEC_RE =
  /\b(?:curl|curl\.exe|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b.*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression|python3?|node)\b/i;

// シェル経由でのファイル書き込み兆候
const SHELL_WRITE_RE =
  /(?:>{1,2}\s*['"]?[^\s'"]+|\b(?:Set-Content|Out-File|Add-Content|tee|cp|Copy-Item|mv|Move-Item)\b)/i;

// --- FORCE_ASK（確認必須・キャッシュ無視）パターン ---
const FORCE_ASK_COMMAND_PATTERNS = [
  [
    /(?:^|\s)(?:sudo|su|runas)\b|Start-Process\b.*-Verb\s+RunAs\b/i,
    '管理者権限への昇格を伴うコマンドは確認が必要です。',
  ],
  [
    /\b(?:cdk\s+(?:deploy|destroy|bootstrap)|terraform\s+(?:apply|destroy)|pulumi\s+(?:up|destroy)|kubectl\s+(?:apply|delete|replace)|sls\s+deploy|serverless\s+deploy|sam\s+deploy|docker\s+push)\b/i,
    'クラウドリソースや本番環境へのデプロイ・破壊操作は確認が必要です。',
  ],
  [
    /\baws\s+\S+\s+(?:delete|terminate|drop|destroy|put|create|update|remove|revoke|attach|detach)-[a-z0-9-]+\b|\bgh\s+(?:secret|variable)\s+(?:set|delete|remove)\b|\bgh\s+repo\s+delete\b|\bgh\s+pr\s+merge\b/i,
    'クラウド・リポジトリ設定変更または本番デプロイを伴う PR マージは確認が必要です。',
  ],
];

// --- ALLOW（安全な読み取り・検証コマンド）パターン ---
const ALLOW_SEGMENT_PATTERNS = [
  /^(?:cd|Set-Location|pushd|popd|pwd|Get-Location)\b/i,
  /^git\s+(?:status|diff|log|branch|show|rev-parse|ls-tree|remote\s+-v)\b/i,
  /^npm\s+(?:test|run\s+(?:build|lint|test|typecheck|check))\b/i,
  /^npx\s+(?:tsc|jest|vitest|eslint|prettier|cdk\s+(?:synth|diff|ls|list))\b/i,
  /^(?:pytest|python3?\s+-m\s+(?:unittest|pytest))\b/i,
  /^(?:ls|dir|Get-ChildItem|Test-Path|which|where|Get-Command)\b/i,
  /^echo\b/i,
];

const SHELL_TOOL_NAMES = new Set([
  'run_command',
  'run_shell_command',
  'bash',
  'shell',
  'execute_command',
  'terminal',
]);

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'delete_file',
]);

const READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
]);

function emit(decision, reason) {
  process.stdout.write(`${JSON.stringify({ decision, reason })}\n`);
}

function isSensitivePath(pathStr) {
  if (!pathStr || typeof pathStr !== 'string') return false;
  const normalized = pathStr.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  const basename = path.posix.basename(normalized).toLowerCase();

  if (SAFE_ENV_BASENAMES.has(basename)) return false;

  const lowerNorm = normalized.toLowerCase();
  if (lowerNorm.endsWith('/.aws/credentials') || lowerNorm === '.aws/credentials') {
    return true;
  }

  return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(basename));
}

function findSensitiveTokensInCommand(command) {
  const hits = [];
  SENSITIVE_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = SENSITIVE_TOKEN_RE.exec(command)) !== null) {
    const token = match[1];
    if (isSensitivePath(token)) {
      hits.push(token);
    }
  }
  return hits;
}

function pickStricter(current, candidate) {
  const curScore = SEVERITY[current[0]] ?? 2;
  const candScore = SEVERITY[candidate[0]] ?? 2;
  return candScore > curScore ? candidate : current;
}

function splitCommandSegments(command) {
  return command
    .split(/(?:&&|\|\||;|\r?\n)+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function tokenizeSegment(seg) {
  const matches = seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  return matches.map((t) => t.replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

function resolveCurrentBranch(cwd) {
  const targetCwd = cwd && fs.existsSync(cwd) ? cwd : undefined;
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: targetCwd,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const branch = out.trim();
    if (branch && branch !== 'HEAD') return branch;
  } catch {
    return null;
  }
  return null;
}

function normalizeBranchName(ref) {
  const cleaned = ref.trim().replace(/^['"]|['"]$/g, '');
  return cleaned.startsWith('refs/heads/') ? cleaned.slice('refs/heads/'.length) : cleaned;
}

function extractCdTarget(seg, currentCwd) {
  const match = seg.match(/^(?:cd|Set-Location)\s+(?:-Path\s+)?(.+)$/i);
  if (!match) return currentCwd;
  const raw = match[1].trim().replace(/^['"]|['"]$/g, '');
  if (!raw) return currentCwd;
  if (path.isAbsolute(raw)) return raw;
  const base = currentCwd || process.cwd();
  return path.resolve(base, raw);
}

function evaluateGitPush(seg, cwd) {
  const tokens = tokenizeSegment(seg);
  const pushIdx = tokens.findIndex(
    (tok, i) => tok.toLowerCase() === 'push' && i > 0 && ['git', 'git.exe'].includes(tokens[i - 1].toLowerCase())
  );
  if (pushIdx < 0) {
    return ['force_ask', 'git push 引数の解析ができなかったため確認が必要です。'];
  }

  const args = tokens.slice(pushIdx + 1);
  const positionals = [];
  let skipNext = false;

  for (const tok of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const low = tok.toLowerCase();
    if (low === '--all' || low === '--mirror') {
      return ['force_ask', '全ブランチを対象とする git push は実行前に確認が必要です。'];
    }
    if (low === '--delete' || low === '-d') {
      return ['force_ask', 'リモートブランチ削除を伴う git push は実行前に確認が必要です。'];
    }
    if (GIT_PUSH_VALUE_OPTS.has(low)) {
      skipNext = true;
      continue;
    }
    if (tok.startsWith('-')) {
      continue;
    }
    positionals.push(tok);
  }

  // 宛先ブランチが明示されていない場合（git push / git push origin）
  if (positionals.length <= 1) {
    const branch = resolveCurrentBranch(cwd);
    if (!branch) {
      return ['force_ask', '現在のブランチを特定できないため git push 実行前に確認が必要です。'];
    }
    if (PROTECTED_BRANCHES.has(branch.toLowerCase())) {
      return ['force_ask', `保護ブランチ（${branch}）への直接 git push は確認が必要です。`];
    }
    return ['allow', `作業ブランチ（${branch}）への通常 git push のため自動許可します。`];
  }

  // 宛先 refspec が明示されている場合（git push origin <refspec>...）
  const refspecs = positionals.slice(1);
  for (const ref of refspecs) {
    if (ref.startsWith(':')) {
      return ['force_ask', `リモートブランチ削除（${ref}）を伴う git push は確認が必要です。`];
    }
    const colonIdx = ref.indexOf(':');
    const dest = colonIdx >= 0 ? ref.slice(colonIdx + 1) : ref;
    const target = normalizeBranchName(dest);
    if (PROTECTED_BRANCHES.has(target.toLowerCase())) {
      return ['force_ask', `保護ブランチ（${target}）への直接 git push は確認が必要です。`];
    }
    if (target.toUpperCase() === 'HEAD') {
      const branch = resolveCurrentBranch(cwd);
      if (!branch) {
        return ['force_ask', 'HEAD の参照先ブランチを特定できないため git push 実行前に確認が必要です。'];
      }
      if (PROTECTED_BRANCHES.has(branch.toLowerCase())) {
        return ['force_ask', `保護ブランチ（${branch}）への直接 git push は確認が必要です。`];
      }
    }
  }

  return ['allow', '作業ブランチへの通常 git push のため自動許可します。'];
}

// send-line-update.mjs のトークンを解析し、独立した --dry-run フラグがある場合のみ確認対象から外す
function evaluateLineNotify(seg) {
  const tokens = tokenizeSegment(seg);
  const scriptIdx = tokens.findIndex((tok) => /(?:^|[\\/])send-line-update\.mjs$/i.test(tok));
  if (scriptIdx < 0) {
    return ['force_ask', 'LINE 送信コマンドの引数を解析できなかったため確認が必要です。'];
  }

  const args = tokens.slice(scriptIdx + 1);
  let hasDryRunFlag = false;
  for (let i = 0; i < args.length; i++) {
    const low = args[i].toLowerCase();
    if (LINE_NOTIFY_VALUE_OPTS.has(low)) {
      const nextVal = args[i + 1];
      if (!nextVal || nextVal.startsWith('-')) {
        return ['force_ask', 'LINE 送信オプションの値が不正なため確認が必要です。'];
      }
      i++;
      continue;
    }
    if (low === '--dry-run') {
      hasDryRunFlag = true;
    }
  }

  if (hasDryRunFlag) {
    return ['ask', 'LINE 送信のドライラン（--dry-run）のため通常確認へ委ねます。'];
  }
  return [
    'force_ask',
    'LINE への実メッセージ送信は宛先と文面の確認が必要です（事前検証には --dry-run を使用してください）。',
  ];
}

function evaluateCommand(command, cwd = null) {
  if (!command || !command.trim()) {
    return ['force_ask', '空のコマンドが渡されたため確認が必要です。'];
  }

  for (const [pattern, reason] of DENY_COMMAND_PATTERNS) {
    if (pattern.test(command)) return ['deny', reason];
  }

  const sensitiveHits = findSensitiveTokensInCommand(command);

  if (EXFIL_TOOL_RE.test(command)) {
    if (sensitiveHits.length > 0 || EXFIL_UPLOAD_OPT_RE.test(command)) {
      return [
        'deny',
        'ローカルファイルまたは機密情報を外部へ送信するコマンドを検知したためブロックしました。',
      ];
    }
  }

  if (PIPE_EXEC_RE.test(command)) {
    return ['force_ask', '外部スクリプトを直接パイプ実行する操作は確認が必要です。'];
  }

  if (sensitiveHits.length > 0) {
    const joined = [...new Set(sensitiveHits)].sort().join(', ');
    if (SHELL_WRITE_RE.test(command)) {
      return [
        'deny',
        `機密ファイル（${joined}）への直接書き込み・変更を検知したためブロックしました。`,
      ];
    }
    return ['force_ask', `機密ファイル（${joined}）を参照するコマンドは実行前に確認が必要です。`];
  }

  const segments = splitCommandSegments(command);
  if (segments.length === 0) {
    return ['force_ask', 'コマンドの解析ができなかったため確認が必要です。'];
  }

  let overall = null;
  let allAllowed = true;
  let effectiveCwd = cwd;

  for (const seg of segments) {
    let segResult = null;

    if (/^(?:cd|Set-Location)\b/i.test(seg)) {
      effectiveCwd = extractCdTarget(seg, effectiveCwd);
    }

    for (const [pattern, reason] of DENY_COMMAND_PATTERNS) {
      if (pattern.test(seg)) return ['deny', reason];
    }

    // git push は保護ブランチ（main / master）のみ確認要求、作業ブランチは自動許可
    if (/\bgit(?:\.exe)?\s+push\b/i.test(seg)) {
      segResult = evaluateGitPush(seg, effectiveCwd);
    } else if (/\bsend-line-update\.mjs\b/i.test(seg)) {
      segResult = evaluateLineNotify(seg);
    }

    if (segResult === null) {
      for (const [pattern, reason] of FORCE_ASK_COMMAND_PATTERNS) {
        if (pattern.test(seg)) {
          segResult = ['force_ask', reason];
          break;
        }
      }
    }

    if (segResult === null) {
      if (ALLOW_SEGMENT_PATTERNS.some((p) => p.test(seg))) {
        segResult = ['allow', '安全な読み取り・検証コマンドのため自動許可します。'];
      } else {
        allAllowed = false;
        segResult = ['ask', 'ベースライン許可リスト外のコマンドのため確認を求めます。'];
      }
    }

    overall = overall === null ? segResult : pickStricter(overall, segResult);
  }

  if (overall === null) {
    return ['force_ask', '判定結果が空になったため安全側で確認を求めます。'];
  }

  if (overall[0] === 'allow' && !allAllowed) {
    return ['ask', '一部セグメントが許可リスト外のため確認を求めます。'];
  }

  return overall;
}

function extractToolInfo(data) {
  if (data.toolCall && typeof data.toolCall === 'object' && !Array.isArray(data.toolCall)) {
    const name = String(data.toolCall.name ?? '').trim().toLowerCase();
    const args =
      data.toolCall.args && typeof data.toolCall.args === 'object' && !Array.isArray(data.toolCall.args)
        ? data.toolCall.args
        : {};
    return [name, args];
  }

  const name = String(data.tool_name ?? data.toolName ?? data.tool ?? '').trim().toLowerCase();
  const rawArgs = data.tool_input ?? data.toolInput ?? data.args ?? data.input;
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  return [name, args];
}

function extractPath(args) {
  for (const key of ['Path', 'path', 'TargetFile', 'AbsolutePath', 'file_path', 'filePath', 'filename']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function extractCommand(args) {
  for (const key of ['CommandLine', 'command', 'commandLine', 'cmd', 'script']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val;
  }
  return '';
}

function extractCwd(data, args) {
  for (const candidate of [args.Cwd, args.cwd, data.cwd]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  if (Array.isArray(data.workspacePaths) && typeof data.workspacePaths[0] === 'string' && data.workspacePaths[0].trim()) {
    return data.workspacePaths[0].trim();
  }
  return null;
}

function evaluatePayload(rawText) {
  if (!rawText || !rawText.trim()) {
    return ['force_ask', 'フック入力が空のため安全側で確認を求めます。'];
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    return ['force_ask', 'フック入力の JSON パースに失敗したため安全側で確認を求めます。'];
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return ['force_ask', 'フック入力が JSON オブジェクトではないため安全側で確認を求めます。'];
  }

  const [toolName, args] = extractToolInfo(data);
  if (!toolName) {
    return ['force_ask', 'ツール名を特定できなかったため安全側で確認を求めます。'];
  }

  if (SHELL_TOOL_NAMES.has(toolName)) {
    return evaluateCommand(extractCommand(args), extractCwd(data, args));
  }

  if (WRITE_TOOL_NAMES.has(toolName)) {
    const targetPath = extractPath(args);
    if (isSensitivePath(targetPath)) {
      return ['deny', `機密ファイル（${targetPath}）への直接書き込み・編集は禁止されています。`];
    }
    return ['allow', '一般ファイルへの編集操作のため許可します。'];
  }

  if (READ_TOOL_NAMES.has(toolName)) {
    const targetPath = extractPath(args);
    if (isSensitivePath(targetPath)) {
      return ['force_ask', `機密ファイル（${targetPath}）の読み取りは確認が必要です。`];
    }
    return ['allow', '一般ファイルの読み取り操作のため許可します。'];
  }

  return ['ask', `未分類ツール（${toolName}）のため確認を求めます。`];
}

try {
  const rawText = fs.readFileSync(0, 'utf8');
  const [decision, reason] = evaluatePayload(rawText);
  emit(decision, reason);
} catch (err) {
  const errName = err && typeof err === 'object' && 'name' in err ? err.name : 'Error';
  emit('force_ask', `安全ゲート内部エラーのため安全側で確認を求めます: ${errName}`);
}
