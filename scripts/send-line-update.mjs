#!/usr/bin/env node
/**
 * LINE Messaging API (Multicast) 経由で機能アップデートのお知らせを個別ユーザーへ送信する CLI。
 *
 * 使い方:
 *   node scripts/send-line-update.mjs --to 自分,妻 --message "アップデートのお知らせ" --dry-run
 *   node scripts/send-line-update.mjs --to all --stdin < message.txt
 *
 * 環境変数（プロジェクトルートの .env からも自動読み込み）:
 *   LINE_CHANNEL_ACCESS_TOKEN : LINE Messaging API チャネルアクセストークン（長期）
 *   LINE_RECIPIENTS           : "名前:Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx,名前2:Uyyyy..." 形式
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const LINE_MULTICAST_ENDPOINT = 'https://api.line.me/v2/bot/message/multicast';
export const MAX_LINE_TEXT_LENGTH = 5000;
export const MAX_MULTICAST_RECIPIENTS = 500;
const LINE_USER_ID_RE = /^U[0-9a-f]{32}$/i;

/**
 * .env ファイルテキストをキー/値のマップへパースする（値に含まれる '=' を保持）
 */
export function parseEnvFile(content) {
  const result = {};
  if (!content || typeof content !== 'string') {
    return result;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * LINE_RECIPIENTS 文字列（"名前:Uxxxx,名前2:Uyyyy"）をラベル -> LINE User ID マップへ変換する
 */
export function parseRecipientsMap(raw) {
  const map = new Map();
  if (!raw || typeof raw !== 'string') {
    return map;
  }
  for (const [idx, entry] of raw.split(',').entries()) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) {
      throw new Error(
        `LINE_RECIPIENTS の ${idx + 1} 番目のエントリ形式が不正です（"名前:ユーザーID" 形式で指定してください）。`
      );
    }
    const label = trimmed.slice(0, colonIdx).trim();
    const userId = trimmed.slice(colonIdx + 1).trim();
    if (!label || !LINE_USER_ID_RE.test(userId)) {
      throw new Error(`LINE_RECIPIENTS のユーザーID形式が不正です（${idx + 1} 番目 / ラベル: ${label || '未指定'}）`);
    }
    map.set(label, userId);
  }
  return map;
}

/**
 * --to 指定（"all" / ラベル名 / 直接の LINE User ID のカンマ区切り）を宛先リストへ解決する
 */
export function resolveRecipients(toSpec, recipientsMap) {
  if (!toSpec || typeof toSpec !== 'string' || !toSpec.trim()) {
    throw new Error('送信先（--to）を指定してください（例: --to all または --to 名前）。');
  }

  const tokens = toSpec
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.length === 0) {
    throw new Error('送信先（--to）が空です。');
  }

  const seenIds = new Set();
  const resolved = [];

  const addTarget = (label, id) => {
    if (!seenIds.has(id)) {
      seenIds.add(id);
      resolved.push({ label, id });
    }
  };

  for (const token of tokens) {
    if (token.toLowerCase() === 'all') {
      if (recipientsMap.size === 0) {
        throw new Error('LINE_RECIPIENTS が未設定のため --to all は使用できません。');
      }
      for (const [label, id] of recipientsMap.entries()) {
        addTarget(label, id);
      }
      continue;
    }

    if (recipientsMap.has(token)) {
      addTarget(token, recipientsMap.get(token));
      continue;
    }

    if (LINE_USER_ID_RE.test(token)) {
      addTarget('(直接指定)', token);
      continue;
    }

    const available = recipientsMap.size > 0 ? Array.from(recipientsMap.keys()).join(', ') : '未登録';
    throw new Error(`未登録の送信先が指定されました: "${token}"（登録済み: ${available}）`);
  }

  if (resolved.length === 0) {
    throw new Error('解決された送信先が 0 件です。');
  }
  if (resolved.length > MAX_MULTICAST_RECIPIENTS) {
    throw new Error(`1回で送信できる宛先上限（${MAX_MULTICAST_RECIPIENTS}人）を超えています。`);
  }

  return resolved;
}

