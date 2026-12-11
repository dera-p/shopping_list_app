import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const SCRIPT_PATH = path.resolve(process.cwd(), 'scripts', 'send-line-update.mjs');
const USER_A = 'U0123456789abcdef0123456789abcdef';
const USER_B = 'Ufedcba9876543210fedcba9876543210';

function runCli(args: string[], options?: { env?: Record<string, string>; input?: string }) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    input: options?.input,
    env: {
      ...process.env,
      LINE_CHANNEL_ACCESS_TOKEN: '',
      LINE_RECIPIENTS: '',
      ...(options?.env ?? {}),
    },
  });
}

describe('send-line-update CLI', () => {
  test('--dry-run で .env のラベル指定および --to all が正しく解決され、トークンが露出しないこと', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-notify-test-'));
    try {
      const envPath = path.join(tmpDir, '.env');
      const msgPath = path.join(tmpDir, 'msg.txt');
      fs.writeFileSync(
        envPath,
        `# comment\nLINE_CHANNEL_ACCESS_TOKEN="secret-token==123"\nLINE_RECIPIENTS=自分:${USER_A},家族:${USER_B}\n`,
        'utf8'
      );
      fs.writeFileSync(msgPath, '買い物リストを更新しました！\n・複数シート対応', 'utf8');

      const res = runCli(['--to', 'all', '--message-file', msgPath, '--env-path', envPath, '--dry-run']);
      expect(res.status).toBe(0);
      expect(res.stdout).not.toContain('secret-token==123');
      expect(res.stdout).not.toContain(USER_A);

      const parsed = JSON.parse(res.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.mode).toBe('dry-run');
      expect(parsed.recipientCount).toBe(2);
      expect(parsed.recipients.map((r: { label: string }) => r.label)).toEqual(['自分', '家族']);
      expect(parsed.preview).toContain('複数シート対応');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('ラベル単体指定と直接 LINE User ID 指定（重複除去含む）が正しく動作すること', () => {
    const res = runCli(['--to', `家族,${USER_B}`, '--stdin', '--dry-run'], {
      env: { LINE_RECIPIENTS: `自分:${USER_A},家族:${USER_B}` },
      input: 'テストメッセージ',
    });

    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.recipientCount).toBe(1);
    expect(parsed.recipients[0].label).toBe('家族');
  });

  test('未登録の送信先・空メッセージ・5000文字超過・トークン未設定の本送信を安全に拒否すること', () => {
    const unknownTarget = runCli(['--to', '存在しない人', '--message', 'hello', '--dry-run'], {
      env: { LINE_RECIPIENTS: `自分:${USER_A}` },
    });
    expect(unknownTarget.status).toBe(1);
    expect(unknownTarget.stderr).toContain('未登録の送信先');

    const emptyMsg = runCli(['--to', USER_A, '--message', '   ', '--dry-run']);
    expect(emptyMsg.status).toBe(1);
    expect(emptyMsg.stderr).toContain('空');

    const tooLong = runCli(['--to', USER_A, '--stdin', '--dry-run'], {
      input: 'あ'.repeat(5001),
    });
    expect(tooLong.status).toBe(1);
    expect(tooLong.stderr).toContain('5000');

    const missingToken = runCli(['--to', USER_A, '--message', 'hello', '--env-path', 'nonexistent.env']);
    expect(missingToken.status).toBe(1);
    expect(missingToken.stderr).toContain('LINE_CHANNEL_ACCESS_TOKEN');

    // 値未指定のオプション（--message --dry-run）を本文扱いせずエラー拒否すること
    const missingOptVal = runCli(['--to', USER_A, '--message', '--dry-run']);
    expect(missingOptVal.status).toBe(1);
    expect(missingOptVal.stderr).toContain('値が指定されていません');

    // LINE_RECIPIENTS 形式エラーに完全な LINE User ID を露出しないこと
    const malformedRecipients = runCli(['--to', 'all', '--message', 'hello', '--dry-run'], {
      env: { LINE_RECIPIENTS: USER_A },
    });
    expect(malformedRecipients.status).toBe(1);
    expect(malformedRecipients.stderr).not.toContain(USER_A);
  });

  test('safety_gate.mjs が文面中の --dry-run 偽装や値欠落オプションで再確認を回避させないこと', () => {
    const gatePath = path.resolve(process.cwd(), '.agents', 'hooks', 'safety_gate.mjs');
    const checkGate = (commandLine: string) => {
      const payload = JSON.stringify({
        toolCall: { name: 'run_command', args: { CommandLine: commandLine } },
      });
      const res = spawnSync(process.execPath, [gatePath], { encoding: 'utf8', input: payload });
      expect(res.status).toBe(0);
      return JSON.parse(res.stdout).decision as string;
    };

    expect(checkGate('node scripts/send-line-update.mjs --to all --message hi')).toBe('force_ask');
    expect(checkGate('node scripts/send-line-update.mjs --to all --message "変更点: --dry-run を追加"')).toBe('force_ask');
    expect(checkGate('node scripts/send-line-update.mjs --to all --message --dry-run')).toBe('force_ask');
    expect(checkGate('node scripts/send-line-update.mjs --to all --message hi --dry-run')).toBe('ask');
  });
});
