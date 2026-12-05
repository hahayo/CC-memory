// tests/scripts/prompt-search-inject-cli.test.ts
//
// hooks/user-prompt-search-inject.sh 的 shell seam（殼層邊界）契約。
// 隔離：fake PATH 放假 node（把收到的 argv / env / stdin dump 到檔案，證明「有接線」而不是
// 只驗空 stdout）；HOME 指到臨時目錄；cwd 指到臨時 git repo；記號目錄指到臨時目錄。
//
// 鎖住：
//   - 開關沒開／遞迴斷路器／缺 session id／session id 不安全／這個 session 已搜過 → 不 spawn node；
//   - 非 git 目錄、壞 JSON、缺 cwd、URL 檔不安全（symlink／0644／空／不存在）→ 不 spawn node；
//   - 開關 on + repo 子目錄 + 0600 URL 檔 → spawn node，payload 原樣 pipe，子程序環境不含
//     forced personal 變數、DATABASE_URL、GEMINI_API_KEY、自訂向量端點，且固定不讀 .env、向量走本機；
//   - 任何路徑都 exit 0、stdout 不外洩。
// （測試 DSN 刻意不帶帳密段，避免 secret-scan hook 誤判。）

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOOK_PATH = join(process.cwd(), 'hooks', 'user-prompt-search-inject.sh');
const FILE_URL = 'postgres://127.0.0.1:15432/cc_memory';
const SESSION_ID = '7f1c2d3e-aaaa-bbbb-cccc-0123456789ab';

let testRoot: string;
let fakeBin: string;
let homeDir: string;
let stateDir: string;
let repoSubdir: string;
let plainDir: string;
let nodeLog: string;
let nodeEnvDump: string;
let nodeStdinDump: string;

function writeUrlFile(content: string, mode = 0o600): string {
  const file = join(homeDir, '.ccm-project-url');
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
  return file;
}