/**
 * LINE テキストメッセージを検証・正規化する
 */
export function validateMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'string') {
    throw new Error('送信メッセージを指定してください（--message または --stdin）。');
  }
  const normalized = rawMessage.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    throw new Error('送信メッセージが空です。');
  }
  if (normalized.length > MAX_LINE_TEXT_LENGTH) {
    throw new Error(
      `メッセージが上限（${MAX_LINE_TEXT_LENGTH}文字）を超えています（現在 ${normalized.length}文字）。`
    );
  }
  return normalized;
}

/**
 * ログ表示用に LINE User ID をマスクする
 */
export function maskUserId(userId) {
  if (!userId || userId.length < 10) return '****';
  return `${userId.slice(0, 5)}...${userId.slice(-4)}`;
}

const KNOWN_CLI_FLAGS = new Set([
  '--to',
  '--message',
  '-m',
  '--message-file',
  '--stdin',
  '--dry-run',
  '--env-path',
]);

function readOptionValue(argv, index, flagName) {
  const nextVal = argv[index + 1];
  if (nextVal === undefined || KNOWN_CLI_FLAGS.has(nextVal)) {
    throw new Error(`オプション ${flagName} の値が指定されていません。`);
  }
  return nextVal;
}

/**
 * CLI 引数をパースする
 */
export function parseCliArgs(argv) {
  const opts = {
    to: '',
    message: '',
    messageFile: '',
    stdin: false,
    dryRun: false,
    envFile: '',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--to') {
      opts.to = readOptionValue(argv, i, '--to');
      i++;
    } else if (arg === '--message' || arg === '-m') {
      opts.message = readOptionValue(argv, i, arg);
      i++;
    } else if (arg === '--message-file') {
      opts.messageFile = readOptionValue(argv, i, '--message-file');
      i++;
    } else if (arg === '--stdin') {
      opts.stdin = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--env-path') {
      opts.envFile = readOptionValue(argv, i, '--env-path');
      i++;
    } else {
      throw new Error(`不明なオプションです: ${arg}`);
    }
  }

  return opts;
}

function loadEnvConfig(envFilePath) {
  const targetPath = envFilePath || path.resolve(process.cwd(), '.env');
  let fileEnv = {};
  if (fs.existsSync(targetPath)) {
    fileEnv = parseEnvFile(fs.readFileSync(targetPath, 'utf8'));
  }
  return {
    token: process.env.LINE_CHANNEL_ACCESS_TOKEN || fileEnv.LINE_CHANNEL_ACCESS_TOKEN || '',
    recipientsRaw: process.env.LINE_RECIPIENTS || fileEnv.LINE_RECIPIENTS || '',
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const { token, recipientsRaw } = loadEnvConfig(opts.envFile);

  let rawMessage = opts.message;
  if (opts.messageFile) {
    rawMessage = fs.readFileSync(opts.messageFile, 'utf8');
  } else if (opts.stdin) {
    rawMessage = fs.readFileSync(0, 'utf8');
  }

  const message = validateMessage(rawMessage);
  const recipientsMap = parseRecipientsMap(recipientsRaw);
  const recipients = resolveRecipients(opts.to, recipientsMap);

  const summary = {
    mode: opts.dryRun ? 'dry-run' : 'send',
    recipientCount: recipients.length,
    recipients: recipients.map((r) => ({ label: r.label, id: maskUserId(r.id) })),
    messageLength: message.length,
  };

  if (opts.dryRun) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...summary, preview: message }, null, 2)}\n`);
    return;
  }

  if (!token) {
    throw new Error(
      'LINE_CHANNEL_ACCESS_TOKEN が未設定です。プロジェクトルートの .env に設定してください。'
    );
  }

  const response = await fetch(LINE_MULTICAST_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      to: recipients.map((r) => r.id),
      messages: [{ type: 'text', text: message }],
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    throw new Error(`LINE API 送信に失敗しました (HTTP ${response.status}): ${errBody}`);
  }

  process.stdout.write(`${JSON.stringify({ ok: true, ...summary }, null, 2)}\n`);
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    process.exitCode = 1;
  });
}