beforeEach(() => {
  testRoot = mkdtempSync(join(tmpdir(), 'cc-memory-prompt-search-cli-'));
  fakeBin = join(testRoot, 'bin');
  homeDir = join(testRoot, 'home');
  stateDir = join(testRoot, 'state');
  const repoDir = join(testRoot, 'work', 'demo-repo');
  repoSubdir = join(repoDir, 'src', 'deep');
  plainDir = join(testRoot, 'work', 'CC-memory');
  nodeLog = join(testRoot, 'node.log');
  nodeEnvDump = join(testRoot, 'node.env');
  nodeStdinDump = join(testRoot, 'node.stdin');

  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(repoSubdir, { recursive: true });
  mkdirSync(plainDir, { recursive: true });

  const fakeNode = join(fakeBin, 'node');
  writeFileSync(
    fakeNode,
    [
      '#!/usr/bin/env bash',
      'printf "%s\\n" "$*" >>"$CC_MEMORY_FAKE_NODE_LOG"',
      'env -0 >"$CC_MEMORY_FAKE_NODE_ENV"',
      'cat >"$CC_MEMORY_FAKE_NODE_STDIN"',
      'printf "%s" "FAKE-NODE-STDOUT"',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  chmodSync(fakeNode, 0o755);
});

afterEach(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

interface ShellRun {
  status: number | null;
  stdout: string;
}

function runHook(input: string, overrides: Record<string, string | undefined> = {}): ShellRun {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: homeDir,
    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    CC_MEMORY_PROMPT_SEARCH_STATE_DIR: stateDir,
    CC_MEMORY_FAKE_NODE_LOG: nodeLog,
    CC_MEMORY_FAKE_NODE_ENV: nodeEnvDump,
    CC_MEMORY_FAKE_NODE_STDIN: nodeStdinDump,
    CC_MEMORY_INJECT_PROMPT_SEARCH: 'on',
  };
  // 清乾淨會被殼層清洗的變數，再依 overrides 設定，避免 ambient shell 干擾。
  for (const name of [
    'CC_MEMORY_CAPTURE_CHILD',
    'CC_FORCE_PROJECT_ID',
    'DATABASE_URL_PERSONAL',
    'CC_MEMORY_PROJECT_ID',
    'DATABASE_URL',
    'GEMINI_API_KEY',
    'EMBEDDING_LOCAL_URL',
    'EMBEDDING_PROVIDER',
    'DOTENV_CONFIG_PATH',
    'DOTENV_CONFIG_DEBUG',
    'DOTENV_KEY',
    'CC_MEMORY_PROMPT_SEARCH_TIMEOUT_SEC',
  ]) {
    delete env[name];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  const inputPath = join(testRoot, 'hook-input.json');
  writeFileSync(inputPath, input);
  const inputFd = openSync(inputPath, 'r');
  try {
    const result = spawnSync('bash', [HOOK_PATH], {
      env,
      encoding: 'utf8',
      stdio: [inputFd, 'pipe', 'pipe'],
      timeout: 60_000,
    });
    return { status: result.status, stdout: result.stdout ?? '' };
  } finally {
    closeSync(inputFd);
  }
}

function payloadFor(cwd: string, sessionId: unknown = SESSION_ID): string {
  return JSON.stringify({
    session_id: sessionId,
    cwd,
    hook_event_name: 'UserPromptSubmit',
    prompt: '盤點一下 cc memory 近期使用狀況',
  });
}

function readNodeEnv(): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of readFileSync(nodeEnvDump, 'utf8').split('\0')) {
    if (!entry) continue;
    const idx = entry.indexOf('=');
    map.set(entry.slice(0, idx), entry.slice(idx + 1));
  }
  return map;
}

function expectQuietNoNode(run: ShellRun): void {
  expect(run.status).toBe(0);
  expect(run.stdout).toBe('');
  expect(existsSync(nodeLog)).toBe(false);
}

describe('hooks/user-prompt-search-inject.sh', () => {
  it.each([
    ['開關沒設', { CC_MEMORY_INJECT_PROMPT_SEARCH: undefined }],
    ['開關 off', { CC_MEMORY_INJECT_PROMPT_SEARCH: 'off' }],
    ['只開 SessionStart 的開關', { CC_MEMORY_INJECT_PROMPT_SEARCH: undefined, CC_MEMORY_INJECT_RECENT: 'on' }],
    ['遞迴斷路器', { CC_MEMORY_CAPTURE_CHILD: '1' }],
  ])('%s → 不 spawn node', (_name, overrides) => {
    writeUrlFile(FILE_URL);
    expectQuietNoNode(runHook(payloadFor(repoSubdir), overrides));
  });

  it.each([
    ['壞 JSON', '{not json'],
    ['缺 session id', JSON.stringify({ cwd: '/x', prompt: 'hello world' })],
    ['session id 不安全', payloadFor('/x', '../../etc/passwd')],
    ['缺 cwd', JSON.stringify({ session_id: SESSION_ID, prompt: 'hello world' })],
  ])('%s → 不 spawn node', (_name, input) => {
    writeUrlFile(FILE_URL);
    expectQuietNoNode(runHook(input));
  });

  it('非 git 且無 marker 的目錄 → 不 spawn node', () => {
    writeUrlFile(FILE_URL);
    expectQuietNoNode(runHook(payloadFor(plainDir)));
  });

  it('這個 session 已搜過（記號檔存在）→ 不 spawn node（快速路徑）', () => {
    writeUrlFile(FILE_URL);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, `${SESSION_ID}.claimed`), '');
    expectQuietNoNode(runHook(payloadFor(repoSubdir)));
  });

  it('URL 檔不存在／空／0644／symlink → 不 spawn node', () => {
    expectQuietNoNode(runHook(payloadFor(repoSubdir)));

    writeUrlFile('');
    expectQuietNoNode(runHook(payloadFor(repoSubdir)));

    writeUrlFile(FILE_URL, 0o644);
    expectQuietNoNode(runHook(payloadFor(repoSubdir)));

    rmSync(join(homeDir, '.ccm-project-url'));
    const real = join(homeDir, 'real-url');
    writeFileSync(real, FILE_URL, { mode: 0o600 });
    symlinkSync(real, join(homeDir, '.ccm-project-url'));
    expectQuietNoNode(runHook(payloadFor(repoSubdir)));
  });

  it('開關 on + repo 子目錄 + 0600 URL 檔 → spawn node，payload 原樣 pipe，環境已隔離', () => {
    writeUrlFile(FILE_URL);
    const input = payloadFor(repoSubdir);

    const run = runHook(input, {
      CC_FORCE_PROJECT_ID: '__personal__',
      DATABASE_URL_PERSONAL: 'postgres://127.0.0.1:1/personal',
      CC_MEMORY_PROJECT_ID: 'stale-project',
      DATABASE_URL: 'postgres://127.0.0.1:1/stale',
      GEMINI_API_KEY: 'not-a-real-key',
      EMBEDDING_LOCAL_URL: 'http://example.invalid:9999',
      EMBEDDING_PROVIDER: 'gemini',
      DOTENV_CONFIG_DEBUG: '0',
      DOTENV_KEY: 'not-a-real-vault-key',
    });

    expect(run.status).toBe(0);
    expect(run.stdout).toBe('FAKE-NODE-STDOUT');
    expect(readFileSync(nodeLog, 'utf8').trim()).toBe(
      '--import tsx scripts/run-prompt-search-inject.ts'
    );
    expect(readFileSync(nodeStdinDump, 'utf8')).toBe(input);

    const env = readNodeEnv();
    for (const name of [
      'CC_FORCE_PROJECT_ID',
      'DATABASE_URL_PERSONAL',
      'CC_MEMORY_PROJECT_ID',
      'DATABASE_URL',
      'GEMINI_API_KEY',
      'EMBEDDING_LOCAL_URL',
      'DOTENV_CONFIG_DEBUG',
      'DOTENV_KEY',
    ]) {
      expect(env.has(name), name).toBe(false);
    }
    expect(env.get('DOTENV_CONFIG_PATH')).toBe('/dev/null');
    expect(env.get('EMBEDDING_PROVIDER')).toBe('local');
    expect(env.get('CC_MEMORY_PROMPT_SEARCH_STATE_DIR')).toBe(stateDir);
  });

  it('記號目錄給相對路徑 → 退回預設絕對路徑並傳給 Node（兩邊看同一個目錄）', () => {
    writeUrlFile(FILE_URL);
    const run = runHook(payloadFor(repoSubdir), { CC_MEMORY_PROMPT_SEARCH_STATE_DIR: './claims' });
    expect(run.status).toBe(0);
    expect(readNodeEnv().get('CC_MEMORY_PROMPT_SEARCH_STATE_DIR')).toBe(
      join(homeDir, '.cache', 'cc-memory', 'prompt-search')
    );

    // 預設目錄裡已有記號 → 即使覆蓋值是相對路徑，第二則也走快速路徑。
    rmSync(nodeLog);
    mkdirSync(join(homeDir, '.cache', 'cc-memory', 'prompt-search'), { recursive: true });
    writeFileSync(join(homeDir, '.cache', 'cc-memory', 'prompt-search', `${SESSION_ID}.claimed`), '');
    expectQuietNoNode(
      runHook(payloadFor(repoSubdir), { CC_MEMORY_PROMPT_SEARCH_STATE_DIR: './claims' })
    );
  });

  it('殼層不自己建記號檔（認領由 Node 端原子完成）', () => {
    writeUrlFile(FILE_URL);
    runHook(payloadFor(repoSubdir));
    expect(existsSync(join(stateDir, `${SESSION_ID}.claimed`))).toBe(false);
  });
});
